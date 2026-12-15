import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishAppChangeInTx } from "../app-events.ts";
import { buildProjectIfNeeded, cloneRepo } from "../deploy.ts";
import { DomainError } from "../errors.ts";
import { contentFlaggedError, isPublicLikeVisibility } from "../guardrails.ts";
import { isClearedFor } from "../store/abuse.ts";
import { collectDirFiles, decodeDeployFiles } from "../files.ts";
import { readBody, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { LIMITS } from "../limits.ts";
import type { BuildRecord } from "../store/index.ts";
import { extractZip } from "../zip.ts";

const RUN_NOW_TIMEOUT_MS = 120_000;
const RUN_NOW_POLL_MS = 1_000;

/** A build as deploy responses report it (also the template deploy's). */
export function buildPayload(build: BuildRecord) {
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
          app: await ctx.appPayload(updated, session.user),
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
      { app: await ctx.appPayload(updated, session.user), release, ...(build ? { build: buildPayload(build) } : {}) },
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
        { app: await ctx.appPayload(updated, session.user), release, ...(build ? { build: buildPayload(build) } : {}) },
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
          throw new DomainError("container_runtime_unavailable", 409, "Apps with persistent storage can't run here.");
        }
        if (target.runtime_tier === "serverless" && app.runtime_tier === "container") {
          throw new DomainError(
            "cross_runtime_rollback",
            409,
            "That release runs on AWS Lambda and the app runs with persistent storage (ECS); redeploy it instead.",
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
    const payload = { app: await ctx.appView(rolled.app, session.user), release: rolled.release };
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
    // Bounded at 120 s overall, waking the app included (the control plane's ALB idle timeout is 130 s).
    const started = Date.now();
    const deadline = started + (ctx.config.runNowTimeoutMs ?? RUN_NOW_TIMEOUT_MS);
    const notRun = (message: string) =>
      jsonResponse({ error: "app_starting", message: `${message}; nothing ran. Try again.` }, 504);
    // A sleeping container app is woken first, and the cron sent only once it serves (§6.7).
    if (app.runtime_tier === "container" && ctx.containerRuntime) {
      const answer = await ctx.containerRuntime.wake(app, { trigger: "run_now", anonymous: false });
      if (answer.state === "refused" || answer.state === "failed") {
        return jsonResponse(
          {
            error: "app_not_started",
            reason: answer.state === "refused" ? answer.reason : "failed",
            message: answer.message,
          },
          answer.state === "failed" ? 503 : 409,
        );
      }
      // Until it runs; it stops early once the wake ended without starting it (a failed wake, a dropped one).
      for (;;) {
        const row = await store.containerServices.get(app.id);
        if (row?.state === "running") break;
        const settled = row?.phase === "idle" && !row.next_op_kind;
        const ended = !row || row.state === "failed" || row.state === "stopped" || (row.state === "asleep" && settled);
        if (ended) {
          const cooling = row && row.wake_failed_until > ctx.containerRuntime.now();
          return jsonResponse(
            {
              error: "app_not_started",
              reason: cooling || row?.state === "failed" ? "failed" : (row?.state ?? "not_found"),
              message: `${row?.last_error || "The app didn't start"}; nothing ran.`,
            },
            cooling || row?.state === "failed" ? 503 : 409,
          );
        }
        if (Date.now() >= deadline) return notRun("The app didn't start in time");
        await Bun.sleep(RUN_NOW_POLL_MS);
      }
    }
    try {
      for (;;) {
        // Never past the deadline: not a single POST after it (the caller is told nothing ran).
        const left = deadline - Date.now();
        if (left <= 0) return notRun("The app didn't take the request in time");
        // Minted only now: signatures are valid for ±60 s, and waking may have taken longer.
        const ts = Math.floor(Date.now() / 1000).toString();
        const sig = createHmac("sha256", cronSecret).update(`${ts}:${app.id}:${cron.path}`).digest("hex");
        const res = await fetch(targetUrl.toString(), {
          method: "POST",
          headers: { "X-Easier-Cron-Signature": `t=${ts},v1=${sig}` },
          // The app's answer, a redirect included, is final: following it would send the signed POST elsewhere.
          redirect: "manual",
          signal: AbortSignal.timeout(left),
        });
        const body = await res.text();
        // The IAP answered for an app that never saw the request (starting, a stale route): safe to send again.
        if (res.headers.get("X-Easier-Undelivered") === "1") {
          if (Date.now() + RUN_NOW_POLL_MS >= deadline) return notRun("The app didn't take the request in time");
          await Bun.sleep(RUN_NOW_POLL_MS);
          continue;
        }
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
      }
    } catch (err) {
      return jsonResponse(
        { error: "cron_invoke_failed", message: err instanceof Error ? err.message : String(err) },
        502,
      );
    }
  });
}
