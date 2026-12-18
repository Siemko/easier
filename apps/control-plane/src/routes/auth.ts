import {
  renderAuthNoticePage,
  renderCheckInboxPage,
  renderConsentPage,
  type ConsentReason,
  renderLoginPage,
  renderLogoutPage,
  renderMagicConfirmPage,
  renderRequestAccessPage,
} from "../auth-pages.ts";
import { optionalString, readForm, readJson } from "../http/body.ts";
import { GOOGLE_ISSUER } from "../google-oidc.ts";
import type { AppContext, AppRouter, Session, SignInTarget } from "../http/context.ts";
import { htmlCsp, htmlResponse, jsonResponse } from "../http/respond.ts";
import { sendMagicLinkEmail } from "../mailer.ts";
import { canReadOps } from "../operators.ts";
import type { AppRecord, UserRecord } from "../store/index.ts";
import type { IssuedToken } from "../store/sessions.ts";
import { AGENT_TOKEN_MAX_DAYS, agentTokenDays, hashSecret, secretsEqual } from "../store/tokens.ts";

const LINK_EXPIRED_HTML = "<h1>Link expired or already used</h1><p>Please request a new magic sign-in link.</p>";
const FOREIGN_FORM_HTML = "<h1>Request refused</h1><p>This form must be submitted from an Easier sign-in page.</p>";
const ACCOUNT_SUSPENDED_HTML =
  "<h1>Account suspended</h1><p>This account has been suspended and cannot sign in. Contact the Easier team if you believe this is a mistake.</p>";
const SOURCE_REVOKED = {
  error: "unauthorized",
  message: "Your credentials were revoked (signed out everywhere). Sign in again.",
} as const;

/**
 * The IAP's per-sign-in state (`/auth/authorize?state=`), echoed to the app's callback, where the IAP checks it against
 * the cookie it set in the browser that started the sign-in. Opaque to us: anything else is dropped (the IAP then
 * starts the sign-in over once).
 */
const IAP_STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
export const cleanIapState = (raw: unknown): string =>
  typeof raw === "string" && IAP_STATE_RE.test(raw) ? raw : "";

/** The longest `return_to` we pass on (the IAP's callback URL carries it). */
const MAX_RETURN_TO_LENGTH = 2048;

/** Decodes every `%XX` to the character of that byte, leniently: `%E9` alone (not valid UTF-8) and a stray `%` stay. */
const decodePercentBytes = (text: string): string =>
  text.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** A control character, or a backslash (browsers read it as a slash in a path). */
const UNSAFE_PATH_CHARS = /[\\\u0000-\u001f\u007f]/;

/**
 * A path in the app, with its query and fragment (the IAP accepts nothing else either), else `/`. The rules are about
 * the path: it must start with a single `/` (also once decoded, up to four times, which covers `%255C`), have no `.` or `..`
 * segment (which could lead out of the path the IAP checked), and no backslash or control character, raw or encoded.
 * Ordinary escapes (`%25`, `%E9`, `%3A%5C` in a query) pass: an encoded backslash in the query string stays inside the
 * query. A raw control character or backslash anywhere is refused (a header must not carry one). The value is later
 * put in a URL parameter and redirected to on the app's own origin, so what passes can only name a path there.
 */
export const cleanReturnTo = (raw: unknown): string => {
  if (typeof raw !== "string" || raw.length > MAX_RETURN_TO_LENGTH) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//")) return "/";
  if (UNSAFE_PATH_CHARS.test(raw)) return "/";
  let path = raw.split(/[?#]/, 1)[0]!;
  for (let round = 0; round < 4; round++) {
    if (UNSAFE_PATH_CHARS.test(path) || path.startsWith("//")) return "/";
    if (path.split("/").some((segment) => segment === "." || segment === "..")) return "/";
    const decoded = decodePercentBytes(path);
    if (decoded === path) return raw;
    path = decoded;
  }
  // Still changing after four decodings: no honest link is encoded that deep.
  return "/";
};

/** `res` with more `Set-Cookie` headers. */
function withCookies(res: Response, cookies: readonly string[]): Response {
  if (cookies.length === 0) return res;
  const headers = new Headers(res.headers);
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Why a Google account can't sign in, for people. */
const GOOGLE_REFUSALS = {
  no_email: "Your Google account didn't share an email address with Easier.",
  email_not_verified: "Google hasn't verified this account's email address.",
  email_not_authoritative:
    "This Google account uses an email address Google doesn't manage, so it can't vouch for it. Sign in with an emailed link to that address instead.",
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
  const promo = config.sharePromo !== false;
  // The browser form posts of these pages change cookies or act for the signed-in user: like cookie-authenticated
  // API mutations, they must come from our own pages (or the dashboard).
  const foreignForm = (req: Request) => (ctx.isTrustedFormOrigin(req) ? null : htmlResponse(FOREIGN_FORM_HTML, 403));

  const requestAccessPage = (app: AppRecord, user: UserRecord, extraHeaders?: Record<string, string>) =>
    htmlResponse(
      renderRequestAccessPage({
        appSlug: app.slug,
        appId: app.id,
        ownerEmail: app.owner_email,
        userEmail: user.email,
        promo,
      }),
      403,
      extraHeaders,
    );

  const googleOrigin = new URL(config.google?.issuer ?? GOOGLE_ISSUER).origin;
  // The login form's POST redirects to the app's IAP callback when dev auth is on; the Google form's to Google.
  const loginPage = (app: AppRecord, returnTo: string, iapState: string, error?: string, status = 200) =>
    htmlResponse(
      renderLoginPage({
        appSlug: app.slug,
        appId: app.id,
        returnTo,
        iapState,
        error,
        google: Boolean(ctx.google),
        devAuth: ctx.isDevAuthEnabled(),
        promo,
      }),
      status,
      { "Content-Security-Policy": htmlCsp([ctx.appUrl(app.hostname), ...(ctx.google ? [googleOrigin] : [])]) },
    );

  const notice = (status: number, title: string, message: string, retryUrl?: string, retryLabel?: string) =>
    htmlResponse(renderAuthNoticePage({ title, message, retryUrl, retryLabel }), status);

  /**
   * Signs the user in (a browser session) and continues where the sign-in was headed: the app's IAP callback with a
   * one-time code (or its "request access" page) or the dashboard. `cookies` are added to the response.
   */
  const completeSignIn = async (user: UserRecord, target: SignInTarget, cookies: readonly string[] = []) => {
    const issued = await store.sessions.createToken(user.id, "session");
    if (target.appId) {
      const app = await store.apps.getById(target.appId);
      if (!app) return withCookies(htmlResponse("<h1>App not found</h1>", 404), cookies);
      const role = await store.apps.roleOf(app, user);
      if (!role) {
        return withCookies(requestAccessPage(app, user, { "Set-Cookie": ctx.sessionCookie(issued.token) }), cookies);
      }
      const code = await store.sessions.createAuthCode(app.id, user.id, issued.session_ver);
      return ctx.issueCallbackRedirect(app.hostname, code, target.returnTo, {
        cpToken: issued.token,
        iapState: target.iapState,
        cookies,
      });
    }
    // The session travels only in the HttpOnly cookie on this (API) origin, which the dashboard (same site) sends
    // with its credentialed requests: never in a URL.
    const headers = new Headers({ Location: `${config.webOrigin}/` });
    headers.append("Set-Cookie", ctx.sessionCookie(issued.token));
    for (const cookie of cookies) headers.append("Set-Cookie", cookie);
    return new Response(null, { status: 302, headers });
  };

  /** Where to start a failed sign-in over: the app's sign-in page, or the dashboard. */
  const retryUrlFor = (target: SignInTarget) =>
    target.appId
      ? `/auth/authorize?app=${encodeURIComponent(target.appId)}&return_to=${encodeURIComponent(target.returnTo)}` +
        (target.iapState ? `&state=${encodeURIComponent(target.iapState)}` : "")
      : `${config.webOrigin}/`;

  /**
   * The consent page: an app other than the user's own may not learn who they are (their email address and name, sent
   * with every request) because a link sent them here, whether it is public, open to their organization or was shared
   * with them (an owner can share with any address, unasked). The form is tied to this session and this app
   * (`consentToken`); Cancel leaves without a code.
   */
  const consentToken = (session: Session, app: AppRecord) => hashSecret(`sign-in-consent\0${session.tokenHash}\0${app.id}`);
  const consentPage = (
    session: Session,
    app: AppRecord,
    reason: ConsentReason,
    returnTo: string,
    iapState: string,
  ) => {
    const appOrigin = ctx.appUrl(app.hostname);
    return htmlResponse(
      renderConsentPage({
        reason,
        appSlug: app.slug,
        appHost: app.hostname,
        appId: app.id,
        userEmail: session.user.email,
        returnTo,
        iapState,
        token: consentToken(session, app),
        // A public app has an anonymous view (the IAP serves it without a sign-in); an org app has none, so Cancel
        // goes to the dashboard rather than back into the sign-in.
        cancelUrl: app.visibility === "public" ? `${appOrigin}${returnTo}` : `${config.webOrigin}/`,
      }),
      200,
      { "Content-Security-Policy": htmlCsp([appOrigin]) },
    );
  };

  /** The redirect to the app's callback with `code`. */
  const redirectWithCode = (app: AppRecord, code: string, returnTo: string, iapState: string) =>
    ctx.issueCallbackRedirect(app.hostname, code, returnTo, { iapState });

  // Browser flows (auth broker for the IAPs)
  router.get("/auth/authorize", "public", async ({ req, url }) => {
    const appId = url.searchParams.get("app") ?? "";
    const returnTo = cleanReturnTo(url.searchParams.get("return_to"));
    const iapState = cleanIapState(url.searchParams.get("state"));
    const app = await store.apps.getById(appId);
    if (!app) return htmlResponse("<h1>App not found</h1>", 404);
    const session = await ctx.resolveSession(req);
    if (!session) return loginPage(app, returnTo, iapState);
    const access = await store.apps.accessOf(app, session.user);
    if (!access) return requestAccessPage(app, session.user);
    // The session cookie rides any top-level navigation to this URL (SameSite=Lax), from any site, so a link alone
    // must not identify the user to an app, however they came by it: an owner can share with any address without
    // asking (no acceptance, no notice). Only the owner is not asked. A bearer token (a CLI, an agent, the eval
    // harness) is the holder acting on purpose: a page of another site can't make a browser send one.
    if (access.via !== "owner" && !session.viaBearer && !(await store.sessions.hasSignInConsent(session.user.id, app.id))) {
      return consentPage(session, app, access.via, returnTo, iapState);
    }
    // Bound to the version this session was validated at: void once the user signs out everywhere.
    const code = await store.sessions.createAuthCode(app.id, session.user.id, session.user.session_ver);
    return redirectWithCode(app, code, returnTo, iapState);
  });

  // "Continue" of the consent page. A POST from our own origin carrying the token of this session and app: a page of
  // another site can neither send the right Origin nor know the token, so only the person who saw the page agrees.
  router.post("/auth/consent", "public", async ({ req }) => {
    if (req.headers.get("origin") !== ctx.publicCpOrigin()) return htmlResponse(FOREIGN_FORM_HTML, 403);
    const session = await ctx.resolveSession(req);
    const form = await readForm(req);
    const app = form ? await store.apps.getById(String(form.get("app") ?? "")) : null;
    if (!session || !form || !app) return htmlResponse("<h1>Invalid consent request</h1>", 400);
    if (!secretsEqual(String(form.get("consent_token") ?? ""), consentToken(session, app))) {
      return htmlResponse(FOREIGN_FORM_HTML, 403);
    }
    const access = await store.apps.accessOf(app, session.user);
    if (!access) return requestAccessPage(app, session.user);
    // The consent and the code are written in one transaction that re-checks this session: a sign-out everywhere
    // between the checks above and here leaves neither (see `consentAndCreateAuthCode`).
    const code =
      access.via === "owner"
        ? await store.sessions.createAuthCode(app.id, session.user.id, session.user.session_ver)
        : await store.sessions.consentAndCreateAuthCode(session.user.id, session.tokenHash, app.id);
    if (!code) return htmlResponse("<h1>Your session ended</h1><p>Sign in again to continue.</p>", 401);
    return redirectWithCode(app, code, cleanReturnTo(form.get("return_to")), cleanIapState(form.get("iap_state")));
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
    const returnTo = cleanReturnTo(form.get("return_to"));
    const iapState = cleanIapState(form.get("iap_state"));
    const app = await store.apps.getById(appId);
    if (!app) return htmlResponse("<h1>App not found</h1>", 404);
    if (!email || !email.includes("@")) return loginPage(app, returnTo, iapState, "Enter a valid email address.", 400);
    if (await store.abuse.isEmailSuspended(email)) return htmlResponse(ACCOUNT_SUSPENDED_HTML, 403);

    // Security (C1): In production, POST /auth/authorize ALWAYS sends a verified Magic Link!
    if (!ctx.isDevAuthEnabled()) {
      const requester = ctx.signInRequester(req);
      const created = await store.sessions.createMagicLink(email, {
        appId: app.id,
        returnTo,
        iapState,
        requester: requester.handle,
      });
      if ("rateLimited" in created) {
        return htmlResponse("<h1>Too many requests</h1><p>Try again in a few minutes.</p>", 429);
      }
      const magicUrl = `${ctx.publicCpOrigin()}/auth/magic?token=${encodeURIComponent(created.rawToken)}`;
      await sendMagicLinkEmail({ to: email, magicUrl, appSlug: app.slug });
      return htmlResponse(renderCheckInboxPage({ email, appSlug: app.slug, promo }), 200, { "Set-Cookie": requester.cookie });
    }

    return completeSignIn(await store.users.upsert(email), { appId: app.id, returnTo, iapState });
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
        promo,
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
    // Browsers on other sites may not use it (a top-level form post could plant this browser's requester cookie for a
    // link of the attacker's, hiding the forwarded-link warning). Callers without an Origin (the CLI, scripts) may,
    // but get no requester cookie: their links always warn when opened.
    const origin = req.headers.get("origin");
    if (origin !== null && !ctx.isTrustedFormOrigin(req)) return jsonResponse({ error: "forbidden_origin" }, 403);
    const requester = origin !== null ? ctx.signInRequester(req) : null;
    const body = await readJson<{ email: string; app_id: string; return_to: string }>(req);
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email || !email.includes("@")) return jsonResponse({ error: "valid_email_required" }, 400);
    if (await store.abuse.isEmailSuspended(email)) {
      return jsonResponse({ error: "account_suspended", message: "This account has been suspended." }, 403);
    }

    const appId = optionalString(body?.app_id);
    const created = await store.sessions.createMagicLink(email, {
      appId,
      // A path in the app, like the form posts' (the IAP checks it again): never somewhere else.
      returnTo: cleanReturnTo(body?.return_to),
      ...(requester ? { requester: requester.handle } : {}),
    });
    if ("rateLimited" in created) {
      return jsonResponse(
        { error: "rate_limited", message: "Too many sign-in links requested. Try again in a few minutes." },
        429,
      );
    }

    const magicUrl = `${ctx.publicCpOrigin()}/auth/magic?token=${encodeURIComponent(created.rawToken)}`;
    const app = appId ? await store.apps.getById(appId) : null;
    const sent = await sendMagicLinkEmail({ to: email, magicUrl, appSlug: app?.slug });

    return jsonResponse(
      {
        ok: true,
        provider: sent.provider,
        message: `Magic sign-in link sent to ${email} (expires in 10 minutes).`,
        dev_preview_url: sent.devPreviewUrl,
      },
      200,
      requester ? { "Set-Cookie": requester.cookie } : undefined,
    );
  });

  // Safe-Links-proof: GET only peeks; the token is consumed by the confirmation form's POST.
  router.get("/auth/magic", "public", async ({ req, url }) => {
    const rawToken = url.searchParams.get("token") ?? "";
    const peeked = rawToken ? await store.sessions.peekMagicLink(rawToken) : null;
    if (!peeked) return htmlResponse(LINK_EXPIRED_HTML, 401);
    const app = peeked.app_id ? await store.apps.getById(peeked.app_id) : null;
    // The confirmation POST redirects to the app's IAP callback or to the web app.
    const destination = app ? ctx.appUrl(app.hostname) : config.webOrigin;
    // Requested from this browser? A forwarded link (or one opened on another device) says so before signing in.
    const requester = ctx.readSignInRequester(req);
    const sameBrowser =
      peeked.requester_hash !== "" && requester !== "" && secretsEqual(hashSecret(requester), peeked.requester_hash);
    const page = renderMagicConfirmPage({
      email: peeked.email,
      token: rawToken,
      appSlug: app?.slug,
      otherBrowser: !sameBrowser,
      promo,
    });
    return htmlResponse(page, 200, {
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
    return completeSignIn(await store.users.upsert(consumed.email), {
      appId: consumed.app_id,
      returnTo: consumed.return_to,
      iapState: consumed.iap_state,
    });
  });

  // Google sign-in (docs/operations/google-sign-in.md): OpenID Connect authorization code flow with PKCE, state and
  // nonce (openid-client). Which sign-ins the browser may start (the dashboard asks).
  router.get("/v1/auth/providers", "public", () => jsonResponse({ google: Boolean(ctx.google), email: true }));

  // Starts a sign-in at Google from our pages (the app sign-in page, the dashboard): a POST with an allowed Origin, like
  // every auth form. The flow (state, nonce, PKCE verifier, where to continue) stays server-side; the browser gets only
  // a short-lived cookie with its handle, which the callback must present (login CSRF).
  router.post("/auth/google/start", "public", async ({ req }) => {
    const refused = foreignForm(req);
    if (refused) return refused;
    if (!ctx.google) {
      return notice(404, "Google sign-in is off", "Sign in with an emailed link instead.", `${config.webOrigin}/`);
    }
    const form = await readForm(req);
    if (!form) return htmlResponse("<h1>Invalid form submission</h1>", 400);
    const appId = String(form.get("app") ?? "");
    const app = appId ? await store.apps.getById(appId) : null;
    if (appId && !app) return htmlResponse("<h1>App not found</h1>", 404);
    const target: SignInTarget = {
      appId: app?.id ?? "",
      returnTo: cleanReturnTo(form.get("return_to")),
      iapState: cleanIapState(form.get("iap_state")),
    };
    let started;
    try {
      started = await ctx.google.start(`${ctx.publicCpOrigin()}/auth/google/callback`);
    } catch (err) {
      console.error("[auth] Google sign-in unavailable (discovery failed):", (err as Error)?.message);
      return notice(
        503,
        "Google sign-in is unavailable",
        "We couldn't reach Google. Try again in a minute, or sign in with an emailed link.",
        retryUrlFor(target),
        "Back to sign-in",
      );
    }
    const handle = await store.identities.createFlow({
      provider: "google",
      state: started.state,
      nonce: started.nonce,
      codeVerifier: started.codeVerifier,
      ...target,
    });
    return new Response(null, {
      status: 303,
      headers: {
        Location: started.url.toString(),
        "Set-Cookie": ctx.oauthFlowCookie(started.state, handle),
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
      },
    });
  });

  // Google's redirect back. The flow is taken (single use) only with this browser's flow cookie and the matching
  // state; openid-client then redeems the code (PKCE) and validates the ID token (issuer, audience, expiry, nonce).
  router.get("/auth/google/callback", "public", async ({ req, url }) => {
    const state = url.searchParams.get("state") ?? "";
    if (!ctx.google) return notice(404, "Google sign-in is off", "Sign in with an emailed link instead.");
    const flow = await store.identities.consumeFlow(ctx.readOAuthFlowCookie(req, state), state, "google");
    if (!flow) {
      // Nothing was taken: leave every flow cookie alone (one with this name may belong to a sign-in in progress).
      return notice(
        400,
        "Sign-in expired",
        "This sign-in took too long or was already used. Start it again.",
        `${config.webOrigin}/`,
        "Go to Easier",
      );
    }
    // The flow is spent: its cookie goes with every answer from here on.
    const clear = ctx.clearOAuthFlowCookie(state);
    const fail = (res: Response) => withCookies(res, [clear]);
    const target: SignInTarget = { appId: flow.appId, returnTo: flow.returnTo, iapState: flow.iapState };
    if (url.searchParams.has("error")) {
      return fail(notice(401, "Sign-in cancelled", "Google sign-in didn't complete.", retryUrlFor(target)));
    }
    let claims;
    try {
      // Our public origin, never the request's Host: it is also the redirect_uri Google checks.
      claims = await ctx.google.finish(new URL(`${url.pathname}${url.search}`, ctx.publicCpOrigin()), flow);
    } catch (err) {
      console.warn("[auth] Google sign-in refused:", (err as Error)?.message);
      return fail(notice(401, "Sign-in failed", "We couldn't verify the sign-in with Google.", retryUrlFor(target)));
    }
    // Refused before anything is linked or created for it (the user's own email is checked again below).
    if (typeof claims.email === "string" && (await store.abuse.isEmailSuspended(claims.email))) {
      return fail(htmlResponse(ACCOUNT_SUSPENDED_HTML, 403));
    }
    const result = await store.identities.signInWithGoogle(claims);
    if (!result.ok) {
      return fail(notice(403, "Can't sign in with this Google account", GOOGLE_REFUSALS[result.reason], retryUrlFor(target)));
    }
    if (await store.abuse.isEmailSuspended(result.user.email)) return fail(htmlResponse(ACCOUNT_SUSPENDED_HTML, 403));
    if (result.linked) {
      await store.audit.record(
        "",
        result.user.email,
        "human",
        "user.identity_linked",
        "Linked a Google account",
        { user_id: result.user.id, provider: "google" },
      );
    }
    return completeSignIn(result.user, target, [clear]);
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
      // The Google Workspace domain Google vouched for at the user's last Google sign-in ('' if none): a verified org.
      google_workspace_domain: await store.identities.workspaceDomain(session.user.id),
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
