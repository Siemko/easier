import { timingSafeEqual } from "node:crypto";
import type { AclGrant } from "@easier/schema";
import type { ContainerRuntime } from "../container-runtime.ts";
import { createDeployPipeline, type DeployPipeline } from "../deploy.ts";
import type { LambdaRuntime } from "../lambda-runtime.ts";
import type { IapSseHub } from "../sse.ts";
import type { AppRecord, ControlPlaneStore, UserRecord } from "../store/index.ts";
import { clearSessionCookie, jsonResponse, parseCookies, SESSION_COOKIE, sessionCookie } from "./respond.ts";
import type { Router } from "./router.ts";

export interface ControlPlaneConfig {
  readonly iapPort: number;
  readonly webOrigin: string;
  /** How long a manual cron run may take, waking the app included (default 120 s; tests shorten it). */
  readonly runNowTimeoutMs?: number;
}

export type Session = { readonly user: UserRecord; readonly actorType: "human" | "agent" };

export type AppRouter = Router<Session>;

/** An app as the API shows it: its URL, and everything but the serving token (the IAP's business). */
export type AppView<T extends AppRecord = AppRecord> = Omit<T, "container_token"> & { readonly url: string };

export type AppPayload = AppView & { readonly grants: readonly AclGrant[] };

/** Shared dependencies and helpers for route modules. */
export interface AppContext {
  readonly store: ControlPlaneStore;
  readonly sse: IapSseHub;
  readonly deploys: DeployPipeline;
  /** Present when server apps run on AWS Lambda (`EASIER_DYNAMIC_RUNTIME=lambda`). */
  readonly lambdaRuntime?: LambdaRuntime;
  /** Present when SQLite apps run on ECS Fargate + EFS (`EASIER_CONTAINER_RUNTIME=ecs`). */
  readonly containerRuntime?: ContainerRuntime;
  readonly config: ControlPlaneConfig;
  readonly isProduction: boolean;
  /** Browser origins allowed to make credentialed CORS requests and cookie-authenticated mutations. */
  readonly allowedOrigins: ReadonlySet<string>;
  appUrl(hostname: string): string;
  approvalUrl(approvalId: string): string;
  /** Origin used in emailed magic links. */
  publicCpOrigin(): string;
  sessionCookie(token: string): string;
  clearSessionCookie(): string;
  /** 302 to the app's IAP callback with a one-time auth code, optionally also setting the control-plane cookie. */
  issueCallbackRedirect(appHostname: string, code: string, returnTo: string, cpToken?: string): Response;
  /** Resolves an app by id or slug and checks the session's access; returns an error Response otherwise. */
  loadApp(appKey: string, session: Session, need: "view" | "edit"): Promise<AppRecord | Response>;
  /** Every app the API returns goes through this. */
  appView<T extends AppRecord>(app: T): AppView<T>;
  appPayload(app: AppRecord): Promise<AppPayload>;
  /** Pushes the app's route and ACL to its environment's IAPs. */
  broadcastApp(app: AppRecord): Promise<void>;
  /** Bearer token first, then the session cookie. */
  resolveSession(req: Request): Promise<Session | null>;
  verifyDataPlaneBearer(req: Request): boolean;
  isDevAuthEnabled(): boolean;
}

export function createAppContext(
  store: ControlPlaneStore,
  sse: IapSseHub,
  config: ControlPlaneConfig,
  lambdaRuntime?: LambdaRuntime,
  containerRuntime?: ContainerRuntime,
): AppContext {
  const isProduction = process.env["NODE_ENV"] === "production";
  const appUrl = (hostname: string) =>
    hostname.endsWith(".localhost") ? `http://${hostname}:${config.iapPort}` : `https://${hostname}`;

  return {
    store,
    sse,
    deploys: createDeployPipeline(store, sse, lambdaRuntime, containerRuntime),
    lambdaRuntime,
    containerRuntime,
    config,
    isProduction,
    allowedOrigins: new Set([config.webOrigin, "https://easier.sh", "https://www.easier.sh"]),
    appUrl,
    approvalUrl: (approvalId) => `${config.webOrigin}/?approve=${encodeURIComponent(approvalId)}`,
    // Security (H2): Never trust req.headers.host for magic link origin!
    publicCpOrigin: () =>
      (
        process.env["PUBLIC_CP_ORIGIN"] ??
        (process.env["NODE_ENV"] === "production" ? "https://api.easier.sh" : "http://localhost:4000")
      ).replace(/\/$/, ""),
    sessionCookie: (token) => sessionCookie(token, isProduction),
    clearSessionCookie: () => clearSessionCookie(isProduction),

    issueCallbackRedirect(appHostname, code, returnTo, cpToken) {
      const callbackUrl = new URL(`/__easier/callback`, appUrl(appHostname));
      callbackUrl.searchParams.set("code", code);
      callbackUrl.searchParams.set("return_to", returnTo || "/");
      const headers: Record<string, string> = { Location: callbackUrl.toString() };
      if (cpToken) headers["Set-Cookie"] = sessionCookie(cpToken, isProduction);
      return new Response(null, { status: 302, headers });
    },

    async loadApp(appKey, session, need) {
      const app = await store.apps.getByKey(appKey);
      if (!app || app.state === "deleted") return jsonResponse({ error: "app_not_found" }, 404);
      const allowed =
        need === "edit" ? await store.apps.canEdit(app, session.user) : await store.apps.roleOf(app, session.user);
      return allowed ? app : jsonResponse({ error: "forbidden" }, 403);
    },

    appView: <T extends AppRecord>({ container_token: _, ...app }: T): AppView<T> =>
      ({ ...app, url: appUrl(app.hostname) }) as AppView<T>,
    appPayload: async ({ container_token: _, ...app }) => ({
      ...app,
      url: appUrl(app.hostname),
      grants: await store.apps.grants(app.id),
    }),

    async broadcastApp(app) {
      sse.broadcast({ type: "route.upsert", route: store.dataplane.routeRecord(app) }, app.env_id);
      sse.broadcast({ type: "acl.upsert", acl: await store.dataplane.aclRecord(app) }, app.env_id);
    },

    async resolveSession(req) {
      const authHeader = req.headers.get("authorization");
      if (authHeader?.startsWith("Bearer ")) {
        return store.sessions.resolveToken(authHeader.slice("Bearer ".length).trim());
      }
      const cookieToken = parseCookies(req)[SESSION_COOKIE];
      return cookieToken ? store.sessions.resolveToken(cookieToken) : null;
    },

    verifyDataPlaneBearer(req) {
      const expected = process.env["EASIER_DATAPLANE_TOKEN"] ?? "";
      if (!expected) return process.env["NODE_ENV"] !== "production";
      const auth = req.headers.get("authorization") ?? "";
      if (!auth.startsWith("Bearer ")) return false;
      const got = auth.slice("Bearer ".length).trim();
      if (got.length !== expected.length) return false;
      return timingSafeEqual(Buffer.from(got), Buffer.from(expected));
    },

    isDevAuthEnabled: () => process.env["EASIER_DEV_AUTH"] === "true" && process.env["NODE_ENV"] !== "production",
  };
}
