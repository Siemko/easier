import type { AclGrant } from "@easier/schema";
import type { ContainerRuntime } from "../container-runtime.ts";
import { createDeployPipeline, type DeployPipeline } from "../deploy.ts";
import type { LambdaRuntime } from "../lambda-runtime.ts";
import type { IapSseHub } from "../sse.ts";
import type { AppRecord, ControlPlaneStore, UserRecord } from "../store/index.ts";
import type { AuthResult } from "../store/sessions.ts";
import { secretsEqual, type TokenKind } from "../store/tokens.ts";
import { clearSessionCookie, jsonResponse, parseCookies, SESSION_COOKIE, sessionCookie } from "./respond.ts";
import type { Router } from "./router.ts";

const EXPIRED_MESSAGES: Record<TokenKind, string> = {
  session: "Your session expired. Sign in again.",
  cli: "This CLI token expired. Create a new one in the dashboard and run `easier login --token <token>`.",
  agent: "This agent token expired. Create a new agent token in the dashboard and update EASIER_AGENT_TOKEN.",
  service: "This service token expired.",
};

function authFailure(result: Extract<AuthResult, { ok: false }>): AuthFailure {
  if (result.error === "token_expired") {
    const when = result.expiresAt ? ` (expired ${new Date(result.expiresAt).toISOString()})` : "";
    return { error: "token_expired", message: `${EXPIRED_MESSAGES[result.kind ?? "cli"]}${when}` };
  }
  return { error: "unauthorized", message: "Invalid or revoked credentials. Sign in again." };
}

export interface ControlPlaneConfig {
  readonly iapPort: number;
  readonly webOrigin: string;
  /** How long a manual cron run may take, waking the app included (default 120 s; tests shorten it). */
  readonly runNowTimeoutMs?: number;
}

export type Session = {
  readonly user: UserRecord;
  readonly actorType: "human" | "agent";
  readonly tokenKind: TokenKind;
  /** Identifies the token the request used (sign out revokes it); never the token itself. */
  readonly tokenHash: string;
  /** A `Set-Cookie` refreshing the session cookie's lifetime, when this request renewed a cookie session. */
  readonly refreshCookie?: string;
};

/** Why a request carrying credentials was not authenticated: an API error code and a message for people. */
export type AuthFailure = { readonly error: "unauthorized" | "token_expired"; readonly message: string };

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
  /** Bearer token first, then the session cookie. `null`: no credentials; a failure says why they were rejected. */
  authenticate(req: Request): Promise<{ readonly session: Session } | { readonly failure: AuthFailure } | null>;
  /** `authenticate`, for callers that only need the session. */
  resolveSession(req: Request): Promise<Session | null>;
  verifyDataPlaneBearer(req: Request): boolean;
  /**
   * Whether a browser form post comes from our own pages (this API's origin) or an allowed origin: the Origin check of
   * cookie-authenticated API mutations, for the public auth forms.
   */
  isTrustedFormOrigin(req: Request): boolean;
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

  const publicCpOrigin = () =>
    (
      process.env["PUBLIC_CP_ORIGIN"] ??
      (process.env["NODE_ENV"] === "production" ? "https://api.easier.sh" : "http://localhost:4000")
    ).replace(/\/$/, "");
  const allowedOrigins = new Set([config.webOrigin, "https://easier.sh", "https://www.easier.sh"]);

  const authenticate: AppContext["authenticate"] = async (req) => {
    const authHeader = req.headers.get("authorization");
    const fromCookie = !authHeader?.startsWith("Bearer ");
    const raw = fromCookie ? parseCookies(req)[SESSION_COOKIE] : authHeader!.slice("Bearer ".length).trim();
    if (!raw) return null;
    const result = await store.sessions.authenticate(raw);
    if (!result.ok) return { failure: authFailure(result) };
    const { user, actorType, kind, tokenHash, renewed } = result.token;
    return {
      session: {
        user,
        actorType,
        tokenKind: kind,
        tokenHash,
        ...(fromCookie && renewed ? { refreshCookie: sessionCookie(raw, isProduction) } : {}),
      },
    };
  };

  return {
    store,
    sse,
    deploys: createDeployPipeline(store, sse, lambdaRuntime, containerRuntime),
    lambdaRuntime,
    containerRuntime,
    config,
    isProduction,
    allowedOrigins,
    appUrl,
    approvalUrl: (approvalId) => `${config.webOrigin}/?approve=${encodeURIComponent(approvalId)}`,
    // Security (H2): Never trust req.headers.host for magic link origin!
    publicCpOrigin,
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

    authenticate,

    async resolveSession(req) {
      const result = await authenticate(req);
      return result && "session" in result ? result.session : null;
    },

    verifyDataPlaneBearer(req) {
      const expected = process.env["EASIER_DATAPLANE_TOKEN"] ?? "";
      if (!expected) return process.env["NODE_ENV"] !== "production";
      const auth = req.headers.get("authorization") ?? "";
      if (!auth.startsWith("Bearer ")) return false;
      return secretsEqual(auth.slice("Bearer ".length).trim(), expected);
    },

    isTrustedFormOrigin(req) {
      const origin = req.headers.get("origin");
      return origin !== null && (origin === publicCpOrigin() || allowedOrigins.has(origin));
    },

    isDevAuthEnabled: () => process.env["EASIER_DEV_AUTH"] === "true" && process.env["NODE_ENV"] !== "production",
  };
}
