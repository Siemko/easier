import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectIfNeeded, cloneRepo } from "../deploy.ts";
import { collectDirFiles } from "../files.ts";
import { readText } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { LIMITS } from "../limits.ts";
import type { AppRecord, UserRecord } from "../store/index.ts";
import { isQuotaExceeded } from "../store/quotas.ts";
import {
  prRepoKey,
  type OnPreviewDeleted,
  type PrAction,
  type PrEvent,
  type PreviewClaim,
  type PrKey,
  type RecordedPrEvent,
} from "../store/pr-previews.ts";

type GithubPayload = {
  ref?: string;
  action?: string;
  number?: number;
  repository?: { id?: number; html_url?: string };
  pull_request?: { head?: { ref?: string }; updated_at?: string };
} | null;

const PR_ACTIONS = new Set<PrAction>(["opened", "synchronize", "reopened", "closed"]);

/** A pull request's preview of `parent`; owned by the parent's owner. */
function previewSlug(prNumber: number, parent: AppRecord): string {
  return `pr-${prNumber}-${parent.slug}`;
}

export type PreviewDeps = Pick<AppContext, "store" | "sse" | "containerRuntime">;

function stopTask(deps: PreviewDeps, owner: UserRecord): OnPreviewDeleted {
  return async (tx, appId) => {
    await deps.containerRuntime?.stopAppInTx(tx, appId, owner);
  };
}

function announceDeleted(deps: PreviewDeps, app: AppRecord): void {
  deps.containerRuntime?.kick();
  deps.sse.broadcast({ type: "route.delete", app_id: app.id, route_version: app.route_version }, app.env_id);
}

/**
 * Records a PR event for `parent` as the webhook receives it (store/pr-previews.ts): a close tombstones the PR and
 * deletes the preview associated with exactly this parent, repository and PR (never an app that merely has a
 * matching slug); the other actions mark it open. `applied` is false for an event older than the recorded state.
 */
export async function recordPrEvent(
  deps: PreviewDeps,
  parent: AppRecord,
  key: PrKey,
  event: PrEvent,
): Promise<RecordedPrEvent | null> {
  const owner = await deps.store.users.getById(parent.owner_user_id);
  if (!owner) return null;
  const recorded = await deps.store.prPreviews.record(key, owner, event, stopTask(deps, owner));
  if (recorded.deleted) announceDeleted(deps, recorded.deleted);
  return recorded;
}

/**
 * The work queued for a PR update recorded at `generation`: creates (on first use), restores (after a reopen) or
 * reuses the PR's preview of `parent` and publishes into it with `publish`, unless the PR closed or a newer event
 * was recorded since. `publish` calls `isCurrent()` right before it publishes (after the slow clone and build). A
 * close that lands during the publish wins: the preview is deleted again afterwards.
 */
export async function deployPrPreview(
  deps: PreviewDeps,
  parent: AppRecord,
  key: PrKey,
  generation: number,
  publish: (app: AppRecord, owner: UserRecord, isCurrent: () => Promise<boolean>) => Promise<void>,
): Promise<Exclude<PreviewClaim["kind"], "ready"> | "published" | "retired"> {
  const owner = await deps.store.users.getById(parent.owner_user_id);
  if (!owner) return "deleted";
  const claim = await deps.store.prPreviews.claim(key, owner, previewSlug(key.prNumber, parent), generation);
  if (claim.kind !== "ready") return claim.kind;
  let failure: { readonly error: unknown } | null = null;
  try {
    await deps.store.apps.copyAclToPreview(parent.id, claim.app.id);
    const app = (await deps.store.apps.getById(claim.app.id))!;
    await publish(app, owner, () => deps.store.prPreviews.isCurrent(key, generation));
  } catch (error) {
    failure = { error };
  }
  // Also after a failed publish: whatever it left behind of a closed PR's preview goes.
  const retired = await deps.store.prPreviews.retireIfClosed(key, owner, stopTask(deps, owner));
  if (retired) {
    announceDeleted(deps, retired);
    return "retired";
  }
  if (failure) throw failure.error;
  return "published";
}

/**
 * GitHub push auto-deploy & ACL-inherited PR previews (requires a verified X-Hub-Signature-256). Each preview is
 * associated with its parent app, repository and PR (store/pr-previews.ts). A PR event changes the PR's state when it
 * arrives, before any work is queued: a close deletes its previews at once, and the clone/build/publish queued for an
 * update runs only while that update is still the PR's latest event, so a late job never revives a closed PR's preview.
 */
export function registerGithubWebhookRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, deploys } = ctx;
  router.post("/v1/git/github-webhook", "public", async ({ req }) => {
    const ghSecret = process.env["EASIER_GITHUB_WEBHOOK_SECRET"] ?? "";
    if (!ghSecret) return jsonResponse({ error: "github_webhook_not_configured" }, 503);
    const rawBody = await readText(req, LIMITS.webhookBodyBytes);
    const sigHeader = req.headers.get("x-hub-signature-256") ?? "";
    if (!sigHeader.startsWith("sha256=")) return jsonResponse({ error: "missing_webhook_signature" }, 401);
    const expectedHex = createHmac("sha256", ghSecret).update(rawBody).digest("hex");
    const gotHex = sigHeader.slice("sha256=".length);
    if (gotHex.length !== expectedHex.length || !timingSafeEqual(Buffer.from(gotHex), Buffer.from(expectedHex))) {
      return jsonResponse({ error: "invalid_webhook_signature" }, 401);
    }

    const event = req.headers.get("x-github-event") ?? "";
    let payload: GithubPayload;
    try {
      payload = JSON.parse(rawBody || "null");
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }

    const repoUrl = payload?.repository?.html_url;
    if (!repoUrl) return jsonResponse({ ok: true, ignored: "no_repository" });

    const isMainPush = event === "push" && (payload?.ref === "refs/heads/main" || payload?.ref === "refs/heads/master");
    const prNumber = payload?.number;
    const isPr =
      event === "pull_request" && typeof prNumber === "number" && Number.isSafeInteger(prNumber) && prNumber > 0;
    const action = payload?.action ?? "";
    const prAction = isPr && PR_ACTIONS.has(action as PrAction) ? (action as PrAction) : null;
    if (!isMainPush && !prAction) return jsonResponse({ ok: true, event, ignored: "event" });
    const repo = prRepoKey(payload?.repository ?? {});
    if (isPr && !repo) return jsonResponse({ ok: true, event, ignored: "no_repository_id" });

    const matchedApps = await store.apps.findByGitRepo(repoUrl);
    if (matchedApps.length === 0) return jsonResponse({ ok: true, matched: 0 });
    const keyFor = (parent: AppRecord): PrKey => ({ parentAppId: parent.id, repo: repo!, prNumber: prNumber! });

    // A PR event changes the PR's state now, before anything is queued; only an update that was applied (not older
    // than what's recorded) queues work, under the generation it was recorded at.
    const previewJobs: Array<{ readonly parent: AppRecord; readonly generation: number }> = [];
    if (prAction) {
      const updatedAt = Date.parse(payload?.pull_request?.updated_at ?? "");
      const prEvent: PrEvent = { action: prAction, at: Number.isFinite(updatedAt) ? updatedAt : Date.now() };
      const deleted: string[] = [];
      let stale = 0;
      for (const parent of matchedApps) {
        const recorded = await recordPrEvent(ctx, parent, keyFor(parent), prEvent);
        if (!recorded) continue;
        if (!recorded.applied) stale++;
        else if (recorded.deleted) deleted.push(recorded.deleted.slug);
        else if (prAction !== "closed") previewJobs.push({ parent, generation: recorded.generation });
      }
      const ignoredStale = stale > 0 ? { ignored_stale: stale } : {};
      if (prAction === "closed") return jsonResponse({ ok: true, event, deleted, ...ignoredStale });
      if (previewJobs.length === 0) return jsonResponse({ ok: true, event, queued: 0, ...ignoredStale });
    }

    const cloneAndDeploy = async (
      targetApp: AppRecord,
      owner: UserRecord,
      branch?: string,
      isCurrent?: () => Promise<boolean>,
    ) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "easier-gh-hook-"));
      try {
        const repoDir = join(tmpDir, "repo");
        await cloneRepo(repoUrl, repoDir, branch);
        const files = collectDirFiles(await buildProjectIfNeeded(repoDir));
        if (Object.keys(files).length === 0) return;
        if (isCurrent && !(await isCurrent())) return;
        await deploys.publish(targetApp, owner, "git", files);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const branch = payload?.pull_request?.head?.ref;
    const jobs: Array<{ readonly app: AppRecord; readonly run: () => Promise<unknown> }> = prAction
      ? previewJobs.map(({ parent, generation }) => ({
          app: parent,
          run: async () => {
            const result = await deployPrPreview(ctx, parent, keyFor(parent), generation, (app, owner, isCurrent) =>
              cloneAndDeploy(app, owner, branch, isCurrent),
            );
            if (result === "slug_taken") {
              console.warn(`[github-webhook] PR #${prNumber} preview of ${parent.slug}: its slug belongs to another app`);
            }
          },
        }))
      : matchedApps.map((parent) => ({
          app: parent,
          run: async () => {
            const owner = await store.users.getById(parent.owner_user_id);
            if (owner) await cloneAndDeploy(parent, owner);
          },
        }));

    // GitHub times out webhooks after ~10s: acknowledge now, clone/build/deploy in the background.
    void (async () => {
      // One failing app must not stop the rest of the batch.
      for (const job of jobs) {
        await job.run().catch(async (err) => {
          if (isQuotaExceeded(err)) {
            // Nobody waits for this answer: the app's log tells its owner why the push or PR didn't deploy.
            await store.audit
              .record(
                job.app.id,
                "github",
                "git",
                "quota.exceeded",
                `${prAction ? `Pull request #${prNumber}'s preview` : "The push"} wasn't deployed: ${err.message}`,
                err.details,
              )
              .catch(() => {});
          }
          console.error(`[github-webhook] deploy of ${job.app.slug} from ${repoUrl} failed:`, err);
        });
      }
    })();
    return jsonResponse({ ok: true, event, queued: jobs.length }, 202);
  });
}
