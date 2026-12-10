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

export function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    try {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      // Ignore malformed cookie values instead of failing the whole request.
    }
  }
  return out;
}

export const SESSION_COOKIE = "easier_cp_sess";

export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=${secure ? "Strict; Secure" : "Lax"}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=${secure ? "Strict; Secure" : "Lax"}`;
}
