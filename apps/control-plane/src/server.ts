import { CONTROL_PLANE_TABLES } from "@easier/db";
import type { AppRole, Visibility } from "@easier/schema";
import { scanTextForSecrets } from "@easier/varlock-bridge";
import { renderLoginPage, renderRequestAccessPage } from "./auth-pages.ts";
import type { IapSseHub } from "./sse.ts";
import type { ControlPlaneStore, UserRecord } from "./store.ts";

export interface ControlPlaneConfig {
  readonly iapPort: number;
  readonly webOrigin: string;
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.get("cookie") ?? "";
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function withCors(res: Response, origin: string): Response {
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

function htmlResponse(html: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...extraHeaders,
    },
  });
}

export function createControlPlaneHandler(
  store: ControlPlaneStore,
  sse: IapSseHub,
  config: ControlPlaneConfig = { iapPort: 8080, webOrigin: "http://localhost:3000" },
): (req: Request) => Promise<Response> {
  const resolveSessionUser = (req: Request): { readonly user: UserRecord; readonly actorType: "human" | "agent" } | null => {
    const authHeader = req.headers.get("authorization");
    if (authHeader?.startsWith("Bearer ")) {
      return store.resolveToken(authHeader.slice("Bearer ".length).trim());
    }
    const cookies = parseCookies(req);
    const cookieToken = cookies["easier_cp_sess"];
    if (cookieToken) {
      return store.resolveToken(cookieToken);
    }
    return null;
  };

  const appUrlFor = (hostname: string) => `http://${hostname}:${config.iapPort}`;

  const issueCallbackRedirect = (
    appHostname: string,
    code: string,
    returnTo: string,
    cpToken?: string,
  ): Response => {
    const callbackUrl = new URL(`/__easier/callback`, appUrlFor(appHostname));
    callbackUrl.searchParams.set("code", code);
    callbackUrl.searchParams.set("return_to", returnTo || "/");
    const headers: Record<string, string> = { Location: callbackUrl.toString() };
    if (cpToken) {
      headers["Set-Cookie"] = `easier_cp_sess=${encodeURIComponent(cpToken)}; Path=/; HttpOnly; SameSite=Lax`;
    }
    return new Response(null, { status: 302, headers });
  };

  return async (req: Request): Promise<Response> => {
    const reqOrigin = req.headers.get("origin") ?? config.webOrigin;
    if (req.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), reqOrigin);
    }

    const url = new URL(req.url);
    const path = url.pathname;

    // 1. Health & Meta
    if (req.method === "GET" && path === "/healthz") {
      return withCors(
        jsonResponse({
          ok: true,
          service: "easier-control-plane",
          version: "0.1.0-dev",
          iap_subscribers: sse.subscriberCount(),
        }),
        reqOrigin,
      );
    }

    if (req.method === "GET" && path === "/v1/meta") {
      return withCors(
        jsonResponse({
          service: "easier-control-plane",
          tables: CONTROL_PLANE_TABLES.length,
          app_domain: store.appDomain,
          iap_port: config.iapPort,
        }),
        reqOrigin,
      );
    }

    // 2. Data Plane SSE Stream
    const sseMatch = path.match(/^\/v1\/dataplane\/environments\/([^/]+)\/stream$/);
    if (req.method === "GET" && sseMatch) {
      const envId = sseMatch[1]!;
      const snapshotOnly = url.searchParams.get("oneshot") === "1";
      return sse.subscribe(envId, store.buildIapSnapshot(envId), !snapshotOnly);
    }

    // 3. Data Plane Backchannel Auth Code Exchange
    if (req.method === "POST" && path === "/v1/auth/exchange") {
      const body = (await req.json().catch(() => null)) as { code?: string; app_id?: string } | null;
      if (!body?.code || !body.app_id) {
        return jsonResponse({ error: "invalid_request" }, 400);
      }
      const user = store.consumeAuthCode(body.code, body.app_id);
      if (!user) {
        return jsonResponse({ error: "invalid_or_expired_code" }, 401);
      }
      const app = store.getAppById(body.app_id);
      if (!app) {
        return jsonResponse({ error: "app_not_found" }, 404);
      }
      const role = store.evaluateUserRole(app, user);
      if (!role) {
        return jsonResponse({ error: "access_denied" }, 403);
      }
      return jsonResponse({
        user_id: user.id,
        email: user.email,
        display_name: user.display_name,
        org_domain: user.org_domain,
        role,
        session_ver: user.session_ver,
      });
    }

    // 4. Auth Broker Browser Flows (GET/POST /auth/authorize, /auth/request-access, /auth/logout)
    if (path === "/auth/authorize" && req.method === "GET") {
      const appId = url.searchParams.get("app") ?? "";
      const returnTo = url.searchParams.get("return_to") ?? "/";
      const app = store.getAppById(appId);
      if (!app) {
        return htmlResponse("<h1>App not found</h1>", 404);
      }
      const session = resolveSessionUser(req);
      if (!session) {
        return htmlResponse(renderLoginPage({ appSlug: app.slug, appId: app.id, returnTo }));
      }
      const role = store.evaluateUserRole(app, session.user);
      if (!role) {
        return htmlResponse(
          renderRequestAccessPage({
            appSlug: app.slug,
            appId: app.id,
            ownerEmail: app.owner_email,
            userEmail: session.user.email,
          }),
          403,
        );
      }
      const code = store.createAuthCode(app.id, session.user.id);
      return issueCallbackRedirect(app.hostname, code, returnTo);
    }

    if (path === "/auth/authorize" && req.method === "POST") {
      const form = await req.formData();
      const email = String(form.get("email") ?? "").trim().toLowerCase();
      const appId = String(form.get("app") ?? "");
      const returnTo = String(form.get("return_to") ?? "/");
      const app = store.getAppById(appId);
      if (!app) return htmlResponse("<h1>App not found</h1>", 404);
      if (!email || !email.includes("@")) {
        return htmlResponse(
          renderLoginPage({ appSlug: app.slug, appId: app.id, returnTo, error: "Enter a valid email address." }),
          400,
        );
      }
      const user = store.upsertUser(email);
      const cpToken = store.createToken(user.id, "human");
      const role = store.evaluateUserRole(app, user);
      if (!role) {
        return htmlResponse(
          renderRequestAccessPage({
            appSlug: app.slug,
            appId: app.id,
            ownerEmail: app.owner_email,
            userEmail: user.email,
          }),
          403,
          { "Set-Cookie": `easier_cp_sess=${encodeURIComponent(cpToken)}; Path=/; HttpOnly; SameSite=Lax` },
        );
      }
      const code = store.createAuthCode(app.id, user.id);
      return issueCallbackRedirect(app.hostname, code, returnTo, cpToken);
    }

    if (path === "/auth/request-access" && req.method === "POST") {
      const session = resolveSessionUser(req);
      const form = await req.formData();
      const appId = String(form.get("app") ?? "");
      const app = store.getAppById(appId);
      if (!session || !app) {
        return htmlResponse("<h1>Invalid access request</h1>", 400);
      }
      store.createAccessRequest(app, session.user);
      return htmlResponse(
        renderRequestAccessPage({
          appSlug: app.slug,
          appId: app.id,
          ownerEmail: app.owner_email,
          userEmail: session.user.email,
          requested: true,
        }),
      );
    }

    if (path === "/auth/logout" && req.method === "GET") {
      const appId = url.searchParams.get("app") ?? "";
      const redirect = appId ? `/auth/authorize?app=${encodeURIComponent(appId)}` : "/";
      return new Response(null, {
        status: 302,
        headers: {
          Location: redirect,
          "Set-Cookie": "easier_cp_sess=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
        },
      });
    }

    // 5. Dev / CLI Login API
    if (req.method === "POST" && path === "/v1/auth/login") {
      const body = (await req.json().catch(() => null)) as {
        email?: string;
        display_name?: string;
        actor_type?: "human" | "agent";
      } | null;
      if (!body?.email || !body.email.includes("@")) {
        return withCors(jsonResponse({ error: "valid email required" }, 400), reqOrigin);
      }
      const user = store.upsertUser(body.email, body.display_name);
      const token = store.createToken(user.id, body.actor_type ?? "human");
      return withCors(
        jsonResponse(
          { token, user },
          200,
          { "Set-Cookie": `easier_cp_sess=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax` },
        ),
        reqOrigin,
      );
    }

    // All routes below require authenticated user
    const session = resolveSessionUser(req);
    if (!session) {
      return withCors(jsonResponse({ error: "unauthorized" }, 401), reqOrigin);
    }

    if (req.method === "GET" && path === "/v1/me") {
      return withCors(jsonResponse({ user: session.user, actor_type: session.actorType }), reqOrigin);
    }

    // 6. Apps List & Create
    if (req.method === "GET" && path === "/v1/apps") {
      const apps = store.listAppsForUser(session.user).map((a) => ({
        ...a,
        url: appUrlFor(a.hostname),
      }));
      return withCors(jsonResponse({ apps }), reqOrigin);
    }

    if (req.method === "POST" && path === "/v1/apps") {
      const body = (await req.json().catch(() => null)) as { name?: string; slug?: string } | null;
      const slugInput = body?.slug ?? body?.name;
      if (!slugInput) {
        return withCors(jsonResponse({ error: "name or slug required" }, 400), reqOrigin);
      }
      const { app, created } = store.createOrGetApp(session.user, slugInput);
      if (!created && !store.canEdit(app, session.user)) {
        return withCors(jsonResponse({ error: "app_slug_taken_or_forbidden" }, 403), reqOrigin);
      }
      sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(app) });
      sse.broadcast({ type: "acl.upsert", acl: store.buildAclRecord(app) });
      return withCors(
        jsonResponse({ app: { ...app, url: appUrlFor(app.hostname), grants: store.getGrants(app.id) }, created }, created ? 201 : 200),
        reqOrigin,
      );
    }

    // 7. Static Fast-Path Deploy (with server-side Varlock secret scan!)
    const deployMatch = path.match(/^\/v1\/apps\/([^/]+)\/deploy-static$/);
    if (req.method === "POST" && deployMatch) {
      const appKey = deployMatch[1]!;
      const app = store.getAppById(appKey) ?? store.getAppBySlug(appKey);
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!store.canEdit(app, session.user)) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const body = (await req.json().catch(() => null)) as { files?: Record<string, string> } | null;
      if (!body?.files || Object.keys(body.files).length === 0) {
        return withCors(jsonResponse({ error: "files map required" }, 400), reqOrigin);
      }

      // Server-side Varlock secret scan defense-in-depth (RFC-003 §3)
      const allFindings: Array<{ file: string; pattern: string; line: number }> = [];
      for (const [filePath, content] of Object.entries(body.files)) {
        for (const f of scanTextForSecrets(content)) {
          allFindings.push({ file: filePath, pattern: f.pattern, line: f.line });
        }
      }
      if (allFindings.length > 0) {
        return withCors(
          jsonResponse(
            {
              error: "secret_leak_detected",
              message: "Hardcoded secret detected by Varlock scan. Move secrets to environment variables instead.",
              findings: allFindings,
            },
            422,
          ),
          reqOrigin,
        );
      }

      const { app: updatedApp, release } = store.deployStaticRelease(app, session.user, body.files);
      sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updatedApp) });
      sse.broadcast({ type: "acl.upsert", acl: store.buildAclRecord(updatedApp) });

      return withCors(
        jsonResponse({
          app: { ...updatedApp, url: appUrlFor(updatedApp.hostname), grants: store.getGrants(updatedApp.id) },
          release,
        }),
        reqOrigin,
      );
    }

    // 8. Sharing (GET & PUT /v1/apps/:id/shares)
    const shareMatch = path.match(/^\/v1\/apps\/([^/]+)\/shares$/);
    if (shareMatch) {
      const appKey = shareMatch[1]!;
      const app = store.getAppById(appKey) ?? store.getAppBySlug(appKey);
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);

      if (req.method === "GET") {
        if (!store.evaluateUserRole(app, session.user)) {
          return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
        }
        return withCors(
          jsonResponse({
            app_id: app.id,
            visibility: app.visibility,
            org_domain: app.org_domain,
            acl_epoch: app.acl_epoch,
            grants: store.getGrants(app.id),
          }),
          reqOrigin,
        );
      }

      if (req.method === "PUT") {
        if (!store.canEdit(app, session.user)) {
          return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
        }
        const body = (await req.json().catch(() => null)) as {
          visibility?: Visibility;
          grant?: { email: string; role: "user" | "editor" };
          remove_email?: string;
        } | null;

        if (!body) return withCors(jsonResponse({ error: "invalid_json" }, 400), reqOrigin);

        const updated = store.updateSharing(app.id, session.user, {
          visibility: body.visibility,
          upsertGrant: body.grant,
          removeEmail: body.remove_email,
        });
        sse.broadcast({ type: "acl.upsert", acl: store.buildAclRecord(updated) });

        return withCors(
          jsonResponse({
            app_id: updated.id,
            visibility: updated.visibility,
            acl_epoch: updated.acl_epoch,
            grants: store.getGrants(updated.id),
          }),
          reqOrigin,
        );
      }
    }

    // 9. Admin / Owner Kill Switch (Quarantine & Resume)
    const stateActionMatch = path.match(/^\/v1\/apps\/([^/]+)\/(quarantine|resume)$/);
    if (req.method === "POST" && stateActionMatch) {
      const appKey = stateActionMatch[1]!;
      const action = stateActionMatch[2]!;
      const app = store.getAppById(appKey) ?? store.getAppBySlug(appKey);
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!store.canEdit(app, session.user)) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const nextState = action === "quarantine" ? "quarantined" : "active";
      const updated = store.setAppState(app.id, nextState);
      sse.broadcast({ type: "app.state", app_id: updated.id, state: updated.state });
      return withCors(jsonResponse({ app: { ...updated, url: appUrlFor(updated.hostname) } }), reqOrigin);
    }

    // 10. Pending Access Requests & Approvals
    if (req.method === "GET" && path === "/v1/approvals") {
      const approvals = store.listPendingApprovalsForOwner(session.user);
      return withCors(jsonResponse({ approvals }), reqOrigin);
    }

    const decideMatch = path.match(/^\/v1\/approvals\/([^/]+)\/decide$/);
    if (req.method === "POST" && decideMatch) {
      if (session.actorType === "agent") {
        return withCors(jsonResponse({ error: "agents_cannot_decide_approvals" }, 403), reqOrigin);
      }
      const approvalId = decideMatch[1]!;
      const body = (await req.json().catch(() => null)) as {
        decision?: "approved" | "denied";
        role?: Exclude<AppRole, "owner">;
      } | null;
      if (!body?.decision) {
        return withCors(jsonResponse({ error: "decision required" }, 400), reqOrigin);
      }
      try {
        const { approval, updatedApp } = store.decideApproval(
          approvalId,
          session.user,
          body.decision,
          body.role ?? "user",
        );
        if (updatedApp) {
          sse.broadcast({ type: "acl.upsert", acl: store.buildAclRecord(updatedApp) });
        }
        return withCors(jsonResponse({ approval }), reqOrigin);
      } catch (err) {
        return withCors(jsonResponse({ error: err instanceof Error ? err.message : "error" }, 400), reqOrigin);
      }
    }

    return withCors(jsonResponse({ error: "not_found" }, 404), reqOrigin);
  };
}
