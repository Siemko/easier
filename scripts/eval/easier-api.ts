// The eval harness's own view of Easier: the eval account's apps (to check, then delete them) and an HTTP probe that
// fetches an app's URL the way a browser would, signed in as the eval account.

import { knownSecrets, redact } from "./redact.ts";

export const EVAL_EMAIL = "eval@eval.invalid";
const REQUEST_TIMEOUT_MS = 20_000;

export interface AppSummary {
  readonly id: string;
  readonly slug: string;
  readonly url: string;
  readonly owner_user_id?: string;
  readonly created_at?: string;
}

/** What `GET /v1/apps/:id/status` says about a deploy, reduced to what explains a failure. */
export interface AppHealth {
  readonly url: string;
  /** The latest server release's build: queued, building, deploying, succeeded or failed (null: a static app). */
  readonly build: { readonly status: string; readonly error: string } | null;
  /** SQLite apps: the task's state (running, failed, …) and last error. */
  readonly runtime: { readonly state: string; readonly last_error: string } | null;
  readonly activeRelease: boolean;
}

export class EasierApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class EasierApi {
  readonly apiUrl: string;

  constructor(
    apiUrl: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch = fetch,
  ) {
    this.apiUrl = apiUrl.replace(/\/+$/, "");
  }

  /** A response body for an error message: redacted, then cut to 200 characters (a cut token wouldn't match). */
  private quote(text: string): string {
    return redact(text, [this.token, ...knownSecrets()]).slice(0, 200);
  }

  private async request<T>(method: string, path: string): Promise<T> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.apiUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new EasierApiError(`${method} ${path}: ${err instanceof Error ? err.message : String(err)}`, 0);
    }
    const text = await res.text();
    if (!res.ok) throw new EasierApiError(`${method} ${path}: HTTP ${res.status} ${this.quote(text)}`, res.status);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new EasierApiError(`${method} ${path}: non-JSON body ${this.quote(text)}`, res.status);
    }
  }

  async me(): Promise<{ readonly id: string; readonly email: string; readonly tokenKind: string }> {
    const res = await this.request<{ user: { id: string; email: string }; token_kind?: string }>("GET", "/v1/me");
    return { id: res.user.id, email: res.user.email, tokenKind: res.token_kind ?? "" };
  }

  /** The apps this account owns (it also sees public ones, like the smoke app: those are never touched). */
  async ownedApps(userId: string): Promise<AppSummary[]> {
    const res = await this.request<{ apps: AppSummary[] }>("GET", "/v1/apps");
    return res.apps.filter((a) => a.owner_user_id === userId);
  }

  async health(appId: string): Promise<AppHealth> {
    const res = await this.request<{
      app: { url: string; active_release_id?: string | null };
      build?: { status?: string; error?: string } | null;
      runtime?: { state?: string; last_error?: string } | null;
    }>("GET", `/v1/apps/${encodeURIComponent(appId)}/status`);
    return {
      url: res.app.url,
      build: res.build ? { status: String(res.build.status ?? ""), error: String(res.build.error ?? "") } : null,
      runtime: res.runtime ? { state: String(res.runtime.state ?? ""), last_error: String(res.runtime.last_error ?? "") } : null,
      activeRelease: Boolean(res.app.active_release_id),
    };
  }

  async deleteApp(appId: string): Promise<void> {
    await this.request("DELETE", `/v1/apps/${encodeURIComponent(appId)}`);
  }
}

export interface ProbeResult {
  readonly status: number;
  readonly body: string;
  /** Where the redirects ended. */
  readonly finalUrl: string;
  /** The sign-in didn't complete: the redirects ended on the control plane (a login page, an error). */
  readonly signInFailed: boolean;
  /** A network error or timeout ('' if a response came back). */
  readonly error: string;
}

const MAX_REDIRECTS = 10;

/** Without `appId`, any control-plane URL (as before); with it, only the sign-in of that app. */
export function bearerAllowed(url: URL, appId: string | undefined): boolean {
  if (appId === undefined) return true;
  return url.pathname === "/auth/authorize" && url.searchParams.get("app") === appId;
}

/**
 * GETs `url` like a browser: follows redirects by hand with a cookie jar per host, so a private app's IAP sends it to
 * the control plane's `/auth/authorize`, which, given the eval token as a bearer (the same credential the agents use),
 * redirects back to the app's `/__easier/callback` with a code; the IAP then sets its session cookie. The token is
 * sent to the control plane's origin only, never to an app. A bearer skips the sign-in consent page, so with `appId`
 * the token goes only to `/auth/authorize?app=<appId>`: an app being probed can't redirect the probe to another
 * app's sign-in and learn the account's identity there without asking.
 */
export async function probeUrl(
  url: string,
  options: {
    readonly apiUrl: string;
    readonly token: string;
    readonly appId?: string;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  },
): Promise<ProbeResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const apiOrigin = new URL(options.apiUrl).origin;
  const jar = new Map<string, Map<string, string>>();
  const deadline = Date.now() + (options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const headers: Record<string, string> = { "Cache-Control": "no-cache", Accept: "text/html,application/json,*/*" };
    const cookies = jar.get(current.host);
    if (cookies && cookies.size > 0) {
      headers["Cookie"] = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    if (current.origin === apiOrigin && bearerAllowed(current, options.appId)) {
      headers["Authorization"] = `Bearer ${options.token}`;
    }
    let res: Response;
    try {
      res = await doFetch(current, {
        redirect: "manual",
        headers,
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
    } catch (err) {
      return {
        status: 0,
        body: "",
        finalUrl: current.toString(),
        signInFailed: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    storeCookies(jar, current.host, res.headers);
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      current = new URL(location, current);
      continue;
    }
    const body = await res.text().catch(() => "");
    return {
      status: res.status,
      body,
      finalUrl: current.toString(),
      signInFailed: current.origin === apiOrigin,
      error: "",
    };
  }
  return { status: 0, body: "", finalUrl: current.toString(), signInFailed: false, error: "too many redirects" };
}

function storeCookies(jar: Map<string, Map<string, string>>, host: string, headers: Headers): void {
  for (const raw of headers.getSetCookie()) {
    const [pair, ...attrs] = raw.split(";");
    const eq = pair?.indexOf("=") ?? -1;
    if (!pair || eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired = attrs.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a));
    let cookies = jar.get(host);
    if (!cookies) jar.set(host, (cookies = new Map()));
    if (expired || value === "") cookies.delete(name);
    else cookies.set(name, value);
  }
}

/** The URL to check: the app's URL with the prompt's path (relative to it, so an app URL with a path keeps it). */
export function checkUrl(appUrl: string, path: string): string {
  return new URL(path.replace(/^\/+/, ""), appUrl.endsWith("/") ? appUrl : `${appUrl}/`).toString();
}
