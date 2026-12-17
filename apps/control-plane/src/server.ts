import { DomainError } from "./errors.ts";
import {
  type AppContext,
  type AppRouter,
  type ControlPlaneConfig,
  createAppContext,
  type Session,
} from "./http/context.ts";
import { clearLegacySessionCookie, jsonResponse, withCors, withSecurityHeaders } from "./http/respond.ts";
import { type DataPlaneCaller, Router } from "./http/router.ts";
import { registerAbuseRoutes } from "./routes/abuse.ts";
import { registerAppDataRoutes } from "./routes/app-data.ts";
import { registerAppRoutes } from "./routes/apps.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerBillingRoutes } from "./routes/billing.ts";
import { registerConnectorRoutes } from "./routes/connectors.ts";
import { registerContactRoutes } from "./routes/contact.ts";
import { registerDataPlaneRoutes } from "./routes/dataplane.ts";
import { registerDeployRoutes } from "./routes/deploys.ts";
import { registerEnvironmentRoutes } from "./routes/environments.ts";
import { registerGithubRoutes } from "./routes/github.ts";
import { registerGithubWebhookRoutes } from "./routes/github-webhook.ts";
import { registerHealthRoutes } from "./routes/health.ts";
import { registerIntegrationRoutes } from "./routes/integrations.ts";
import type { ContainerRuntime } from "./container-runtime.ts";
import type { LambdaRuntime } from "./lambda-runtime.ts";
import { registerOpsRoutes } from "./routes/ops.ts";
import { registerSharePromoRoutes } from "./routes/share-promo.ts";
import { registerSharingRoutes } from "./routes/sharing.ts";
import { registerTemplateRoutes } from "./routes/templates.ts";
import { registerUsageRoutes } from "./routes/usage.ts";
import { withRequestChannel } from "./request-channel.ts";
import type { IapSseHub } from "./sse.ts";
import type { ControlPlaneStore } from "./store/index.ts";

export type { ControlPlaneConfig } from "./http/context.ts";

const ROUTE_MODULES: ReadonlyArray<(router: AppRouter, ctx: AppContext) => void> = [
  registerHealthRoutes,
  registerAuthRoutes,
  registerDataPlaneRoutes,
  registerGithubWebhookRoutes,
  registerGithubRoutes,
  registerEnvironmentRoutes,
  registerConnectorRoutes,
  registerIntegrationRoutes,
  registerAppRoutes,
  registerDeployRoutes,
  registerTemplateRoutes,
  registerAppDataRoutes,
  registerSharingRoutes,
  registerUsageRoutes,
  registerBillingRoutes,
  registerOpsRoutes,
  registerAbuseRoutes,
  registerSharePromoRoutes,
  registerContactRoutes,
];

function errorResponse(err: unknown): Response {
  if (err instanceof DomainError) {
    const retryAfter = err.details?.["retry_after_s"];
    return jsonResponse(
      { error: err.code, message: err.message, ...err.details },
      err.status,
      typeof retryAfter === "number" ? { "Retry-After": String(retryAfter) } : undefined,
    );
  }
  console.error("[control-plane] unhandled error:", err);
  return jsonResponse({ error: "internal_error" }, 500);
}

export function createControlPlaneHandler(
  store: ControlPlaneStore,
  sse: IapSseHub,
  config: ControlPlaneConfig = { iapPort: 8080, webOrigin: "http://localhost:3000" },
  lambdaRuntime?: LambdaRuntime,
  containerRuntime?: ContainerRuntime,
): (req: Request) => Promise<Response> {
  const ctx = createAppContext(store, sse, config, lambdaRuntime, containerRuntime);
  const router: AppRouter = new Router<Session>();
  for (const register of ROUTE_MODULES) register(router, ctx);

  const route = async (req: Request, reqOrigin: string | null): Promise<Response> => {
    const url = new URL(req.url);
    const match = router.match(req.method, url.pathname);
    if (match.kind === "not_found") return jsonResponse({ error: "not_found" }, 404);
    if (match.kind === "method_not_allowed") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: match.allow.join(", ") });
    }
    const { route, params } = match;
    const { auth, handler } = route;

    let dataplane: DataPlaneCaller | null = null;
    if (auth === "dataplane") {
      dataplane = await ctx.authenticateDataPlane(req);
      if (!dataplane) return jsonResponse({ error: "unauthorized_dataplane" }, 401);
      // A token acts for its own environment only.
      const envId = params["envId"];
      if (envId !== undefined && dataplane.envId !== null && envId !== dataplane.envId) {
        ctx.noteDataPlaneRefusal(
          dataplane.prefix,
          `${dataplane.prefix}: env mismatch (it belongs to ${dataplane.envId}; ${req.method} ${route.pattern} for ` +
            `${JSON.stringify(envId.slice(0, 64))})`,
        );
        return jsonResponse({ error: "dataplane_env_mismatch" }, 403);
      }
    }
    let session: Session | null = null;
    if (auth === "session") {
      const result = await ctx.authenticate(req);
      if (!result) return jsonResponse({ error: "unauthorized", message: "Sign in first." }, 401);
      if ("failure" in result) {
        return jsonResponse(
          { error: result.failure.error, message: result.failure.message },
          result.failure.status ?? 401,
        );
      }
      session = result.session;

      // Security (HIGH-1): Cookie-authenticated mutations MUST pass strict Origin check (blocks CSRF from app origins and any other site)
      const isMutation = req.method !== "GET" && req.method !== "HEAD";
      const usedBearer = (req.headers.get("authorization") ?? "").startsWith("Bearer ");
      if (isMutation && !usedBearer && (!reqOrigin || !ctx.allowedOrigins.has(reqOrigin))) {
        return jsonResponse({ error: "csrf_origin_mismatch" }, 403);
      }
    }
    const res = session
      ? await withRequestChannel(session.tokenKind, () => handler({ req, url, params, session, dataplane }))
      : await handler({ req, url, params, session, dataplane });
    // A renewed cookie session slides the cookie too, unless the handler set (or cleared) it itself.
    if (session?.refreshCookie && !res.headers.has("set-cookie")) {
      const headers = new Headers(res.headers);
      headers.append("Set-Cookie", session.refreshCookie);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
    return res;
  };

  return async (req: Request): Promise<Response> => {
    const reqOrigin = req.headers.get("origin");
    if (req.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), reqOrigin, ctx.allowedOrigins);
    }
    let res: Response;
    try {
      res = await route(req, reqOrigin);
    } catch (err) {
      res = errorResponse(err);
    }
    const clearLegacy = clearLegacySessionCookie(req, ctx.isProduction);
    if (clearLegacy) {
      const headers = new Headers(res.headers);
      headers.append("Set-Cookie", clearLegacy);
      res = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
    return withCors(withSecurityHeaders(res, ctx.isProduction), reqOrigin, ctx.allowedOrigins);
  };
}
