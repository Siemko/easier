import type { AclGrant } from "@easier/schema";
import { notifyOperatorsOfAbuseReport, type EmailSender } from "../abuse-email.ts";
import type { Billing } from "../billing.ts";
import type { RateLimits } from "../contact.ts";
import type { ContainerRuntime } from "../container-runtime.ts";
import { cronSecretFromEnv, type CronRunnerDeps } from "../cron-runner.ts";
import type { CronScheduler } from "../cron-scheduler.ts";
import { createDeployPipeline, type DeployPipeline } from "../deploy.ts";
import type { LambdaRuntime } from "../lambda-runtime.ts";
import type { IapSseHub } from "../sse.ts";
import type { AppRecord, ControlPlaneStore, PreviewOf, UserRecord } from "../store/index.ts";
import type { AuthResult } from "../store/sessions.ts";
import { MAGIC_LINK_TTL_MS, secretsEqual, type TokenKind } from "../store/tokens.ts";
import { createGithubApp, type GithubApp, type GithubAppConfig } from "../github-app.ts";
import { createGoogleOidc, type GoogleOidc, type GoogleSignInConfig } from "../google-oidc.ts";
import { randomBytes } from "node:crypto";
import { OAUTH_FLOW_TTL_MS } from "../store/identities.ts";
import {
  clearOAuthFlowCookie,
  clearSessionCookie,
  jsonResponse,
  oauthFlowCookie,
  readOAuthFlowCookie,
  readSessionCookie,
  readSignInRequesterCookie,
  sessionCookie,
  signInRequesterCookie,
} from "./respond.ts";
import type { DataPlaneCaller, Router } from "./router.ts";

const EXPIRED_MESSAGES: Record<TokenKind, string> = {
  session: "Your session expired. Sign in again.",
  cli: "This CLI token expired. Create a new one in the dashboard and run `easier login --token <token>`.",
  agent: "This agent token expired. Create a new agent token in the dashboard and update EASIER_AGENT_TOKEN.",
  service: "This service token expired.",
};

function authFailure(result: Extract<AuthResult, { ok: false }>): AuthFailure {
  if (result.error === "account_suspended") {
    return { error: "account_suspended", message: "This account has been suspended.", status: 403 };
  }
  if (result.error === "token_expired") {
    const when = result.expiresAt ? ` (expired ${new Date(result.expiresAt).toISOString()})` : "";
    return { error: "token_expired", message: `${EXPIRED_MESSAGES[result.kind ?? "cli"]}${when}`, status: 401 };
  }
  return { error: "unauthorized", message: "Invalid or revoked credentials. Sign in again.", status: 401 };
}

/** Refused data-plane tokens are logged at most this often per token prefix (unknown tokens: all together). */
const REFUSAL_LOG_INTERVAL_MS = 60_000;

/** How often each process repeats the deprecation warning of the shared data-plane token (per environment). */
const LEGACY_WARNING_INTERVAL_MS = 10 * 60_000;

/**
 * The shared data-plane token from before per-environment tokens (`EASIER_DATAPLANE_TOKEN`), during the migration:
 * accepted for exactly one environment, `EASIER_LEGACY_DATAPLANE_ENV` (outside production it defaults to this
 * deployment's environment). In production without it the token is refused (`envId` null). Read on every call.
 */
function legacyDataPlaneToken(): { readonly token: string; readonly envId: string | null } | null {
  const token = (process.env["EASIER_DATAPLANE_TOKEN"] ?? "").trim();
  if (!token) return null;
  const envId = (process.env["EASIER_LEGACY_DATAPLANE_ENV"] ?? "").trim();
  if (envId) return { token, envId };
  if (process.env["NODE_ENV"] === "production") return { token, envId: null };
  return { token, envId: process.env["EASIER_DEFAULT_ENV_ID"] || "local" };
}

export interface ControlPlaneConfig {
  readonly iapPort: number;
  readonly webOrigin: string;
  /** How long a manual cron run may take, waking the app included (default 120 s; tests shorten it). */
  readonly runNowTimeoutMs?: number;
  /** How often a manual cron run checks whether the app it woke runs yet (default 1 s; tests shorten it). */
  readonly runNowPollMs?: number;
  /** How long the outbox reader may stay stalled, the database answering, before `/healthz` fails (default 3 min). */
  readonly stalledReaderUnhealthyMs?: number;
  /** Overrides outbound operator notification email delivery (tests). */
  readonly emailSender?: EmailSender;
  /** Google sign-in's OAuth client (`EASIER_GOOGLE_OAUTH`); absent: Google sign-in is off. */
  readonly google?: GoogleSignInConfig;
  /** The GitHub App deploys and PR previews come from (`EASIER_GITHUB_APP`); absent: they are off. */
  readonly githubApp?: GithubAppConfig;
  /** Overrides the design-partner form's rate limits (tests; default `DESIGN_PARTNER_RATE_LIMITS`). */
  readonly designPartnerRateLimits?: RateLimits;
  /** Billing with Polar (`EASIER_POLAR`; billing.ts); absent: billing is off. */
  readonly billing?: Billing;
  /**
   * Scheduled crons (`EASIER_CRON_SCHEDULER=enabled`, cron-scheduler.ts): asked to catch up after changes to apps'
   * crons, and deploys check crons against the plan. Absent: crons only run with "Run now".
   */
  readonly cronScheduler?: CronScheduler;
  /** The "Shared with Easier" line on the pages shared-app visitors see (`EASIER_SHARE_PROMO`; default on). */
  readonly sharePromo?: boolean;
}

/** Where a sign-in continues once the user is known: an app (through its IAP's callback) or the dashboard. */
export interface SignInTarget {
  readonly appId: string;
  readonly returnTo: string;
  /** The app IAP's sign-in state, echoed to its callback ('' when it sent none). */
  readonly iapState: string;
}

export type Session = {
  readonly user: UserRecord;
  readonly actorType: "human" | "agent";
  readonly tokenKind: TokenKind;
  /** Identifies the token the request used (sign out revokes it); never the token itself. */
  readonly tokenHash: string;
  /**
   * The request presented the token in an `Authorization: Bearer` header (a CLI, an agent, a script) rather than as the
   * browser's session cookie. A page of another site can make a browser send the cookie, never this header, so a bearer
   * token is the holder acting on purpose.
   */
  readonly viaBearer: boolean;
  /** A `Set-Cookie` refreshing the session cookie's lifetime, when this request renewed a cookie session. */
  readonly refreshCookie?: string;
};

/** Why a request carrying credentials was not authenticated: an API error code and a message for people. */
export type AuthFailure = {
  readonly error: "unauthorized" | "token_expired" | "account_suspended";
  readonly message: string;
  readonly status?: number;
};

export type AppRouter = Router<Session>;

/** An app as the API shows it: its URL, and everything but the serving token (the IAP's business). */
export type AppView<T extends AppRecord = AppRecord> = Omit<T, "container_token" | "preview_of" | "is_preview"> & {
  readonly url: string;
  /** A PR preview: it follows its parent's sharing, which can't be changed on the preview itself. */
  readonly is_preview: boolean;
  /** The app this one is a PR preview of, when the viewer can see it; else null. */
  readonly preview_of: PreviewOf | null;
};

type PreviewInfo = { readonly is_preview?: boolean; readonly preview_of?: PreviewOf | null };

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
  /** What a cron run needs ("Run now"; the scheduler gets the same, see index.ts). */
  readonly cronRunner: CronRunnerDeps;
  readonly config: ControlPlaneConfig;
  readonly isProduction: boolean;
  /** Browser origins allowed to make credentialed CORS requests and cookie-authenticated mutations. */
  readonly allowedOrigins: ReadonlySet<string>;
  appUrl(hostname: string): string;
  approvalUrl(approvalId: string): string;
  /** Origin used in emailed magic links. */
  publicCpOrigin(): string;
  /** `__Host-easier_cp_sess` in production (Secure), `easier_cp_sess` over http in development. */
  sessionCookie(token: string): string;
  clearSessionCookie(): string;
  /** The session cookie's token, if the request carries exactly one (production: only the `__Host-` name counts). */
  readSessionCookie(req: Request): string | undefined;
  /**
   * 302 to the app's IAP callback with a one-time auth code and the IAP's sign-in `state` (when it sent one),
   * optionally also setting the control-plane session cookie and other cookies (`cookies`: whole `Set-Cookie` values).
   */
  issueCallbackRedirect(
    appHostname: string,
    code: string,
    returnTo: string,
    options?: { readonly cpToken?: string; readonly iapState?: string; readonly cookies?: readonly string[] },
  ): Response;
  /** Google sign-in, when configured. */
  readonly google?: GoogleOidc;
  /** The GitHub App (deploy on push, PR previews), when configured. */
  readonly github?: GithubApp;
  /** The flow cookie of the sign-in at Google with `state`: setting it (for the flow's lifetime), clearing, reading. */
  oauthFlowCookie(state: string, handle: string): string;
  clearOAuthFlowCookie(state: string): string;
  readOAuthFlowCookie(req: Request, state: string): string;
  /**
   * The browser's magic-link requester handle: the request's (if valid) or a new one, with the `Set-Cookie` that keeps
   * it for a link's lifetime. Only its hash is stored with the links it requests.
   */
  signInRequester(req: Request): { readonly handle: string; readonly cookie: string };
  /** The request's requester handle ('' if none). */
  readSignInRequester(req: Request): string;
  /** Resolves an app by id or slug and checks the session's access; returns an error Response otherwise. */
  loadApp(appKey: string, session: Session, need: "view" | "edit"): Promise<AppRecord | Response>;
  /**
   * Every app the API returns, as `viewer` sees it, goes through this (`preview_of` is looked up for them unless `app`
   * carries it, as `listForUser`'s apps do).
   */
  appView<T extends AppRecord>(app: T & PreviewInfo, viewer: UserRecord): Promise<AppView<T>>;
  appPayload(app: AppRecord, viewer: UserRecord): Promise<AppPayload>;
  /** Bearer token first, then the session cookie. `null`: no credentials; a failure says why they were rejected. */
  authenticate(req: Request): Promise<{ readonly session: Session } | { readonly failure: AuthFailure } | null>;
  /** `authenticate`, for callers that only need the session. */
  resolveSession(req: Request): Promise<Session | null>;
  /**
   * The data-plane caller (an IAP): its environment's token (`edp_…`, by hash), or the deprecated shared token for its
   * one configured environment. Outside production with no shared token configured, anything passes (development).
   * Null: refused.
   */
  authenticateDataPlane(req: Request): Promise<DataPlaneCaller | null>;
  /**
   * Logs `[dataplane] refused data-plane token <detail>` at most once a minute per `key` (a token prefix, or
   * `unknown`). Never pass a token.
   */
  noteDataPlaneRefusal(key: string, detail: string): void;
  /**
   * Whether a browser form post comes from our own pages (this API's origin) or an allowed origin: the Origin check of
   * cookie-authenticated API mutations, for the public auth forms.
   */
  isTrustedFormOrigin(req: Request): boolean;
  isDevAuthEnabled(): boolean;
  /** Files an abuse report for a scanner flag (unless one is already open for `app`) and emails operators. */
  reportContentFlag(app: AppRecord, summary: string): Promise<string>;
}

/** An app's origin: `https://<hostname>`, or the local IAP's port for `*.localhost` (development). */
export function appOrigin(hostname: string, iapPort: number): string {
  return hostname.endsWith(".localhost") ? `http://${hostname}:${iapPort}` : `https://${hostname}`;
}

/** A cron run's dependencies; the cron secret is read at each run (`EASIER_CRON_SECRET`). */
export function cronRunnerDeps(
  store: ControlPlaneStore,
  containerRuntime: ContainerRuntime | undefined,
  appUrl: (hostname: string) => string,
  timeoutMs?: number,
  pollMs?: number,
): CronRunnerDeps {
  return {
    store,
    ...(containerRuntime ? { containerRuntime } : {}),
    appUrl,
    get cronSecret() {
      return cronSecretFromEnv();
    },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(pollMs !== undefined ? { pollMs } : {}),
  };
}

export function createAppContext(
  store: ControlPlaneStore,
  sse: IapSseHub,
  config: ControlPlaneConfig,
  lambdaRuntime?: LambdaRuntime,
  containerRuntime?: ContainerRuntime,
): AppContext {
  const isProduction = process.env["NODE_ENV"] === "production";
  const appUrl = (hostname: string) => appOrigin(hostname, config.iapPort);

  const publicCpOrigin = () =>
    (
      process.env["PUBLIC_CP_ORIGIN"] ??
      (process.env["NODE_ENV"] === "production" ? "https://api.easier.sh" : "http://localhost:4000")
    ).replace(/\/$/, "");
  const allowedOrigins = new Set([config.webOrigin, "https://easier.sh", "https://www.easier.sh"]);
  const refusalLoggedAt = new Map<string, number>();
  const noteDataPlaneRefusal = (key: string, detail: string) => {
    const now = Date.now();
    if (now - (refusalLoggedAt.get(key) ?? 0) < REFUSAL_LOG_INTERVAL_MS) return;
    if (refusalLoggedAt.size >= 1_000) {
      for (const [k, at] of refusalLoggedAt) if (now - at >= REFUSAL_LOG_INTERVAL_MS) refusalLoggedAt.delete(k);
    }
    refusalLoggedAt.set(key, now);
    console.warn(`[dataplane] refused data-plane token ${detail}`);
  };
  const legacyWarnedAt = new Map<string, number>();
  const warnLegacy = (key: string, message: string) => {
    const now = Date.now();
    if (now - (legacyWarnedAt.get(key) ?? 0) < LEGACY_WARNING_INTERVAL_MS) return;
    legacyWarnedAt.set(key, now);
    console.warn(message);
  };

  const authenticate: AppContext["authenticate"] = async (req) => {
    const authHeader = req.headers.get("authorization");
    const fromCookie = !authHeader?.startsWith("Bearer ");
    const raw = fromCookie ? readSessionCookie(req, isProduction) : authHeader!.slice("Bearer ".length).trim();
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
        viaBearer: !fromCookie,
        ...(fromCookie && renewed ? { refreshCookie: sessionCookie(raw, isProduction) } : {}),
      },
    };
  };

  const reportContentFlag: AppContext["reportContentFlag"] = async (app, summary) => {
    const existing = await store.abuse.findOpenScannerReport(app.id);
    if (existing) return existing.id;
    const report = await store.abuse.createReport({
      app,
      source: "scanner",
      reason: "content_scan",
      details: summary || "Automated phishing / credential-harvesting scan flagged this app.",
    });
    const result = await notifyOperatorsOfAbuseReport(report, {
      webOrigin: config.webOrigin,
      send: config.emailSender,
    });
    await store.abuse.markReportNotified(report.id, result);
    return report.id;
  };

  return {
    store,
    sse,
    deploys: createDeployPipeline(store, sse, lambdaRuntime, containerRuntime, undefined, {
      onContentFlagged: reportContentFlag,
      cronsScheduled: Boolean(config.cronScheduler),
    }),
    cronRunner: cronRunnerDeps(store, containerRuntime, appUrl, config.runNowTimeoutMs, config.runNowPollMs),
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
    readSessionCookie: (req) => readSessionCookie(req, isProduction),

    issueCallbackRedirect(appHostname, code, returnTo, options = {}) {
      const callbackUrl = new URL(`/__easier/callback`, appUrl(appHostname));
      callbackUrl.searchParams.set("code", code);
      callbackUrl.searchParams.set("return_to", returnTo || "/");
      if (options.iapState) callbackUrl.searchParams.set("state", options.iapState);
      const headers = new Headers({ Location: callbackUrl.toString() });
      if (options.cpToken) headers.append("Set-Cookie", sessionCookie(options.cpToken, isProduction));
      for (const cookie of options.cookies ?? []) headers.append("Set-Cookie", cookie);
      return new Response(null, { status: 302, headers });
    },

    ...(config.google ? { google: createGoogleOidc(config.google) } : {}),
    ...(config.githubApp ? { github: createGithubApp(config.githubApp) } : {}),
    oauthFlowCookie: (state, handle) =>
      oauthFlowCookie(state, handle, Math.floor(OAUTH_FLOW_TTL_MS / 1000), isProduction),
    clearOAuthFlowCookie: (state) => clearOAuthFlowCookie(state, isProduction),
    readOAuthFlowCookie: (req, state) => readOAuthFlowCookie(req, state, isProduction),
    signInRequester(req) {
      const handle = readSignInRequesterCookie(req, isProduction) || randomBytes(32).toString("base64url");
      return { handle, cookie: signInRequesterCookie(handle, Math.floor(MAGIC_LINK_TTL_MS / 1000), isProduction) };
    },
    readSignInRequester: (req) => readSignInRequesterCookie(req, isProduction),

    async loadApp(appKey, session, need) {
      const app = await store.apps.getByKey(appKey);
      if (!app || app.state === "deleted") return jsonResponse({ error: "app_not_found" }, 404);
      const allowed =
        need === "edit" ? await store.apps.canEdit(app, session.user) : await store.apps.roleOf(app, session.user);
      return allowed ? app : jsonResponse({ error: "forbidden" }, 403);
    },

    appView: async <T extends AppRecord>(
      { container_token: _, is_preview, preview_of, ...app }: T & PreviewInfo,
      viewer: UserRecord,
    ): Promise<AppView<T>> =>
      ({
        ...app,
        url: appUrl(app.hostname),
        ...(is_preview !== undefined && preview_of !== undefined
          ? { is_preview, preview_of }
          : await store.apps.previewInfoFor(app.id, viewer)),
      }) as AppView<T>,
    appPayload: async ({ container_token: _, ...app }, viewer) => ({
      ...app,
      url: appUrl(app.hostname),
      ...(await store.apps.previewInfoFor(app.id, viewer)),
      grants: await store.apps.grants(app.id),
    }),

    authenticate,

    async resolveSession(req) {
      const result = await authenticate(req);
      return result && "session" in result ? result.session : null;
    },

    async authenticateDataPlane(req) {
      const auth = req.headers.get("authorization") ?? "";
      const raw = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
      const legacy = legacyDataPlaneToken();
      if (raw) {
        const credential = await store.dataplaneTokens.authenticate(raw);
        if (credential) {
          const { envId } = credential;
          return {
            envId,
            via: "env_token",
            prefix: credential.prefix,
            recheck: async () => (await store.dataplaneTokens.authenticate(raw))?.envId === envId,
          };
        }
        if (legacy && secretsEqual(raw, legacy.token)) {
          if (!legacy.envId) {
            warnLegacy(
              "",
              "[dataplane] refused the shared EASIER_DATAPLANE_TOKEN: EASIER_LEGACY_DATAPLANE_ENV names no environment",
            );
            return null;
          }
          warnLegacy(
            legacy.envId,
            `[dataplane] DEPRECATED: environment ${legacy.envId} authenticated with the shared EASIER_DATAPLANE_TOKEN; ` +
              `give it its own token (docs/operations/dataplane-tokens.md)`,
          );
          const { envId } = legacy;
          return {
            envId,
            via: "legacy_shared_token",
            prefix: "shared",
            recheck: async () => {
              const now = legacyDataPlaneToken();
              return now !== null && now.envId === envId && secretsEqual(raw, now.token);
            },
          };
        }
      }
      if (!legacy && process.env["NODE_ENV"] !== "production") {
        return { envId: null, via: "development", prefix: "development", recheck: async () => true };
      }
      if (!raw) {
        noteDataPlaneRefusal("none", "none: no bearer token");
      } else {
        const refusal = await store.dataplaneTokens.refusal(raw);
        if (refusal.reason === "revoked") noteDataPlaneRefusal(refusal.prefix, `${refusal.prefix}: revoked`);
        // Unknown tokens share one key (they are unbounded); the prefix is shown only in the edp_ format.
        else noteDataPlaneRefusal("unknown", `${refusal.prefix ?? "unknown"}: unknown`);
      }
      return null;
    },

    noteDataPlaneRefusal,

    isTrustedFormOrigin(req) {
      const origin = req.headers.get("origin");
      return origin !== null && (origin === publicCpOrigin() || allowedOrigins.has(origin));
    },

    isDevAuthEnabled: () => process.env["EASIER_DEV_AUTH"] === "true" && process.env["NODE_ENV"] !== "production",
    reportContentFlag,
  };
}
