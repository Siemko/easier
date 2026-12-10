import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishAppChangeInTx } from "../app-events.ts";
import { buildProjectIfNeeded, cloneRepo } from "../deploy.ts";
import { DomainError } from "../errors.ts";
import { collectDirFiles, decodeDeployFiles } from "../files.ts";
import { readBody, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { LIMITS } from "../limits.ts";
import type { BuildRecord } from "../store/index.ts";
import { extractZip } from "../zip.ts";

function buildPayload(build: BuildRecord) {
  return {
    release_id: build.release_id,
    status: build.status,
    error: build.error || null,
    created_at: build.created_at,
  };
}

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

      const { app: updated, release, build } = await deploys.publish(app, session.user, session.actorType, files);
      // While building, the app still runs its previous release: report what the new release will need.
      const envSchema = build ? { ...updated, env_schema_json: release.env_schema_json } : updated;
      return jsonResponse(
        {
          app: await ctx.appPayload(updated),
          release,
          ...(build ? { build: buildPayload(build) } : {}),
          missing_required_env: store.appConfig.envSchemaSummary(envSchema).missing_required,
        },
        build ? 202 : 200,
      );
    });
  }

  router.post("/v1/apps/:id/deploy-zip", "session", async ({ req, params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const bytes = await readBody(req, LIMITS.zipBytes);
    if (bytes.byteLength === 0) return jsonResponse({ error: "empty_zip" }, 400);

    const files = extractZip(bytes);
    if (Object.keys(files).length === 0) return jsonResponse({ error: "no_deployable_files_in_zip" }, 400);
    const { app: updated, release, build } = await deploys.publish(app, session.user, session.actorType, files);
    return jsonResponse(
      { app: await ctx.appPayload(updated), release, ...(build ? { build: buildPayload(build) } : {}) },
      build ? 202 : 200,
    );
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

      const { app: updated, release, build } = await deploys.publish(app, session.user, "git", files);
      await store.apps.setGitRepo(app.id, repoUrl);
      return jsonResponse(
        { app: await ctx.appPayload(updated), release, ...(build ? { build: buildPayload(build) } : {}) },
        build ? 202 : 200,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  router.post("/v1/apps/:id/rollback", "session", async ({ req, params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const body = await readJson<{ release_id: string }>(req);
    const releaseId = typeof body?.release_id === "string" ? body.release_id : undefined;
    const runtime = ctx.lambdaRuntime;
    const containers = ctx.containerRuntime;
    const lambdaHooks = runtime?.rollbackHooks(app);
    const rolled = await store.releases.rollback(app, session.user, session.actorType, releaseId, {
      beforeActivate: async (target) => {
        if (target.runtime_tier === "container") {
          if (!containers) {
            throw new DomainError("container_runtime_unavailable", 409, "Apps with persistent storage can't run here.");
          }
          return; // Checked when it is queued (deferActivation).
        }
        if (target.runtime_tier === "serverless" && app.runtime_tier === "container") {
          throw new DomainError(
            "cross_runtime_rollback",
            409,
            "That release runs on AWS Lambda and the app runs with persistent storage (ECS); redeploy it instead.",
          );
        }
        await lambdaHooks?.beforeActivate(target);
      },
      // A container release goes live once its task serves it; the app keeps its current release until then.
      deferActivation: async (target) => {
        if (target.runtime_tier !== "container" || !containers) return false;
        await containers.requestRollback(app, target, session.user, session.actorType);
        return true;
      },
      // The IAP sync events commit with the activation (and the Lambda version switch), never after it.
      duringActivate: async (tx, target) => {
        await lambdaHooks?.duringActivate(tx, target);
        // Leaving the container tier (a static release): its task stops.
        await containers?.leaveTierInTx(tx, app.id, session.user);
        await publishAppChangeInTx(store, sse, tx, app.id, { acl: true });
      },
    });
    // Without a Lambda version for that release, the reconcile loop republishes it from its image.
    runtime?.kick();
    containers?.kick();
    const payload = { app: ctx.appView(rolled.app), release: rolled.release };
    return rolled.deferred ? jsonResponse({ ...payload, rollback: { status: "pending" } }, 202) : jsonResponse(payload);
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
        // A container app may be starting (a deploy now; a wake with item 4b.2): cold starts take 1–3 minutes.
        signal: AbortSignal.timeout(120_000),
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
