import type { AppContext, AppRouter } from "../http/context.ts";
import { SHARE_PROMO_PATH, sharePromoPlacement, sharePromoTarget } from "../share-promo.ts";

/**
 * `GET /go/easier?from=<placement>`: the "Shared with Easier" line's link (share-promo.ts). Logs the click by placement
 * (nothing about the visitor or the app) and redirects to the web app's landing page.
 */
export function registerSharePromoRoutes(router: AppRouter, ctx: AppContext): void {
  router.get(SHARE_PROMO_PATH, "public", ({ url }) => {
    const placement = sharePromoPlacement(url.searchParams.get("from"));
    console.log(JSON.stringify({ event: "share_promo_click", from: placement }));
    return new Response(null, {
      status: 302,
      headers: {
        Location: sharePromoTarget(ctx.config.webOrigin, placement),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  });
}
