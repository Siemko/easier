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
import type { AppRecord } from "../store/index.ts";

type GithubPayload = {
  ref?: string;
  action?: string;
  number?: number;
  repository?: { html_url?: string };
  pull_request?: { head?: { ref?: string } };
} | null;

/** A pull request's preview of `parent`; owned by the parent's owner. */
function previewSlug(prNumber: number, parent: AppRecord): string {
  return `pr-${prNumber}-${parent.slug}`;
}

/**
 * GitHub push auto-deploy & ACL-inherited PR previews (requires a verified X-Hub-Signature-256). A closed (or merged)
 * pull request deletes its previews, like the owner's DELETE /v1/apps/:id; they stay deleted if the PR is reopened.
 */
export function registerGithubWebhookRoutes(
  router: AppRouter,
  { store, deploys, sse, containerRuntime }: AppContext,
): void {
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
      event === "pull_request" && typeof prNumber === "number" && Number.isInteger(prNumber) && prNumber > 0;
    const isPrUpdate = isPr && (payload?.action === "opened" || payload?.action === "synchronize");
    const isPrClosed = isPr && payload?.action === "closed";
    if (!isMainPush && !isPrUpdate && !isPrClosed) return jsonResponse({ ok: true, event, ignored: "event" });

    const matchedApps = await store.apps.findByGitRepo(repoUrl);
    if (matchedApps.length === 0) return jsonResponse({ ok: true, matched: 0 });

    if (isPrClosed) {
      const deleted: string[] = [];
      for (const parent of matchedApps) {
        const preview = await store.apps.getBySlug(previewSlug(prNumber, parent));
        // Only the parent owner's preview, never an app someone else holds under that slug.
        if (!preview || preview.state === "deleted" || preview.owner_user_id !== parent.owner_user_id) continue;
        const owner = await store.users.getById(parent.owner_user_id);
        if (!owner) continue;
        // The app's state and its task's stop commit together (as DELETE /v1/apps/:id).
        await store.db.transaction(async (tx) => {
          await store.apps.delete(preview.id, owner, tx, "git");
          await containerRuntime?.stopAppInTx(tx, preview.id, owner);
        });
        sse.broadcast({ type: "route.delete", app_id: preview.id }, preview.env_id);
        deleted.push(preview.slug);
      }
      if (deleted.length > 0) containerRuntime?.kick();
      return jsonResponse({ ok: true, event, deleted });
    }

    const cloneAndDeploy = async (targetApp: AppRecord, branch?: string) => {
      const owner = await store.users.getById(targetApp.owner_user_id);
      if (!owner) return;
      const tmpDir = mkdtempSync(join(tmpdir(), "easier-gh-hook-"));
      try {
        const repoDir = join(tmpDir, "repo");
        await cloneRepo(repoUrl, repoDir, branch);
        const files = collectDirFiles(await buildProjectIfNeeded(repoDir));
        if (Object.keys(files).length === 0) return;
        await deploys.publish(targetApp, owner, "git", files);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // GitHub times out webhooks after ~10s: acknowledge now, clone/build/deploy in the background.
    const deployOne = async (parent: AppRecord) => {
      if (isMainPush) return cloneAndDeploy(parent);
      const owner = await store.users.getById(parent.owner_user_id);
      if (!owner) return;
      const { app: preview, created } = await store.apps.createOrGet(owner, previewSlug(prNumber!, parent));
      // Never hijack another user's existing app slug, nor deploy into a closed PR's deleted preview.
      if (!created && (preview.owner_user_id !== owner.id || preview.state === "deleted")) return;
      await store.apps.copyAclToPreview(parent.id, preview.id);
      await cloneAndDeploy((await store.apps.getById(preview.id))!, payload?.pull_request?.head?.ref);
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
