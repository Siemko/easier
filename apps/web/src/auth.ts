/** Where dashboards before cookie sessions kept their token. */
export const LEGACY_TOKEN_KEY = "easier_dev_token";

export interface LegacyToken {
  readonly token: string;
  /** "url": already stripped from the address bar; "storage": still in localStorage until it was exchanged. */
  readonly source: "url" | "storage";
}

/**
 * The dashboard's session lives only in the API's HttpOnly cookie. Older control planes handed the token over in the
 * URL (`?token=`) and older dashboards kept it in localStorage. This strips it from the address bar (and history) at
 * once and returns what it found, to be traded for a cookie session (which revokes it). The stored copy stays until
 * that exchange settled (`shouldForgetLegacyToken`), so a network error doesn't sign anyone out.
 */
export function takeLegacyTokens(
  href: string,
  storage: Pick<Storage, "getItem">,
  replaceUrl: (url: string) => void,
): LegacyToken[] {
  const url = new URL(href);
  const found: LegacyToken[] = [];
  if (url.searchParams.has("token")) {
    const token = url.searchParams.get("token") ?? "";
    if (token) found.push({ token, source: "url" });
    url.searchParams.delete("token");
    replaceUrl(`${url.pathname}${url.search}${url.hash}`);
  }
  let stored: string | null = null;
  try {
    stored = storage.getItem(LEGACY_TOKEN_KEY);
  } catch {
    // Storage may be unavailable (privacy modes); nothing to migrate then.
  }
  if (stored) {
    // The same token in both places: exchanged once, as the stored copy (forgotten once settled).
    const same = found.findIndex((f) => f.token === stored);
    if (same >= 0) found[same] = { token: stored, source: "storage" };
    else found.push({ token: stored, source: "storage" });
  }
  return found;
}

/**
 * Whether the stored legacy token can go after its exchange answered `status` (null: no answer): once exchanged (2xx),
 * or when the server says it is no good (401/403). Kept on network errors and 5xx, to retry on the next load.
 */
export function shouldForgetLegacyToken(status: number | null): boolean {
  return status !== null && ((status >= 200 && status < 300) || status === 401 || status === 403);
}

export function forgetLegacyToken(storage: Pick<Storage, "removeItem">): void {
  try {
    storage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // See takeLegacyTokens.
  }
}

/** What to tell someone whose session ended under them (a 401 after having been signed in). */
export function sessionEndedNotice(code: string): string {
  return code === "token_expired"
    ? "Your session expired — sign in again."
    : "You were signed out (this session was revoked) — sign in again.";
}
