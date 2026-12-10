import { optionalString, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import type { ContainerServiceRecord, ReleaseRecord } from "../store/index.ts";

/** A container app's runtime as the status API reports it; logs (which can quote data) only for editors. */
function containerRuntimeStatus(
  row: ContainerServiceRecord,
  releases: readonly ReleaseRecord[],
  canEdit: boolean,
): Record<string, unknown> {
  const serving = releases.find((r) => r.id === row.serving_release_id);
  let diagnostics: unknown = null;
  try {
    diagnostics = row.diagnostics_json ? JSON.parse(row.diagnostics_json) : null;
  } catch {
    diagnostics = null;
  }
  return {
    kind: "container",
    state: row.state,
    phase: row.phase,
    pending_op: row.next_op_kind || (row.phase === "stopping" || row.phase === "starting" ? row.op_kind : null),
    last_error: row.last_error || null,
    diagnostics: canEdit ? diagnostics : null,
    log_tail: canEdit ? row.log_tail || null : null,
    serving_release: serving ? { id: serving.id, seq_num: Number(serving.seq_num) } : null,
    maintenance_hold: row.maintenance_hold === 1,
  };
}

export function registerAppRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, sse } = ctx;

  router.get("/v1/apps", "session", async ({ session }) => {
    const apps = (await store.apps.listForUser(session.user)).map(({ container_token: _, ...a }) => ({
      ...a,
      url: ctx.appUrl(a.hostname),
    }));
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
    const fn = app.lambda_arn ? await store.lambdaFunctions.get(app.id) : null;
    const container = await store.containerServices.get(app.id);
    const build = await store.builds.latestForApp(app.id);
    // Build logs can quote source lines, so only editors see them.
    const canEdit = await store.apps.canEdit(app, session.user);
    const releases = await store.releases.list(app.id);
    // The serving token is the IAP's business.
    const { container_token: _, ...appFields } = app;
    return jsonResponse({
      app: { ...appFields, url: ctx.appUrl(app.hostname) },
      grants: await store.apps.grants(app.id),
      releases,
      // Build of the latest release (null when it needed none); the deploy is live once it has succeeded.
      build: build && !canEdit ? { ...build, log_tail: null } : build,
      // Whether the app's Lambda function still has to pick up a config/secrets change or a rollback.
      runtime_sync:
        fn && app.runtime_tier === "serverless"
          ? {
              pending: fn.deployed_release_id !== app.active_release_id || fn.synced_env_gen < fn.env_gen,
              error: fn.last_error || null,
            }
          : null,
      // SQLite apps on ECS: what the app's task is doing (null for apps that never ran in a container).
      runtime: container ? containerRuntimeStatus(container, releases, canEdit) : null,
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
    await ctx.containerRuntime?.stopApp(app.id, session.user);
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
      const containers = ctx.containerRuntime;
      // A container app needs its capacity slot back before it may run again (409 otherwise).
      const restart = action === "resume" && app.state === "quarantined" && (await containers?.prepareResume(app));
      const updated = await store.apps.setState(app.id, nextState, session.user.email, session.actorType);
      if (action === "quarantine") await containers?.stopApp(app.id, session.user);
      if (restart) await containers!.resume(updated, session.user);
      sse.broadcast({ type: "app.state", app_id: updated.id, state: updated.state }, updated.env_id);
      return jsonResponse({ app: { ...updated, url: ctx.appUrl(updated.hostname) } });
    });
  }
}
