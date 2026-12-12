import { SESSION_TTL_MS } from "../store/tokens.ts";

export function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

/**
 * CSP for the control plane's HTML pages. Browsers apply `form-action` to every redirect that follows a form
 * submission, not only to the form's own action, so a page whose form POSTs to us and is answered with a redirect
 * elsewhere (the web app, an app's IAP callback) must list that destination; otherwise the browser blocks the
 * redirect after the server already acted on the POST (e.g. consumed a single-use magic link).
 */
export function htmlCsp(formRedirectTargets: readonly string[] = []): string {
  const origins = formRedirectTargets.map((target) => new URL(target).origin);
  return `default-src 'none'; style-src 'unsafe-inline'; form-action ${["'self'", ...new Set(origins)].join(" ")}`;
}

export function htmlResponse(html: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": htmlCsp(),
      // Auth pages may carry a one-time sign-in token (the magic link's URL, the confirmation form): never cache
      // them, and never send their URL as a Referer to another origin. (Not `no-referrer`: it would also blank the
      // Origin of their own form posts, which the server checks.)
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      ...extraHeaders,
    },
  });
}

/** Adds credentialed CORS headers when `origin` is on the allowlist; otherwise returns `res` unchanged. */
export function withCors(res: Response, origin: string | null, allowedOrigins: ReadonlySet<string>): Response {
  if (!origin || !allowedOrigins.has(origin)) return res;
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  headers.set("Vary", "Origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Only the whitespace browsers strip around cookie names and values (RFC 6265: space and tab). `String.trim()` also
 * strips Unicode spaces, which would make a name the browser treats as different (and unprefixed) equal to ours.
 */
const trimCookieWs = (s: string) => s.replace(/^[ \t]+|[ \t]+$/g, "");

/** The raw (undecoded) value of every cookie named exactly `name` in the request. */
function rawCookieValues(req: Request, name: string): string[] {
  const out: string[] = [];
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && trimCookieWs(part.slice(0, idx)) === name) out.push(trimCookieWs(part.slice(idx + 1)));
  }
  return out;
}

/** Every value the request carries for cookie `name` (a browser sends one per matching domain and path). */
export function cookieValues(req: Request, name: string): string[] {
  const out: string[] = [];
  for (const raw of rawCookieValues(req, name)) {
    try {
      out.push(decodeURIComponent(raw));
    } catch {
      // Ignore malformed cookie values instead of failing the whole request.
    }
  }
  return out;
}

/**
 * The session cookie's name over plain http (development: the `__Host-` prefix requires `Secure`). In production it
 * is a legacy name: never read (any `*.easier.sh` page can set it for `easier.sh`, as apps could while they were served
 * on `*.apps.easier.sh`), and cleared from the API's own host when a request carries it.
 */
export const DEV_SESSION_COOKIE = "easier_cp_sess";
/** The session cookie in production: browsers only accept it with `Secure`, `Path=/` and no `Domain`, from the API host. */
export const SECURE_SESSION_COOKIE = "__Host-easier_cp_sess";

export const sessionCookieName = (secure: boolean) => (secure ? SECURE_SESSION_COOKIE : DEV_SESSION_COOKIE);

/**
 * The session token from the request's cookie. Several different values under the name (a cookie tossed from another
 * subdomain next to ours, or a nameless `=__Host-…` cookie on browsers that still allow those) count as none.
 */
export function readSessionCookie(req: Request, secure: boolean): string | undefined {
  const values = new Set(cookieValues(req, sessionCookieName(secure)));
  return values.size === 1 ? [...values][0] || undefined : undefined;
}

/**
 * The dashboard's session: HttpOnly on the API origin, so scripts (and URLs) never see it. Lives as long as the
 * session's sliding TTL; requests that renew the session re-set it (see `Session.refreshCookie`).
 *
 * `SameSite=Lax`, not Strict: apps (on their own site, easierapps.online) send signed-in users to the API's
 * `/auth/authorize` with a top-level navigation, which must carry the session so they aren't asked to sign in at every
 * app. Lax sends it on cross-site top-level GETs only; that GET just redirects a code to the app's stored hostname, and
 * cookie-authenticated mutations still need an allowed `Origin` (server.ts, `isTrustedFormOrigin`).
 */
export function sessionCookie(token: string, secure: boolean): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${sessionCookieName(secure)}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `${sessionCookieName(secure)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/**
 * In production, a `Set-Cookie` deleting the legacy `easier_cp_sess` from the API host when the request carried one
 * (a copy tossed for `easier.sh` by an app is out of reach, but is never read either).
 */
export function clearLegacySessionCookie(req: Request, secure: boolean): string | null {
  if (!secure || rawCookieValues(req, DEV_SESSION_COOKIE).length === 0) return null;
  return `${DEV_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure`;
}
