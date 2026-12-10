import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectIfNeeded, cloneRepo } from "../deploy.ts";
import { assertZipWithinLimits, collectDirFiles, decodeDeployFiles } from "../files.ts";
import { readBody, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { LIMITS } from "../limits.ts";
import { runCommand } from "../process.ts";

export function registerDeployRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, sse, deploys } = ctx;

  // Deploy from a files map (auto-detects static vs. dynamic; Varlock scan, manifest + .env.schema extraction)
  for (const pattern of ["/v1/apps/:id/deploy", "/v1/apps/:id/deploy-static"]) {
    router.post(pattern, "session", async ({ req, params, session }) => {
      const app = await ctx.loadApp(params["id"]!, session, "edit");
      if (app instanceof Response) return app;
      const body = await readJson<{ files: unknown }>(req, LIMITS.deployBodyBytes);
      const files = decodeDeployFiles(body?.files);
      if ("error" in files) return jsonResponse({ error: files.error }, 400);

      const { app: updated, release } = await deploys.publish(app, session.user, session.actorType, files);
      return jsonResponse({
        app: await ctx.appPayload(updated),
        release,
        missing_required_env: store.appConfig.envSchemaSummary(updated).missing_required,
      });
    });
  }

  router.post("/v1/apps/:id/deploy-zip", "session", async ({ req, params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const bytes = await readBody(req, LIMITS.zipBytes);
    if (bytes.byteLength === 0) return jsonResponse({ error: "empty_zip" }, 400);

    const tmpDir = mkdtempSync(join(tmpdir(), "easier-zip-"));
    try {
      const zipPath = join(tmpDir, "upload.zip");
      const outDir = join(tmpDir, "extracted");
      writeFileSync(zipPath, bytes);
      await assertZipWithinLimits(zipPath);
      const unzip = await runCommand(["unzip", "-q", "-o", zipPath, "-d", outDir], { timeoutMs: 30_000 });
      if (unzip.exitCode !== 0) return jsonResponse({ error: "invalid_zip_archive" }, 400);
      const files = collectDirFiles(outDir);
      if (Object.keys(files).length === 0) return jsonResponse({ error: "no_deployable_files_in_zip" }, 400);

      const { app: updated, release } = await deploys.publish(app, session.user, session.actorType, files);
      return jsonResponse({ app: await ctx.appPayload(updated), release });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  router.post("/v1/apps/:id/deploy-github", "session", async ({ req, params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const body = await readJson<{ repo_url: string; branch: string }>(req);
    const repoUrl = typeof body?.repo_url === "string" ? body.repo_url.trim() : "";
    if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\.git)?\/?$/.test(repoUrl)) {
      return jsonResponse(
        { error: "invalid_github_url", message: "Provide a valid https://github.com/owner/repo URL" },
        400,
      );
    }
    const branch = typeof body?.branch === "string" && body.branch.trim() ? body.branch.trim() : undefined;

    const tmpDir = mkdtempSync(join(tmpdir(), "easier-git-"));
    try {
      const repoDir = join(tmpDir, "repo");
      await cloneRepo(repoUrl, repoDir, branch);
      const files = collectDirFiles(await buildProjectIfNeeded(repoDir));
      if (Object.keys(files).length === 0) return jsonResponse({ error: "no_deployable_files_in_repo" }, 400);

      const { app: updated, release } = await deploys.publish(app, session.user, "git", files);
      await store.apps.setGitRepo(app.id, repoUrl);
      return jsonResponse({ app: await ctx.appPayload(updated), release });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  router.post("/v1/apps/:id/rollback", "session", async ({ req, params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const body = await readJson<{ release_id: string }>(req);
    const releaseId = typeof body?.release_id === "string" ? body.release_id : undefined;
    const { app: updated, release } = await store.releases.rollback(app, session.user, session.actorType, releaseId);
    sse.broadcast({ type: "route.upsert", route: store.dataplane.routeRecord(updated) }, updated.env_id);
    return jsonResponse({ app: { ...updated, url: ctx.appUrl(updated.hostname) }, release });
  });

  // Manual "Run Now" cron trigger (routes through the IAP with a signed X-Easier-Cron-Signature)
  router.post("/v1/apps/:id/crons/:cron/run", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const cron = (store.apps.manifest(app).crons ?? []).find((c) => c.name === params["cron"]);
    if (!cron) return jsonResponse({ error: "cron_not_found" }, 404);
    if (!/^\/[^/\\@]*$/.test(cron.path) || cron.path.includes("..")) {
      return jsonResponse({ error: "invalid_cron_path" }, 400);
    }
    const baseOrigin = ctx.appUrl(app.hostname);
    const targetUrl = new URL(cron.path, baseOrigin);
    if (targetUrl.origin !== new URL(baseOrigin).origin) return jsonResponse({ error: "invalid_cron_origin" }, 400);

    const cronSecret = process.env["EASIER_CRON_SECRET"] ?? (ctx.isProduction ? "" : "dev-local-cron-secret");
    if (!cronSecret) return jsonResponse({ error: "cron_secret_not_configured" }, 503);
    const ts = Math.floor(Date.now() / 1000).toString();
    const sig = createHmac("sha256", cronSecret).update(`${ts}:${app.id}:${cron.path}`).digest("hex");
    const started = Date.now();
    try {
      const res = await fetch(targetUrl.toString(), {
        method: "POST",
        headers: { "X-Easier-Cron-Signature": `t=${ts},v1=${sig}` },
        signal: AbortSignal.timeout(30_000),
      });
      const body = await res.text();
      const durationMs = Date.now() - started;
      await store.audit.record(
        app.id,
        session.user.email,
        session.actorType,
        "cron.ran",
        `Cron '${cron.name}' executed -> HTTP ${res.status} (${durationMs}ms)`,
        { cron: cron.name, status: res.status, duration_ms: durationMs },
      );
      return jsonResponse({ ok: res.ok, status: res.status, duration_ms: durationMs, body: body.slice(0, 1000) });
    } catch (err) {
      return jsonResponse(
        { error: "cron_invoke_failed", message: err instanceof Error ? err.message : String(err) },
        502,
      );
    }
  });
}
