import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishRouteDeleteInTx } from "../app-events.ts";
import { buildProjectIfNeeded, cloneRepo } from "../deploy.ts";
import { DomainError } from "../errors.ts";
import { collectDirFiles } from "../files.ts";
import { readText } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { LIMITS } from "../limits.ts";
import type { AppRecord, UserRecord } from "../store/index.ts";
import { isQuotaExceeded } from "../store/quotas.ts";
import type { DbQueries } from "../db/adapter.ts";
import { isDynamicRelease } from "../store/releases.ts";
import type { DeployFiles } from "../files.ts";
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

export type PreviewDeps = Pick<AppContext, "store" | "sse" | "containerRuntime"> & {
  /** Removes a deleted preview's releases (release-pruning.ts); absent in tests. */
  readonly deploys?: Pick<AppContext["deploys"], "pruner">;
};

/** In the preview's delete transaction: its task's stop and the IAPs' route.delete commit with it. */
function onDeleted(deps: PreviewDeps, owner: UserRecord): OnPreviewDeleted {
  return async (tx, appId) => {
    await deps.containerRuntime?.stopAppInTx(tx, appId, owner);
    await publishRouteDeleteInTx(deps.store, deps.sse, tx, appId);
  };
}

/** After a preview's delete committed (its route.delete with it): its task stops, its releases go. */
function afterDeleted(deps: PreviewDeps, app: AppRecord): void {
  deps.containerRuntime?.kick();
  deps.deploys?.pruner.pruneLater(app.id);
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
  const recorded = await deps.store.prPreviews.record(key, owner, event, onDeleted(deps, owner));
  if (recorded.deleted) afterDeleted(deps, recorded.deleted);
  return recorded;
}

/**
 * The work queued for a PR update recorded at `generation`: creates (on first use), restores (after a reopen) or
 * reuses the PR's preview of `parent` and publishes into it with `publish`, unless the PR closed or a newer event
 * was recorded since. `publish` calls `isCurrent()` right before it publishes (after the slow clone and build). A
 * close that lands during the publish wins: the preview is deleted again afterwards.
 *
 * With `release` (the files' size and whether they need a build), the deploy is admitted (the owner's quotas, and
 * their `previews` allowance) before a preview is created or restored, in the same transaction; a preview this work
 * added whose publish is then refused for a quota anyway (a concurrent deploy) is deleted again.
 */
export async function deployPrPreview(
  deps: PreviewDeps,
  parent: AppRecord,
  key: PrKey,
  generation: number,
  publish: (app: AppRecord, owner: UserRecord, isCurrent: () => Promise<boolean>) => Promise<void>,
  release?: { readonly bytes: number; readonly needsBuild: boolean },
): Promise<Exclude<PreviewClaim["kind"], "ready"> | "published" | "retired"> {
  // A parent an operator holds (or a suspended owner) gets no new or restored preview: it would serve the same content.
  if (parent.operator_quarantined) return "deleted";
  const owner = await deps.store.users.getById(parent.owner_user_id);
  if (!owner || (await deps.store.abuse.isSuspended(owner.id))) return "deleted";
  const admit = release && ((tx: DbQueries) => deps.store.quotas.assertCanDeploy(tx, owner.id, release));
  const claim = await deps.store.prPreviews.claim(key, owner, previewSlug(key.prNumber, parent), generation, admit);
  if (claim.kind !== "ready") return claim.kind;
  let failure: { readonly error: unknown } | null = null;
  try {
    // The claim gave the preview its parent's sharing, while this job's generation was current.
    await publish(claim.app, owner, () => deps.store.prPreviews.isCurrent(key, generation));
  } catch (error) {
    failure = { error };
  }
  // Also after a failed publish: whatever it left behind of a closed PR's preview goes.
  const retired = await deps.store.prPreviews.retireIfClosed(key, owner, onDeleted(deps, owner));
  if (retired) {
    afterDeleted(deps, retired);
    return "retired";
  }
  if (failure) {
    const isContentFlagged = failure.error instanceof DomainError && failure.error.code === "content_flagged";
    if ((isQuotaExceeded(failure.error) || isContentFlagged) && (claim.created || claim.restored)) {
      const undone = await deps.store.prPreviews.undoClaim(key, owner, claim.app.id, generation, onDeleted(deps, owner));
      if (undone) afterDeleted(deps, undone);
    }
    throw failure.error;
  }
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

    const cloneFiles = async (branch?: string): Promise<DeployFiles> => {
      const tmpDir = mkdtempSync(join(tmpdir(), "easier-gh-hook-"));
      try {
        const repoDir = join(tmpDir, "repo");
        await cloneRepo(repoUrl, repoDir, branch);
        return collectDirFiles(await buildProjectIfNeeded(repoDir));
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const branch = payload?.pull_request?.head?.ref;
    const jobs: Array<{ readonly app: AppRecord; readonly run: () => Promise<unknown> }> = prAction
      ? previewJobs.map(({ parent, generation }) => ({
          app: parent,
          run: async () => {
            // Cloned first: the preview is only created (or restored) once its deploy is admitted.
            const files = await cloneFiles(branch);
            if (Object.keys(files).length === 0) return;
            const release = {
              bytes: Object.values(files).reduce((sum, content) => sum + content.byteLength, 0),
              needsBuild: isDynamicRelease(files),
            };
            const result = await deployPrPreview(
              ctx,
              parent,
              keyFor(parent),
              generation,
              async (app, owner, isCurrent) => {
                if (await isCurrent()) await deploys.publish(app, owner, "git", files);
              },
              release,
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
            if (!owner || (await store.abuse.isSuspended(owner.id))) return;
            const files = await cloneFiles();
            if (Object.keys(files).length > 0) await deploys.publish(parent, owner, "git", files);
          },
        }));

    // GitHub times out webhooks after ~10s: acknowledge now, clone/build/deploy in the background.
    void (async () => {
      // One failing app must not stop the rest of the batch.
      for (const job of jobs) {
        await job.run().catch(async (err) => {
          if (isQuotaExceeded(err) || (err instanceof DomainError && err.code === "content_flagged")) {
            // Nobody waits for this answer: the app's log tells its owner why the push or PR didn't deploy.
            await store.audit
              .record(
                job.app.id,
                "github",
                "git",
                isQuotaExceeded(err) ? "quota.exceeded" : "app.content_flagged",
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
