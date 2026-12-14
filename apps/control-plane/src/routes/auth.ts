import {
  renderCheckInboxPage,
  renderLoginPage,
  renderLogoutPage,
  renderMagicConfirmPage,
  renderRequestAccessPage,
} from "../auth-pages.ts";
import { optionalString, readForm, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { htmlCsp, htmlResponse, jsonResponse } from "../http/respond.ts";
import { sendMagicLinkEmail } from "../mailer.ts";
import { canReadOps } from "../operators.ts";
import type { AppRecord, UserRecord } from "../store/index.ts";
import type { IssuedToken } from "../store/sessions.ts";
import { AGENT_TOKEN_MAX_DAYS, agentTokenDays, hashSecret } from "../store/tokens.ts";

const LINK_EXPIRED_HTML = "<h1>Link expired or already used</h1><p>Please request a new magic sign-in link.</p>";
const FOREIGN_FORM_HTML = "<h1>Request refused</h1><p>This form must be submitted from an Easier sign-in page.</p>";
const ACCOUNT_SUSPENDED_HTML =
  "<h1>Account suspended</h1><p>This account has been suspended and cannot sign in. Contact the Easier team if you believe this is a mistake.</p>";
const SOURCE_REVOKED = {
  error: "unauthorized",
  message: "Your credentials were revoked (signed out everywhere). Sign in again.",
} as const;

/** A minted token as the API returns it (the only time the raw token is ever shown). */
const tokenPayload = (issued: IssuedToken) => ({
  token: issued.token,
  prefix: issued.prefix,
  kind: issued.kind,
  actor_type: issued.actor_type,
  expires_at: issued.expires_at ? new Date(issued.expires_at).toISOString() : null,
});

export function registerAuthRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, config } = ctx;
  // The browser form posts of these pages change cookies or act for the signed-in user: like cookie-authenticated
  // API mutations, they must come from our own pages (or the dashboard).
  const foreignForm = (req: Request) => (ctx.isTrustedFormOrigin(req) ? null : htmlResponse(FOREIGN_FORM_HTML, 403));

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
    // Bound to the version this session was validated at: void once the user signs out everywhere.
    const code = await store.sessions.createAuthCode(app.id, session.user.id, session.user.session_ver);
    return ctx.issueCallbackRedirect(app.hostname, code, returnTo);
  });

  router.post("/auth/authorize", "public", async ({ req }) => {
    const refused = foreignForm(req);
    if (refused) return refused;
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
    if (await store.abuse.isEmailSuspended(email)) return htmlResponse(ACCOUNT_SUSPENDED_HTML, 403);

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
    const issued = await store.sessions.createToken(user.id, "session");
    const role = await store.apps.roleOf(app, user);
    if (!role) return requestAccessPage(app, user, { "Set-Cookie": ctx.sessionCookie(issued.token) });
    const code = await store.sessions.createAuthCode(app.id, user.id, issued.session_ver);
    return ctx.issueCallbackRedirect(app.hostname, code, returnTo, issued.token);
  });

  router.post("/auth/request-access", "public", async ({ req }) => {
    const refused = foreignForm(req);
    if (refused) return refused;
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

  // GET only asks (a link or a prefetch can't sign anyone out); the confirmation form's POST signs out and, without
  // an app, redirects to the web app, so the page's CSP must allow that destination.
  router.get("/auth/logout", "public", ({ url }) => {
    const appId = url.searchParams.get("app") ?? "";
    return htmlResponse(renderLogoutPage({ appId }), 200, {
      "Content-Security-Policy": htmlCsp(appId ? [] : [config.webOrigin]),
    });
  });

  router.post("/auth/logout", "public", async ({ req }) => {
    const refused = foreignForm(req);
    if (refused) return refused;
    const form = await readForm(req);
    const cookieToken = ctx.readSessionCookie(req);
    if (cookieToken) await store.sessions.revokeToken(hashSecret(cookieToken));
    const appId = String(form?.get("app") ?? "");
    const redirect = appId ? `/auth/authorize?app=${encodeURIComponent(appId)}` : `${config.webOrigin}/`;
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
    if (await store.abuse.isEmailSuspended(email)) {
      return jsonResponse({ error: "account_suspended", message: "This account has been suspended." }, 403);
    }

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
    const refused = foreignForm(req);
    if (refused) return refused;
    const form = await readForm(req);
    const rawToken = String(form?.get("token") ?? "");
    const consumed = rawToken ? await store.sessions.consumeMagicLink(rawToken) : null;
    if (!consumed) return htmlResponse(LINK_EXPIRED_HTML, 401);
    if (await store.abuse.isEmailSuspended(consumed.email)) return htmlResponse(ACCOUNT_SUSPENDED_HTML, 403);
    const user = await store.users.upsert(consumed.email);
    const issued = await store.sessions.createToken(user.id, "session");
    const cpToken = issued.token;

    if (consumed.app_id) {
      const app = await store.apps.getById(consumed.app_id);
      if (!app) return htmlResponse("<h1>App not found</h1>", 404);
      const role = await store.apps.roleOf(app, user);
      if (!role) return requestAccessPage(app, user, { "Set-Cookie": ctx.sessionCookie(cpToken) });
      const code = await store.sessions.createAuthCode(app.id, user.id, issued.session_ver);
      return ctx.issueCallbackRedirect(app.hostname, code, consumed.return_to, cpToken);
    }

    // The session travels only in the HttpOnly cookie on this (API) origin, which the dashboard (same site) sends
    // with its credentialed requests: never in a URL.
    return new Response(null, {
      status: 302,
      headers: { Location: `${config.webOrigin}/`, "Set-Cookie": ctx.sessionCookie(cpToken) },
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
    const body = await readJson<{
      email: string;
      display_name: string;
      actor_type: "human" | "agent";
      client: string;
    }>(req);
    if (typeof body?.email !== "string" || !body.email.includes("@")) {
      return jsonResponse({ error: "valid email required" }, 400);
    }
    if (await store.abuse.isEmailSuspended(body.email)) {
      return jsonResponse({ error: "account_suspended", message: "This account has been suspended." }, 403);
    }
    // The dashboard gets a browser session (cookie only); the CLI asks for a CLI token, agents for an agent token.
    const kind = body.actor_type === "agent" ? "agent" : body.client === "cli" ? "cli" : "session";
    const user = await store.users.upsert(body.email, optionalString(body.display_name));
    const issued = await store.sessions.createToken(user.id, kind);
    return jsonResponse({ ...tokenPayload(issued), user }, 200, { "Set-Cookie": ctx.sessionCookie(issued.token) });
  });

  // `is_operator`: whether the operator-only reports (/v1/ops/*) answer this session (people only, never agents).
  router.get("/v1/me", "session", async ({ session }) =>
    jsonResponse({
      user: session.user,
      actor_type: session.actorType,
      token_kind: session.tokenKind,
      is_operator: canReadOps(session),
      public_sharing: await store.abuse.publicSharingEligibility(session.user.id),
    }),
  );

  // Human-only: mint a human-typed token for the CLI (human-only actions such as `easier env set` need it)
  router.post("/v1/auth/cli-tokens", "session", async ({ session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_mint_tokens" }, 403);
    const issued = await store.sessions.mintFrom(session.tokenHash, session.user.id, "cli");
    return issued ? jsonResponse(tokenPayload(issued), 201) : jsonResponse(SOURCE_REVOKED, 401);
  });

  // Human-only endpoint to mint scoped agent tokens (C1), living `expires_in_days` (default 90, at most 365)
  router.post("/v1/auth/agent-tokens", "session", async ({ req, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_mint_tokens" }, 403);
    const days = agentTokenDays((await readJson<{ expires_in_days: number }>(req))?.expires_in_days);
    if (days === null) {
      return jsonResponse(
        {
          error: "invalid_expiry",
          message: `expires_in_days must be a whole number of days between 1 and ${AGENT_TOKEN_MAX_DAYS}`,
        },
        400,
      );
    }
    const issued = await store.sessions.mintFrom(session.tokenHash, session.user.id, "agent", { agentDays: days });
    return issued ? jsonResponse(tokenPayload(issued), 201) : jsonResponse(SOURCE_REVOKED, 401);
  });

  // The user's tokens, identified by their non-secret prefix (humans only: an agent has no business enumerating them).
  router.get("/v1/auth/tokens", "session", async ({ session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_list_tokens" }, 403);
    const tokens = await store.sessions.listTokens(session.user.id);
    const iso = (ms: number) => (ms ? new Date(ms).toISOString() : null);
    return jsonResponse({
      tokens: tokens.map((t) => ({ ...t, expires_at: iso(t.expires_at), last_used_at: iso(t.last_used_at) })),
    });
  });

  router.delete("/v1/auth/tokens/:prefix", "session", async ({ params, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_revoke_tokens" }, 403);
    const revoked = await store.sessions.revokeByPrefix(session.user.id, params["prefix"]!);
    return revoked ? jsonResponse({ revoked }) : jsonResponse({ error: "token_not_found" }, 404);
  });

  // Sign out: revokes the token this request used (the cookie's session, or the CLI's bearer token).
  router.post("/v1/auth/logout", "session", async ({ session }) => {
    await store.sessions.revokeToken(session.tokenHash);
    return jsonResponse({ ok: true }, 200, { "Set-Cookie": ctx.clearSessionCookie() });
  });

  // Sign out everywhere: every browser session and CLI token of the user, and their app sessions at the IAPs (via
  // session_ver). Agent tokens are separate credentials of unattended agents: revoked only on request.
  router.post("/v1/auth/logout-all", "session", async ({ req, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_sign_out_users" }, 403);
    const body = await readJson<{ agent_tokens: boolean }>(req);
    const agentTokens = body?.agent_tokens === true;
    const { sessionVer, revoked } = await store.sessions.signOutEverywhere(session.user.id, {
      agentTokens,
      inTx: (tx, result) =>
        store.audit.record(
          "",
          session.user.email,
          session.actorType,
          "user.signed_out_everywhere",
          agentTokens ? "Signed out everywhere and revoked every agent token" : "Signed out everywhere",
          { user_id: session.user.id, revoked: result.revoked, session_ver: result.sessionVer, agent_tokens: agentTokens },
          tx,
        ),
    });
    return jsonResponse({ ok: true, revoked, session_ver: sessionVer }, 200, {
      "Set-Cookie": ctx.clearSessionCookie(),
    });
  });

  router.post("/v1/auth/agent-tokens/revoke-all", "session", async ({ session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_revoke_tokens" }, 403);
    return jsonResponse({ ok: true, revoked: await store.sessions.revokeAgentTokens(session.user.id) });
  });

  // Moves a dashboard still holding a token from the old `?token=` handoff (bearer, from localStorage) onto a cookie
  // session: the bearer token, which was exposed, is consumed and a browser session minted in one transaction (of
  // concurrent exchanges of one token exactly one succeeds).
  router.post("/v1/auth/session", "session", async ({ req, session }) => {
    if (session.actorType === "agent" || session.tokenKind === "service") {
      return jsonResponse({ error: "human_session_required" }, 403);
    }
    if (!(req.headers.get("authorization") ?? "").startsWith("Bearer ")) return jsonResponse({ ok: true });
    const issued = await store.sessions.mintFrom(session.tokenHash, session.user.id, "session", {
      consumeSource: true,
    });
    if (!issued) return jsonResponse(SOURCE_REVOKED, 401);
    return jsonResponse({ ok: true }, 200, { "Set-Cookie": ctx.sessionCookie(issued.token) });
  });
}
