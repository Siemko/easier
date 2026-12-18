import { SHARE_PROMO_CSS, type SharePromoPlacement, sharePromoHtml } from "./share-promo.ts";

/** The "Shared with Easier" line and its styles, or nothing when the promo is off. */
const promo = (on: boolean | undefined, from: SharePromoPlacement) =>
  on ? { css: SHARE_PROMO_CSS, html: sharePromoHtml(from) } : { css: "", html: "" };

function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Google's "G" mark (inline: the pages' CSP loads nothing). */
const GOOGLE_G = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;

/** The hidden fields every form of the app sign-in page carries. */
const appFields = (params: { readonly appId: string; readonly returnTo: string; readonly iapState: string }) =>
  `<input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
      <input type="hidden" name="return_to" value="${escapeHtml(params.returnTo)}" />
      <input type="hidden" name="iap_state" value="${escapeHtml(params.iapState)}" />`;

/**
 * The sign-in page of an app (its IAP sends signed-out visitors here): Google first when it is configured, then an
 * emailed sign-in link. `devAuth` (development only): the email form signs in at once, with quick sign-in buttons.
 */
export function renderLoginPage(params: {
  readonly appSlug: string;
  readonly appId: string;
  readonly returnTo: string;
  readonly iapState: string;
  readonly google: boolean;
  readonly devAuth: boolean;
  readonly error?: string;
  /** Show the "Shared with Easier" line (share-promo.ts). */
  readonly promo?: boolean;
}): string {
  const fields = appFields(params);
  const line = promo(params.promo, "signin");
  const quick = (email: string) => `<form method="POST" action="/auth/authorize" style="flex:1">
        ${fields}
        <input type="hidden" name="email" value="${escapeHtml(email)}" />
        <button type="submit">${escapeHtml(email)}</button>
      </form>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in to ${escapeHtml(params.appSlug)} · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #181b24; border: 1px solid #2b3040; border-radius: 14px; padding: 2rem; width: min(400px, 90vw); box-sizing: border-box; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; overflow-wrap: anywhere; }
    p { color: #9ca3af; font-size: 0.92rem; line-height: 1.45; margin-top: 0; }
    label { display: block; font-size: 0.85rem; margin-bottom: 0.4rem; color: #d1d5db; }
    input { width: 100%; box-sizing: border-box; padding: 0.65rem 0.75rem; border-radius: 8px; border: 1px solid #374151; background: #0f1117; color: #fff; font-size: 0.95rem; margin-bottom: 1rem; }
    button { width: 100%; padding: 0.7rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
    button:hover { background: #2563eb; }
    button.google { display: flex; align-items: center; justify-content: center; gap: 0.6rem; background: #fff; color: #1f1f1f; border: 1px solid #dadce0; font-weight: 500; }
    button.google:hover { background: #f2f2f2; }
    .or { display: flex; align-items: center; gap: 0.75rem; color: #6b7280; font-size: 0.8rem; margin: 1.25rem 0; }
    .or::before, .or::after { content: ""; flex: 1; border-top: 1px solid #2b3040; }
    .quick { margin-top: 1rem; display: flex; gap: 0.5rem; }
    .quick button { background: #262b38; font-weight: 500; font-size: 0.82rem; padding: 0.5rem; }
    .quick button:hover { background: #32394a; }
    .err { color: #fca5a5; font-size: 0.85rem; margin-bottom: 0.75rem; }
    ${line.css}
  </style>
</head>
<body>
  <main class="card">
    <h1>Sign in to <code>${escapeHtml(params.appSlug)}</code></h1>
    <p>This app is shared through Easier. Sign in to open it.</p>
    ${params.error ? `<div class="err" role="alert">${escapeHtml(params.error)}</div>` : ""}
    ${
      params.google
        ? `<form method="POST" action="/auth/google/start">
      ${fields}
      <button type="submit" class="google">${GOOGLE_G}<span>Continue with Google</span></button>
    </form>
    <div class="or">or</div>`
        : ""
    }
    <form method="POST" action="/auth/authorize">
      ${fields}
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required autocomplete="email" placeholder="you@company.com"${params.google ? "" : " autofocus"} />
      <button type="submit">${params.devAuth ? "Continue (development sign-in)" : "Email me a sign-in link"}</button>
    </form>
    ${params.devAuth ? `<div class="quick">${quick("alice@acme.com")}${quick("bob@acme.com")}</div>` : ""}
    ${line.html}
  </main>
</body>
</html>`;
}

/** A short notice of the auth pages (a sign-in that failed or was cancelled), with a way to try again. */
export function renderAuthNoticePage(params: {
  readonly title: string;
  readonly message: string;
  readonly retryUrl?: string;
  readonly retryLabel?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(params.title)} · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #090b10; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #111520; border: 1px solid #232b3e; border-radius: 14px; padding: 2rem; width: min(410px, 90vw); box-sizing: border-box; text-align: center; }
    h1 { margin: 0 0 0.5rem; font-size: 1.3rem; }
    p { color: #94a3b8; font-size: 0.92rem; line-height: 1.5; }
    a { display: inline-block; margin-top: 0.5rem; color: #93c5fd; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(params.title)}</h1>
    <p>${escapeHtml(params.message)}</p>
    ${params.retryUrl ? `<a href="${escapeHtml(params.retryUrl)}">${escapeHtml(params.retryLabel ?? "Try again")}</a>` : ""}
  </main>
</body>
</html>`;
}

export function renderRequestAccessPage(params: {
  readonly appSlug: string;
  readonly appId: string;
  readonly ownerEmail: string;
  readonly userEmail: string;
  readonly requested?: boolean;
  readonly promo?: boolean;
}): string {
  const line = promo(params.promo, "request-access");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>You need access · ${escapeHtml(params.appSlug)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #181b24; border: 1px solid #2b3040; border-radius: 14px; padding: 2rem; width: min(420px, 90vw); box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
    p { color: #9ca3af; font-size: 0.93rem; line-height: 1.5; }
    button { padding: 0.7rem 1.2rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
    button:hover { background: #2563eb; }
    .ok { background: #064e3b; border: 1px solid #10b981; color: #d1fae5; padding: 0.8rem; border-radius: 8px; font-size: 0.9rem; }
    .meta { margin-top: 1.25rem; font-size: 0.82rem; color: #6b7280; }
    a { color: #93c5fd; }
    button.link { background: none; padding: 0; color: #93c5fd; font-weight: 400; font-size: inherit; text-decoration: underline; }
    ${line.css}
  </style>
</head>
<body>
  <div class="card">
    <h1>You need access</h1>
    <p><strong>${escapeHtml(params.appSlug)}</strong> is private. Signed in as <code>${escapeHtml(params.userEmail)}</code>.</p>
    ${
      params.requested
        ? `<div class="ok">Access request sent to <strong>${escapeHtml(params.ownerEmail)}</strong>. Refresh this page once approved.</div>`
        : `<form method="POST" action="/auth/request-access">
             <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
             <button type="submit">Request access</button>
           </form>`
    }
    <div class="meta">
      Owner: ${escapeHtml(params.ownerEmail)} ·
      <form method="POST" action="/auth/logout" style="display:inline">
        <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
        <button type="submit" class="link">Switch account</button>
      </form>
    </div>
    ${line.html}
  </div>
</body>
</html>`;
}

/**
 * "Continue to <app> as <email>?": asked before an app is told who the user is, unless the user owns it
 * (routes/auth.ts, `GET /auth/authorize`). `reason` is why the user can open it, for the page's wording. `token` ties
 * the form to the session and app; `cancelUrl` is where Cancel goes (no code is issued).
 */
export type ConsentReason = "public" | "org" | "grant";

const CONSENT_REASON_TEXT: Record<ConsentReason, string> = {
  public: "is open to anyone who visits it.",
  org: "is open to everyone in your organization.",
  grant: "was shared with you.",
};

export function renderConsentPage(params: {
  readonly reason: ConsentReason;
  readonly appSlug: string;
  readonly appHost: string;
  readonly appId: string;
  readonly userEmail: string;
  readonly returnTo: string;
  readonly iapState: string;
  readonly token: string;
  readonly cancelUrl: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Continue to ${escapeHtml(params.appSlug)} · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #181b24; border: 1px solid #2b3040; border-radius: 14px; padding: 2rem; width: min(420px, 90vw); box-sizing: border-box; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.75rem; font-size: 1.35rem; overflow-wrap: anywhere; }
    p { color: #9ca3af; font-size: 0.93rem; line-height: 1.5; }
    strong { color: #f3f4f6; overflow-wrap: anywhere; }
    .actions { display: flex; gap: 0.6rem; margin-top: 1.25rem; }
    .actions form { flex: 1; margin: 0; }
    button, a.cancel { box-sizing: border-box; display: block; width: 100%; padding: 0.7rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.95rem; text-align: center; text-decoration: none; cursor: pointer; font-family: inherit; }
    button:hover { background: #2563eb; }
    a.cancel { flex: 1; background: #262b38; font-weight: 500; }
    a.cancel:hover { background: #32394a; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Continue to <code>${escapeHtml(params.appHost)}</code> as ${escapeHtml(params.userEmail)}?</h1>
    <p><strong>${escapeHtml(params.appSlug)}</strong> ${CONSENT_REASON_TEXT[params.reason]} If you continue, the app will see your email address and name.</p>
    <div class="actions">
      <form method="POST" action="/auth/consent">
        <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
        <input type="hidden" name="return_to" value="${escapeHtml(params.returnTo)}" />
        <input type="hidden" name="iap_state" value="${escapeHtml(params.iapState)}" />
        <input type="hidden" name="consent_token" value="${escapeHtml(params.token)}" />
        <button type="submit">Continue</button>
      </form>
      <a class="cancel" href="${escapeHtml(params.cancelUrl)}">Cancel</a>
    </div>
  </main>
</body>
</html>`;
}

/**
 * The magic link's confirmation page. `otherBrowser`: the link was requested from another browser or device (or the
 * request isn't recorded): continuing signs this browser in as `email`, which is only right if the person reading
 * requested it, so the page says so plainly (a forwarded link would sign them in as whoever requested it).
 */
export function renderMagicConfirmPage(params: {
  readonly email: string;
  readonly token: string;
  readonly appSlug?: string;
  readonly otherBrowser?: boolean;
  /** Shown only on the way to an app (`appSlug`): someone signing in to their own dashboard already knows Easier. */
  readonly promo?: boolean;
}): string {
  const line = promo(params.promo && Boolean(params.appSlug), "confirm");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Confirm sign-in · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #090b10; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #111520; border: 1px solid #232b3e; border-radius: 14px; padding: 2rem; width: min(410px, 90vw); box-shadow: 0 20px 50px rgba(0,0,0,0.45); text-align: center; }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
    p { color: #94a3b8; font-size: 0.92rem; line-height: 1.5; }
    button { width: 100%; padding: 0.75rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.96rem; cursor: pointer; margin-top: 0.75rem; }
    button:hover { background: #2563eb; }
    .note { margin-top: 1rem; font-size: 0.78rem; color: #64748b; }
    .warn { text-align: left; background: #422006; border: 1px solid #f59e0b; color: #fde68a; padding: 0.8rem; border-radius: 8px; font-size: 0.88rem; line-height: 1.45; }
    ${line.css}
  </style>
</head>
<body>
  <div class="card">
    <h1>Confirm sign-in</h1>
    ${
      params.otherBrowser
        ? `<div class="warn" role="alert"><strong>This link was requested from another browser or device.</strong> Continue only if you asked for it yourself: you will be signed in as <strong>${escapeHtml(params.email)}</strong>. If someone sent you this link, close this page.</div>`
        : ""
    }
    <p>Continue as <strong>${escapeHtml(params.email)}</strong>${params.appSlug ? ` to open <code>${escapeHtml(params.appSlug)}</code>` : " into Easier"}.</p>
    <form method="POST" action="/auth/magic/verify">
      <input type="hidden" name="token" value="${escapeHtml(params.token)}" />
      <button type="submit">Complete Sign-In</button>
    </form>
    <div class="note">Single-use magic link · Protected against automated email link scanners.</div>
    ${line.html}
  </div>
</body>
</html>`;
}

export function renderCheckInboxPage(params: {
  readonly email: string;
  readonly appSlug: string;
  readonly promo?: boolean;
}): string {
  const line = promo(params.promo, "inbox");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Check your inbox · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #090b10; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #111520; border: 1px solid #232b3e; border-radius: 14px; padding: 2rem; width: min(410px, 90vw); text-align: center; }
    p { color: #94a3b8; font-size: 0.92rem; line-height: 1.5; }
    ${line.css}
  </style>
</head>
<body>
  <div class="card">
    <h1>Check your inbox</h1>
    <p>We sent a single-use Magic Link to <strong>${escapeHtml(params.email)}</strong> to open <code>${escapeHtml(params.appSlug)}</code>.</p>
    ${line.html}
  </div>
</body>
</html>`;
}

/** Sign-out confirmation: GET never signs out (links, prefetches); the form's POST does. */
export function renderLogoutPage(params: { readonly appId: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign out · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #090b10; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #111520; border: 1px solid #232b3e; border-radius: 14px; padding: 2rem; width: min(410px, 90vw); text-align: center; }
    button { width: 100%; padding: 0.75rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.96rem; cursor: pointer; margin-top: 0.75rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sign out of Easier?</h1>
    <form method="POST" action="/auth/logout">
      <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
      <button type="submit">Sign out</button>
    </form>
  </div>
</body>
</html>`;
}
