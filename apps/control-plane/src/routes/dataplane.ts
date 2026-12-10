import { readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

/** IAP-facing endpoints, authenticated with EASIER_DATAPLANE_TOKEN. */
export function registerDataPlaneRoutes(router: AppRouter, { store, sse }: AppContext): void {
  router.get("/v1/dataplane/environments/:envId/stream", "dataplane", ({ url, params }) => {
    const envId = params["envId"]!;
    const snapshotOnly = url.searchParams.get("oneshot") === "1";
    return sse.subscribe(envId, () => store.dataplane.snapshot(envId), !snapshotOnly);
  });

  // Backchannel exchange of the one-time code an IAP received on its /__easier/callback.
  router.post("/v1/auth/exchange", "dataplane", async ({ req }) => {
    const body = await readJson<{ code: string; app_id: string }>(req);
    if (typeof body?.code !== "string" || typeof body.app_id !== "string" || !body.code || !body.app_id) {
      return jsonResponse({ error: "invalid_request" }, 400);
    }
    const user = await store.sessions.consumeAuthCode(body.code, body.app_id);
    if (!user) return jsonResponse({ error: "invalid_or_expired_code" }, 401);
    const app = await store.apps.getById(body.app_id);
    if (!app) return jsonResponse({ error: "app_not_found" }, 404);
    const role = await store.apps.roleOf(app, user);
    if (!role) return jsonResponse({ error: "access_denied" }, 403);
    return jsonResponse({
      user_id: user.id,
      email: user.email,
      display_name: user.display_name,
      org_domain: user.org_domain,
      role,
      session_ver: user.session_ver,
    });
  });
}
