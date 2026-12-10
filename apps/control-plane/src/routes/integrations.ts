import { optionalString, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

export function registerIntegrationRoutes(router: AppRouter, { store }: AppContext): void {
  router.get("/v1/integration-requests", "session", async () =>
    jsonResponse({ requests: await store.integrations.list() }),
  );

  router.post("/v1/integration-requests", "session", async ({ req, session }) => {
    const body = await readJson<{ name: string; category: string; notes: string }>(req);
    if (typeof body?.name !== "string" || !body.name.trim()) return jsonResponse({ error: "name required" }, 400);
    const created = await store.integrations.create(
      session.user.email,
      body.name,
      optionalString(body.category) ?? "connector",
      optionalString(body.notes) ?? "",
    );
    return jsonResponse({ request: created }, 201);
  });
}
