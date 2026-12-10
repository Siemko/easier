import {
  renderCheckInboxPage,
  renderLoginPage,
  renderMagicConfirmPage,
  renderRequestAccessPage,
} from "../auth-pages.ts";
import { optionalString, readForm, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { htmlCsp, htmlResponse, jsonResponse } from "../http/respond.ts";
import { sendMagicLinkEmail } from "../mailer.ts";
import type { AppRecord, UserRecord } from "../store/index.ts";

const LINK_EXPIRED_HTML = "<h1>Link expired or already used</h1><p>Please request a new magic sign-in link.</p>";

export function registerAuthRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, config } = ctx;

  const requestAccessPage = (app: AppRecord, user: UserRecord, extraHeaders?: Record<string, string>) =>
    htmlResponse(
      renderRequestAccessPage({ appSlug: app.slug, appId: app.id, ownerEmail: app.owner_email, userEmail: user.email }),
      403,
      extraHeaders,
    );

  // The login form's POST redirects to the app's IAP callback when dev auth is on.
  const loginPage = (app: AppRecord, returnTo: string, error?: string, status = 200) =>
    htmlResponse(renderLoginPage({ appSlug: app.slug, appId: app.id, returnTo, error }), status, {
      "Content-Security-Policy": htmlCsp([ctx.appUrl(app.hostname)]),
    });

  // Browser flows (auth broker for the IAPs)
  router.get("/auth/authorize", "public", async ({ req, url }) => {
    const appId = url.searchParams.get("app") ?? "";
    const returnTo = url.searchParams.get("return_to") ?? "/";
    const app = await store.apps.getById(appId);
    if (!app) return htmlResponse("<h1>App not found</h1>", 404);
    const session = await ctx.resolveSession(req);
    if (!session) return loginPage(app, returnTo);
    const role = await store.apps.roleOf(app, session.user);
    if (!role) return requestAccessPage(app, session.user);
    const code = await store.sessions.createAuthCode(app.id, session.user.id);
    return ctx.issueCallbackRedirect(app.hostname, code, returnTo);
  });

  router.post("/auth/authorize", "public", async ({ req }) => {
    const form = await readForm(req);
    if (!form) return htmlResponse("<h1>Invalid form submission</h1>", 400);
    const email = String(form.get("email") ?? "")
      .trim()
      .toLowerCase();
    const appId = String(form.get("app") ?? "");
    const returnTo = String(form.get("return_to") ?? "/");
    const app = await store.apps.getById(appId);
    if (!app) return htmlResponse("<h1>App not found</h1>", 404);
    if (!email || !email.includes("@")) return loginPage(app, returnTo, "Enter a valid email address.", 400);

    // Security (C1): In production, POST /auth/authorize ALWAYS sends a verified Magic Link!
    if (!ctx.isDevAuthEnabled()) {
      const created = await store.sessions.createMagicLink(email, { appId: app.id, returnTo });
      if ("rateLimited" in created) {
        return htmlResponse("<h1>Too many requests</h1><p>Try again in a few minutes.</p>", 429);
      }
      const magicUrl = `${ctx.publicCpOrigin()}/auth/magic?token=${encodeURIComponent(created.rawToken)}`;
      await sendMagicLinkEmail({ to: email, magicUrl, appSlug: app.slug });
      return htmlResponse(renderCheckInboxPage({ email, appSlug: app.slug }));
    }

    const user = await store.users.upsert(email);
    const cpToken = await store.sessions.createToken(user.id, "human");
    const role = await store.apps.roleOf(app, user);
    if (!role) return requestAccessPage(app, user, { "Set-Cookie": ctx.sessionCookie(cpToken) });
    const code = await store.sessions.createAuthCode(app.id, user.id);
    return ctx.issueCallbackRedirect(app.hostname, code, returnTo, cpToken);
  });

  router.post("/auth/request-access", "public", async ({ req }) => {
    const session = await ctx.resolveSession(req);
    const form = await readForm(req);
    const app = form ? await store.apps.getById(String(form.get("app") ?? "")) : null;
    if (!session || !app) return htmlResponse("<h1>Invalid access request</h1>", 400);
    await store.approvals.createAccessRequest(app, session.user);
    return htmlResponse(
      renderRequestAccessPage({
        appSlug: app.slug,
        appId: app.id,
        ownerEmail: app.owner_email,
        userEmail: session.user.email,
        requested: true,
      }),
    );
  });

  router.get("/auth/logout", "public", ({ url }) => {
    const appId = url.searchParams.get("app") ?? "";
    const redirect = appId ? `/auth/authorize?app=${encodeURIComponent(appId)}` : "/";
    return new Response(null, {
      status: 302,
      headers: { Location: redirect, "Set-Cookie": ctx.clearSessionCookie() },
    });
  });

  // Hardened Email Magic Link Auth (SHA-256 hashed, 10m TTL, rate-limited, Safe-Links-proof!)
  router.post("/v1/auth/magic-link/request", "public", async ({ req }) => {
    const body = await readJson<{ email: string; app_id: string; return_to: string }>(req);
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email || !email.includes("@")) return jsonResponse({ error: "valid_email_required" }, 400);

    const appId = optionalString(body?.app_id);
    const created = await store.sessions.createMagicLink(email, { appId, returnTo: optionalString(body?.return_to) });
    if ("rateLimited" in created) {
      return jsonResponse(
        { error: "rate_limited", message: "Too many sign-in links requested. Try again in a few minutes." },
        429,
      );
    }

    const magicUrl = `${ctx.publicCpOrigin()}/auth/magic?token=${encodeURIComponent(created.rawToken)}`;
    const app = appId ? await store.apps.getById(appId) : null;
    const sent = await sendMagicLinkEmail({ to: email, magicUrl, appSlug: app?.slug });

    return jsonResponse({
      ok: true,
      provider: sent.provider,
      message: `Magic sign-in link sent to ${email} (expires in 10 minutes).`,
      dev_preview_url: sent.devPreviewUrl,
    });
  });

  // Safe-Links-proof: GET only peeks; the token is consumed by the confirmation form's POST.
  router.get("/auth/magic", "public", async ({ url }) => {
    const rawToken = url.searchParams.get("token") ?? "";
    const peeked = rawToken ? await store.sessions.peekMagicLink(rawToken) : null;
    if (!peeked) return htmlResponse(LINK_EXPIRED_HTML, 401);
    const app = peeked.app_id ? await store.apps.getById(peeked.app_id) : null;
    // The confirmation POST redirects to the app's IAP callback or to the web app.
    const destination = app ? ctx.appUrl(app.hostname) : config.webOrigin;
    return htmlResponse(renderMagicConfirmPage({ email: peeked.email, token: rawToken, appSlug: app?.slug }), 200, {
      "Content-Security-Policy": htmlCsp([destination]),
    });
  });

  router.post("/auth/magic/verify", "public", async ({ req }) => {
    const form = await readForm(req);
    const rawToken = String(form?.get("token") ?? "");
    const consumed = rawToken ? await store.sessions.consumeMagicLink(rawToken) : null;
    if (!consumed) return htmlResponse(LINK_EXPIRED_HTML, 401);
    const user = await store.users.upsert(consumed.email);
    const cpToken = await store.sessions.createToken(user.id, "human");

    if (consumed.app_id) {
      const app = await store.apps.getById(consumed.app_id);
      if (!app) return htmlResponse("<h1>App not found</h1>", 404);
      const role = await store.apps.roleOf(app, user);
      if (!role) return requestAccessPage(app, user, { "Set-Cookie": ctx.sessionCookie(cpToken) });
      const code = await store.sessions.createAuthCode(app.id, user.id);
      return ctx.issueCallbackRedirect(app.hostname, code, consumed.return_to, cpToken);
    }

    return new Response(null, {
      status: 302,
      headers: {
        Location: `${config.webOrigin}/?token=${encodeURIComponent(cpToken)}`,
        "Set-Cookie": ctx.sessionCookie(cpToken),
      },
    });
  });

  // Dev-only login API (strictly disabled in production — C1!)
  router.post("/v1/auth/login", "public", async ({ req }) => {
    if (!ctx.isDevAuthEnabled()) {
      return jsonResponse(
        { error: "dev_auth_disabled", message: "Use /v1/auth/magic-link/request in production." },
        403,
      );
    }
    const body = await readJson<{ email: string; display_name: string; actor_type: "human" | "agent" }>(req);
    if (typeof body?.email !== "string" || !body.email.includes("@")) {
      return jsonResponse({ error: "valid email required" }, 400);
    }
    const actorType = body.actor_type === "agent" ? "agent" : "human";
    const user = await store.users.upsert(body.email, optionalString(body.display_name));
    const token = await store.sessions.createToken(user.id, actorType);
    return jsonResponse({ token, user, actor_type: actorType }, 200, { "Set-Cookie": ctx.sessionCookie(token) });
  });

  router.get("/v1/me", "session", ({ session }) => jsonResponse({ user: session.user, actor_type: session.actorType }));

  // Human-only: mint a human-typed token for the CLI (human-only actions such as `easier env set` need it)
  router.post("/v1/auth/cli-tokens", "session", async ({ session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_mint_tokens" }, 403);
    const cliToken = await store.sessions.createToken(session.user.id, "human");
    return jsonResponse({ token: cliToken, actor_type: "human" }, 201);
  });

  // Human-only endpoint to mint scoped agent tokens (C1)
  router.post("/v1/auth/agent-tokens", "session", async ({ session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_mint_tokens" }, 403);
    const agentToken = await store.sessions.createToken(session.user.id, "agent");
    return jsonResponse({ token: agentToken, actor_type: "agent" }, 201);
  });
}
