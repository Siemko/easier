import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishAppChangeInTx } from "../app-events.ts";
import { cronPathError } from "../cron-rules.ts";
import { runCron } from "../cron-runner.ts";
import { buildProjectIfNeeded, cloneRepo, gitBuildMode } from "../deploy.ts";
import { DomainError } from "../errors.ts";
import { contentFlaggedError, isPublicLikeVisibility } from "../guardrails.ts";
import { isClearedFor } from "../store/abuse.ts";
import { collectDirFiles, decodeDeployFiles, fileText, type DeployFiles } from "../files.ts";
import { readBody, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { LIMITS } from "../limits.ts";
import { unknownManifestKeys } from "../manifest-problems.ts";
import { makeId, staticReleaseWarning, type BuildRecord, type ReleaseRecord } from "../store/index.ts";
import { extractZip } from "../zip.ts";

/** A build as deploy responses report it (also the template deploy's). */
export function buildPayload(build: BuildRecord) {
  return {
    release_id: build.release_id,
    status: build.status,
    error: build.error || null,
    created_at: build.created_at,
  };
}

/**
 * `{ warning }` when a release published as plain static files looks like it was meant to run (a package.json with a
 * `start` script, or Python files, and no server dependency or framework import): agents read it and fix the deploy.
 */
function staticWarning(release: Pick<ReleaseRecord, "runtime_tier">, files: DeployFiles, build: BuildRecord | undefined) {
  if (build || release.runtime_tier !== "static") return {};
  const warning = staticReleaseWarning(files);
  return warning ? { warning } : {};
}

/**
 * `{ manifest_warnings }` naming the easier.toml keys Easier doesn't read (ignored, so a `[[cron]]` would otherwise
 * leave a job unscheduled without a word); nothing when there are none. The file is valid here: publish checked it.
 */
function manifestWarnings(files: DeployFiles) {
  const raw = files["easier.toml"];
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(fileText(raw) ?? "");
  } catch {
    return {};
  }
  const warnings = unknownManifestKeys(parsed);
  return warnings.length > 0 ? { manifest_warnings: warnings } : {};
}

export function registerDeployRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, sse, deploys } = ctx;

  // Deploy from a files map (auto-detects static vs. dynamic; Varlock scan, manifest + .env.schema extraction). An upload
  // is published as it is, as always: `/deploy` builds a static site's `build` script only when asked (`build: true` in
  // the request, or `build = true` in its easier.toml); `/deploy-static` never builds (and refuses `build: true`).
  for (const pattern of ["/v1/apps/:id/deploy", "/v1/apps/:id/deploy-static"]) {
    const never = pattern.endsWith("-static");
    router.post(pattern, "session", async ({ req, params, session }) => {
      const app = await ctx.loadApp(params["id"]!, session, "edit");
      if (app instanceof Response) return app;
      const body = await readJson<{ files: unknown; build?: unknown }>(req, LIMITS.deployBodyBytes);
      const files = decodeDeployFiles(body?.files);
      if ("error" in files) return jsonResponse({ error: files.error }, 400);
      if (body?.build !== undefined && typeof body.build !== "boolean") {
        return jsonResponse({ error: "invalid_build", message: "`build` must be true or false" }, 400);
      }
      if (never && body?.build === true) {
        return jsonResponse(
          { error: "build_not_supported", message: "`/deploy-static` never builds; send the request to `/deploy` to build." },
          400,
        );
      }
      const wanted = never ? false : body?.build;

      const {
        app: updated,
        release,
        build,
      } = await deploys.publish(app, session.user, session.actorType, files, wanted === undefined ? {} : { build: wanted });
      // The release's crons are scheduled once it's live (a pass now, and every minute).
      ctx.config.cronScheduler?.kick();
      // While building, the app still runs its previous release: report what the new release will need.
      const envSchema = build ? { ...updated, env_schema_json: release.env_schema_json } : updated;
      return jsonResponse(
        {
          app: await ctx.appPayload(updated, session.user),
          release,
          ...(build ? { build: buildPayload(build) } : {}),
          ...staticWarning(release, files, build),
          ...manifestWarnings(files),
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
    ctx.config.cronScheduler?.kick();
    return jsonResponse(
      {
        app: await ctx.appPayload(updated, session.user),
        release,
        ...(build ? { build: buildPayload(build) } : {}),
        ...staticWarning(release, files, build),
        ...manifestWarnings(files),
      },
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
      // A repository with a build script is built (in CodeBuild in production: `publish` does) unless its easier.toml
      // says `build = false`; a server app is never built by its script.
      const source = collectDirFiles(repoDir);
      const files = gitBuildMode(deploys, app, source) === "local" ? collectDirFiles(await buildProjectIfNeeded(repoDir)) : source;
      if (Object.keys(files).length === 0) return jsonResponse({ error: "no_deployable_files_in_repo" }, 400);

      const { app: updated, release, build } = await deploys.publish(app, session.user, "git", files, { source: "git" });
      ctx.config.cronScheduler?.kick();
      await store.apps.setGitRepo(app.id, repoUrl);
      return jsonResponse(
        {
          app: await ctx.appPayload(updated, session.user),
          release,
          ...(build ? { build: buildPayload(build) } : {}),
          ...staticWarning(release, files, build),
          ...manifestWarnings(files),
        },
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
    // The target's scan findings when it was flagged: checked again when it goes live (below).
    let flagged: { readonly summary: string; readonly fingerprint: string } | null = null;
    const rolled = await store.releases.rollback(app, session.user, session.actorType, releaseId, {
      beforeActivate: async (target) => {
        if (target.runtime_tier === "container" && !containers) {
          throw new DomainError("container_runtime_unavailable", 409, "Container apps (a database, Streamlit or Gradio) can't run here.");
        }
        if (target.runtime_tier === "serverless" && app.runtime_tier === "container") {
          throw new DomainError(
            "cross_runtime_rollback",
            409,
            "That release runs on AWS Lambda and the app runs on Amazon ECS (persistent storage, or Streamlit or Gradio); redeploy it instead.",
          );
        }
        // A release the deploy-time scan flagged is checked again, like a deploy of it (refused on a public-like app).
        const finding = await store.abuse.releaseFlag(target.id);
        if (finding) {
          // A container release goes live minutes later, from its task (no check then): a flagged, uncleared one is
          // not rolled back to — refused before anything changes.
          if (target.runtime_tier === "container") {
            const now = await store.apps.getById(app.id);
            if (!now || !isClearedFor(now, finding.fingerprint)) {
              throw new DomainError(
                "content_flagged",
                422,
                `This release was flagged by our automated safety scan (${finding.summary}) and can't be rolled back to. Deploy a clean release, or contact the Easier team if this is a false positive.`,
                { summary: finding.summary },
              );
            }
          }
          const flag = await store.abuse.flagReleaseBeforePublish(app.id, finding, session.user.email);
          if (flag.refused) {
            const reportId = await ctx.reportContentFlag(flag.app, finding.summary);
            throw contentFlaggedError({ summary: finding.summary, context: "deploy", reportId });
          }
          // Checked again when it goes live, cleared or not: a clearance may change meanwhile.
          flagged = finding;
        }
        if (target.runtime_tier === "container") return; // Checked when it is queued (deferActivation).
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
        // The app may have changed since the check above (a clean release went live, lifting the flag, and it was
        // widened): a flagged release never goes live on an app public-like by now. Its row is locked by now
        // (`markActive`), which a widening locks too.
        if (flagged) {
          const now = await store.apps.getById(app.id, tx);
          if (now && !isClearedFor(now, flagged.fingerprint) && isPublicLikeVisibility(now.visibility, now.org_domain)) {
            throw contentFlaggedError({ summary: flagged.summary, context: "deploy" });
          }
        }
        await lambdaHooks?.duringActivate(tx, target);
        // Leaving the container tier (a static release): its task stops.
        await containers?.leaveTierInTx(tx, app.id, session.user);
        await publishAppChangeInTx(store, sse, tx, app.id, { acl: true });
      },
    }).catch(async (err: unknown) => {
      // Refused when it went live (above): reported like a refused deploy.
      if (flagged && err instanceof DomainError && err.code === "content_flagged" && !err.details?.["report_id"]) {
        const now = (await store.apps.getById(app.id)) ?? app;
        const reportId = await ctx.reportContentFlag(now, flagged.summary);
        throw contentFlaggedError({ summary: flagged.summary, context: "deploy", reportId });
      }
      throw err;
    });
    // Without a Lambda version for that release, the reconcile loop republishes it from its image.
    runtime?.kick();
    containers?.kick();
    // The release rolled back to has its own crons.
    ctx.config.cronScheduler?.kick();
    const payload = { app: await ctx.appView(rolled.app, session.user), release: rolled.release };
    return rolled.deferred ? jsonResponse({ ...payload, rollback: { status: "pending" } }, 202) : jsonResponse(payload);
  });

  // Manual "Run Now" cron trigger: the same run as a scheduled one (cron-runner.ts), recorded in the cron's runs.
  router.post("/v1/apps/:id/crons/:cron/run", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const cron = (store.apps.manifest(app).crons ?? []).find((c) => c.name === params["cron"]);
    if (!cron) return jsonResponse({ error: "cron_not_found" }, 404);
    if (cronPathError(cron.path)) return jsonResponse({ error: "invalid_cron_path" }, 400);
    const ran = await runCron(ctx.cronRunner, app, cron, {
      trigger: "manual",
      runKey: `manual:${makeId("run")}`,
      actorEmail: session.user.email,
    });
    const result = ran!.result;
    if (result.kind === "not_run") {
      return jsonResponse(
        { error: result.error, ...(result.reason ? { reason: result.reason } : {}), message: result.message },
        result.httpStatus,
      );
    }
    if (result.kind === "error") return jsonResponse({ error: "cron_invoke_failed", message: result.message }, 502);
    await store.audit.record(
      app.id,
      session.user.email,
      session.actorType,
      "cron.ran",
      `Cron '${cron.name}' executed -> HTTP ${result.status} (${result.durationMs}ms)`,
      { cron: cron.name, status: result.status, duration_ms: result.durationMs },
    );
    return jsonResponse({
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      duration_ms: result.durationMs,
      body: result.body.slice(0, 1000),
    });
  });
}
