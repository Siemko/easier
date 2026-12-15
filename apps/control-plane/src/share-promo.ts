/**
 * The "Shared with Easier" line: a visitor who has to sign in to a shared app (sign-in, check your inbox, confirm,
 * request access) or wake a sleeping one (the IAP's Starting page) passes through a page of ours, and that page says,
 * quietly, where it came from. (A running public app is served directly: its visitors see no page of ours.) It is only
 * ever on our own pages: app responses are never modified (services/iap/internal/proxy/report.go).
 *
 * Every link goes through `GET /go/easier?from=<placement>` on the control plane, which logs the click and redirects
 * to the web app. The control plane and the IAP each read `EASIER_SHARE_PROMO` (`off` on both turns the line off
 * everywhere); neither stack template sets it, so it is on unless added to a task definition.
 */

/** Where the line appears: the link's `from` (anything else counts as `unknown`). */
export const SHARE_PROMO_PLACEMENTS = ["signin", "inbox", "confirm", "request-access", "starting"] as const;
export type SharePromoPlacement = (typeof SHARE_PROMO_PLACEMENTS)[number];

export const SHARE_PROMO_PATH = "/go/easier";

/** `EASIER_SHARE_PROMO`: on unless set to `off`, `false` or `0`. */
export function parseSharePromo(value: string | undefined): boolean {
  return !["off", "false", "0"].includes((value ?? "").trim().toLowerCase());
}

/** Styles for the line, for pages whose CSP allows only inline styles. Muted, so the page's own action leads. */
export const SHARE_PROMO_CSS = `.promo { margin: 1.5rem 0 0; padding-top: 1rem; border-top: 1px solid #232b3e; text-align: center; font-size: 0.8rem; }
    .promo a { color: #8b93a3; text-decoration: none; }
    .promo a:hover, .promo a:focus-visible { color: #d1d5db; }
    .promo strong { color: #9ca3af; font-weight: 600; }`;

/**
 * The line, linking to `${base}/go/easier?from=…` (`base`: "" on the control plane's own pages).
 * `noreferrer`: the magic link's confirmation page carries its token in the URL, which must not travel as a Referer.
 */
export function sharePromoHtml(from: SharePromoPlacement, base = ""): string {
  return `<p class="promo"><a href="${base}${SHARE_PROMO_PATH}?from=${from}" target="_blank" rel="noopener noreferrer">Shared with <strong>Easier</strong> · Deploy and share your own app →</a></p>`;
}

/** Narrows a link's `from` to a known placement, else `unknown`. */
export function sharePromoPlacement(from: string | null): SharePromoPlacement | "unknown" {
  return (SHARE_PROMO_PLACEMENTS as readonly string[]).includes(from ?? "") ? (from as SharePromoPlacement) : "unknown";
}

/** Where a click goes: the web app's landing page, tagged with the placement it came from. */
export function sharePromoTarget(webOrigin: string, placement: SharePromoPlacement | "unknown"): string {
  const url = new URL("/", webOrigin);
  url.searchParams.set("utm_source", "easier-app");
  url.searchParams.set("utm_medium", "share");
  url.searchParams.set("utm_content", placement);
  return url.toString();
}
