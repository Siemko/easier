/** Where dashboards before cookie sessions kept their token. */
export const LEGACY_TOKEN_KEY = "easier_dev_token";

/**
 * The dashboard's session lives only in the API's HttpOnly cookie. Older control planes handed the token over in the
 * URL (`?token=`) and older dashboards kept it in localStorage: this strips it from the address bar (and history) and
 * from storage, returning what it found so it can be traded for a cookie session (which revokes it).
 */
export function takeLegacyTokens(
  href: string,
  storage: Pick<Storage, "getItem" | "removeItem">,
  replaceUrl: (url: string) => void,
): string[] {
  const url = new URL(href);
  const found: string[] = [];
  if (url.searchParams.has("token")) {
    found.push(url.searchParams.get("token") ?? "");
    url.searchParams.delete("token");
    replaceUrl(`${url.pathname}${url.search}${url.hash}`);
  }
  try {
    found.push(storage.getItem(LEGACY_TOKEN_KEY) ?? "");
    storage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // Storage may be unavailable (privacy modes); nothing to migrate then.
  }
  return [...new Set(found.filter(Boolean))];
}
