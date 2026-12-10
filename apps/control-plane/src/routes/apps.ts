import { optionalString, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

export function registerAppRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, sse } = ctx;

  router.get("/v1/apps", "session", async ({ session }) => {
    const apps = (await store.apps.listForUser(session.user)).map((a) => ({ ...a, url: ctx.appUrl(a.hostname) }));
    return jsonResponse({ apps });
  });

  router.post("/v1/apps", "session", async ({ req, session }) => {
    const body = await readJson<{ name: string; slug: string }>(req);
    const slugInput = optionalString(body?.slug) ?? optionalString(body?.name);
    if (!slugInput) return jsonResponse({ error: "name or slug required" }, 400);
    const { app, created } = await store.apps.createOrGet(session.user, slugInput);
    if (!created && !(await store.apps.canEdit(app, session.user))) {
      return jsonResponse({ error: "app_slug_taken_or_forbidden" }, 403);
    }
    await ctx.broadcastApp(app);
    return jsonResponse({ app: await ctx.appPayload(app), created }, created ? 201 : 200);
  });

  router.get("/v1/apps/:id/status", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "view");
    if (app instanceof Response) return app;
    const manifest = store.apps.manifest(app);
    return jsonResponse({
      app: { ...app, url: ctx.appUrl(app.hostname) },
      grants: await store.apps.grants(app.id),
      releases: await store.releases.list(app.id),
      env_schema: store.appConfig.envSchemaSummary(app),
      webhooks: manifest.webhooks ?? [],
      crons: manifest.crons ?? [],
    });
  });

  // Owner kill switch: rename, quarantine, resume & delete
  router.patch("/v1/apps/:id", "session", async ({ req, params, session }) => {
    // Renames free the old hostname for anyone to claim, so like deletes they need a human.
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_rename_apps" }, 403);
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const body = await readJson<{ slug: string }>(req);
    if (typeof body?.slug !== "string" || !body.slug.trim()) return jsonResponse({ error: "slug required" }, 400);
    const renamed = await store.apps.rename(app.id, body.slug, session.user);
    sse.broadcast({ type: "route.upsert", route: store.dataplane.routeRecord(renamed) }, renamed.env_id);
    return jsonResponse({ app: { ...renamed, url: ctx.appUrl(renamed.hostname) } });
  });

  router.delete("/v1/apps/:id", "session", async ({ params, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_delete_apps" }, 403);
    const app = await ctx.loadApp(params["id"]!, session, "view");
    if (app instanceof Response) return app;
    if (app.owner_user_id !== session.user.id) return jsonResponse({ error: "only_owner_can_delete" }, 403);
    await store.apps.delete(app.id, session.user);
    sse.broadcast({ type: "route.delete", app_id: app.id }, app.env_id);
    return jsonResponse({ ok: true, deleted_app_id: app.id });
  });

  for (const action of ["quarantine", "resume"] as const) {
    router.post(`/v1/apps/:id/${action}`, "session", async ({ params, session }) => {
      if (action === "resume" && session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_resume_quarantined_apps" }, 403);
      }
      const app = await ctx.loadApp(params["id"]!, session, "edit");
      if (app instanceof Response) return app;
      const nextState = action === "quarantine" ? "quarantined" : "active";
      const updated = await store.apps.setState(app.id, nextState, session.user.email, session.actorType);
      sse.broadcast({ type: "app.state", app_id: updated.id, state: updated.state }, updated.env_id);
      return jsonResponse({ app: { ...updated, url: ctx.appUrl(updated.hostname) } });
    });
  }
}
