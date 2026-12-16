import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DomainError } from "../errors.ts";
import { readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

/** Per-app configuration, secrets, logs and the read-only SQLite inspector. */
export function registerAppDataRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, sse, config } = ctx;
  const appDbPath = (appId: string) => join(store.storageDir, "apps", appId, "data", "app.db");

  router.get("/v1/apps/:id/env-schema", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    return jsonResponse({ app_id: app.id, slug: app.slug, ...store.appConfig.envSchemaSummary(app) });
  });

  router.put("/v1/apps/:id/config", "session", async ({ req, params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const body = await readJson<{ vars: Record<string, string> }>(req);
    const vars = body?.vars;
    if (!vars || typeof vars !== "object" || Object.values(vars).some((v) => typeof v !== "string")) {
      return jsonResponse({ error: "vars map of strings required" }, 400);
    }
    try {
      const result = await store.appConfig.setNonSensitive(app, session.user, session.actorType, vars);
      sse.broadcast({ type: "app.secrets", app_id: app.id }, app.env_id);
      ctx.lambdaRuntime?.kick();
      ctx.containerRuntime?.kick();
      return jsonResponse({
        ok: true,
        updated_keys: result.updatedKeys,
        note: "No deploy needed: a running server app picks the values up within moments (on Lambda, once get_app_status shows runtime_sync.pending false).",
      });
    } catch (err) {
      if (err instanceof DomainError && err.code === "sensitive_keys_require_human_channel") {
        return jsonResponse(
          {
            error: err.code,
            message: err.message,
            ...err.details,
            secrets_url: `${config.webOrigin}/?app=${encodeURIComponent(app.id)}`,
          },
          err.status,
        );
      }
      throw err;
    }
  });

  // Human-only data plane secrets endpoint (never accepts actor_type=agent)
  router.post("/v1/apps/:id/secrets", "session", async ({ req, params, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_write_secrets" }, 403);
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const body = await readJson<{ secrets: Record<string, string> }>(req);
    const secrets = body?.secrets;
    if (
      !secrets ||
      typeof secrets !== "object" ||
      Object.keys(secrets).length === 0 ||
      Object.values(secrets).some((v) => typeof v !== "string")
    ) {
      return jsonResponse({ error: "secrets map of strings required" }, 400);
    }
    const updatedKeys = await store.appConfig.setSecrets(app, session.user, secrets);
    sse.broadcast({ type: "app.secrets", app_id: app.id }, app.env_id);
    // Functions and container tasks read config and secrets from their environment; the reconcile loops update (and
    // retry) it.
    ctx.lambdaRuntime?.kick();
    ctx.containerRuntime?.kick();
    return jsonResponse({ ok: true, updated_keys: updatedKeys });
  });

  router.get("/v1/apps/:id/logs", "session", async ({ url, params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const limit = Number(url.searchParams.get("limit") ?? 50) || 50;
    const logs = await store.audit.listAppLogs(app.id, limit);
    return jsonResponse({ app_id: app.id, slug: app.slug, logs });
  });

  router.get("/v1/apps/:id/db", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const dbPath = appDbPath(app.id);
    if (!existsSync(dbPath)) return jsonResponse({ initialized: false, tables: [] });
    const ro = new Database(dbPath, { readonly: true });
    try {
      const tableRows = ro
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>;
      const tables = tableRows.map(({ name }) => {
        const safe = `"${name.replaceAll('"', '""')}"`;
        const countRow = ro.query(`SELECT COUNT(*) AS cnt FROM ${safe}`).get() as { cnt: number };
        const rows = ro.query(`SELECT * FROM ${safe} ORDER BY rowid DESC LIMIT 25`).all();
        return { name, row_count: countRow?.cnt ?? 0, rows };
      });
      return jsonResponse({ initialized: true, tables });
    } finally {
      ro.close();
    }
  });

  router.get("/v1/apps/:id/db/download", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const dbFile = Bun.file(appDbPath(app.id));
    if (!(await dbFile.exists())) return jsonResponse({ error: "db_not_initialized" }, 404);
    return new Response(dbFile, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${app.slug}.sqlite"`,
      },
    });
  });
}
