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
import { prRepoKey, type OnPreviewDeleted, type PreviewClaim, type PrKey } from "../store/pr-previews.ts";

type GithubPayload = {
  ref?: string;
  action?: string;
  number?: number;
  repository?: { id?: number; html_url?: string };
  pull_request?: { head?: { ref?: string } };
} | null;

const PR_UPDATE_ACTIONS = new Set(["opened", "synchronize", "reopened"]);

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
  deps.sse.broadcast({ type: "route.delete", app_id: app.id }, app.env_id);
}

/**
 * The pull request closed: tombstones it for `parent` and deletes the preview associated with exactly this parent,
 * repository and PR (never an app that merely has a matching slug). Returns the deleted preview, if any.
 */
export async function closePrPreview(deps: PreviewDeps, parent: AppRecord, key: PrKey): Promise<AppRecord | null> {
  const owner = await deps.store.users.getById(parent.owner_user_id);
  if (!owner) return null;
  const deleted = await deps.store.prPreviews.close(key, owner, stopTask(deps, owner));
  if (deleted) announceDeleted(deps, deleted);
  return deleted;
}

/**
 * Creates (on the first update) or reuses the PR's preview of `parent` and publishes into it with `publish`, unless
 * the PR is closed. `publish` calls `isOpen()` right before it publishes (after the slow clone and build). A close
 * that lands during the publish wins: the preview is deleted again afterwards.
 */
export async function deployPrPreview(
  deps: PreviewDeps,
  parent: AppRecord,
  key: PrKey,
  opts: { readonly reopen: boolean },
  publish: (app: AppRecord, owner: UserRecord, isOpen: () => Promise<boolean>) => Promise<void>,
): Promise<Exclude<PreviewClaim["kind"], "ready"> | "published" | "retired"> {
  const owner = await deps.store.users.getById(parent.owner_user_id);
  if (!owner) return "deleted";
  const claim = await deps.store.prPreviews.claim(key, owner, previewSlug(key.prNumber, parent), opts);
  if (claim.kind !== "ready") return claim.kind;
  let failure: { readonly error: unknown } | null = null;
  try {
    await deps.store.apps.copyAclToPreview(parent.id, claim.app.id);
    const app = (await deps.store.apps.getById(claim.app.id))!;
    await publish(app, owner, async () => !(await deps.store.prPreviews.isClosed(key)));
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
 * associated with its parent app, repository and PR (store/pr-previews.ts). A closed (or merged) PR deletes its
 * previews and leaves a tombstone, so an update still queued never recreates them; reopening the PR restores them.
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
    const isPrUpdate = isPr && PR_UPDATE_ACTIONS.has(payload?.action ?? "");
    const isPrClosed = isPr && payload?.action === "closed";
    if (!isMainPush && !isPrUpdate && !isPrClosed) return jsonResponse({ ok: true, event, ignored: "event" });
    const repo = prRepoKey(payload?.repository ?? {});
    if (isPr && !repo) return jsonResponse({ ok: true, event, ignored: "no_repository_id" });

    const matchedApps = await store.apps.findByGitRepo(repoUrl);
    if (matchedApps.length === 0) return jsonResponse({ ok: true, matched: 0 });
    const keyFor = (parent: AppRecord): PrKey => ({ parentAppId: parent.id, repo: repo!, prNumber: prNumber! });

    if (isPrClosed) {
      const deleted: string[] = [];
      for (const parent of matchedApps) {
        const preview = await closePrPreview(ctx, parent, keyFor(parent));
        if (preview) deleted.push(preview.slug);
      }
      return jsonResponse({ ok: true, event, deleted });
    }

    const cloneAndDeploy = async (
      targetApp: AppRecord,
      owner: UserRecord,
      branch?: string,
      isOpen?: () => Promise<boolean>,
    ) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "easier-gh-hook-"));
      try {
        const repoDir = join(tmpDir, "repo");
        await cloneRepo(repoUrl, repoDir, branch);
        const files = collectDirFiles(await buildProjectIfNeeded(repoDir));
        if (Object.keys(files).length === 0) return;
        if (isOpen && !(await isOpen())) return;
        await deploys.publish(targetApp, owner, "git", files);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // GitHub times out webhooks after ~10s: acknowledge now, clone/build/deploy in the background.
    const deployOne = async (parent: AppRecord) => {
      if (isMainPush) {
        const owner = await store.users.getById(parent.owner_user_id);
        if (owner) await cloneAndDeploy(parent, owner);
        return;
      }
      const branch = payload?.pull_request?.head?.ref;
      const result = await deployPrPreview(
        ctx,
        parent,
        keyFor(parent),
        { reopen: payload?.action === "reopened" },
        (app, owner, isOpen) => cloneAndDeploy(app, owner, branch, isOpen),
      );
      if (result === "slug_taken") {
        console.warn(`[github-webhook] PR #${prNumber} preview of ${parent.slug}: its slug belongs to another app`);
      }
    };
    void (async () => {
      // One failing app must not stop the rest of the batch.
      for (const app of matchedApps) {
        await deployOne(app).catch((err) =>
          console.error(`[github-webhook] deploy of ${app.slug} from ${repoUrl} failed:`, err),
        );
      }
    })();
    return jsonResponse({ ok: true, event, queued: matchedApps.length }, 202);
  });
}
