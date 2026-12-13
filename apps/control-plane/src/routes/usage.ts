import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

/** The signed-in account's plan and each limit's used/max (dashboard Settings, `easier usage`, MCP `get_usage`). */
export function registerUsageRoutes(router: AppRouter, ctx: AppContext): void {
  router.get("/v1/me/usage", "session", async ({ session }) =>
    jsonResponse(await ctx.store.quotas.usage(session.user.id)),
  );
}
