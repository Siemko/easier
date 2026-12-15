import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publishRouteDeleteInTx } from "../app-events.ts";
import { buildProjectIfNeeded } from "../deploy.ts";
import { DomainError } from "../errors.ts";
import { collectDirFiles, fileText } from "../files.ts";
import type { GithubApp, InstallationRepo } from "../github-app.ts";
import { readText } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { LIMITS } from "../limits.ts";
import type { AppRecord, UserRecord } from "../store/index.ts";
import type { GithubAppLink } from "../store/github.ts";
import { isQuotaExceeded } from "../store/quotas.ts";
import type { DbQueries } from "../db/adapter.ts";
import { isDynamicRelease } from "../store/releases.ts";
import type { DeployFiles } from "../files.ts";
import { extractZip } from "../zip.ts";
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
  action?: string;
  ref?: string;
  after?: string;
  deleted?: boolean;
  number?: number;
  installation?: { id?: number };
  repository?: { id?: number; full_name?: string; private?: boolean };
  pull_request?: { updated_at?: string; head?: { sha?: string; repo?: { id?: number } | null } };
  repositories_removed?: ReadonlyArray<{ id?: number }>;
  sender?: { id?: number };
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

const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isSha = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);

/** Whether the release's `package.json` has a build script (`buildProjectIfNeeded` then needs a directory). */
function hasBuildScript(files: DeployFiles): boolean {
  const pkg = files["package.json"];
  if (!pkg) return false;
  try {
    return Boolean((JSON.parse(fileText(pkg) ?? "{}") as { scripts?: Record<string, string> }).scripts?.["build"]);
  } catch {
    return false;
  }
}

/**
 * The repository's files at `ref` (a commit SHA, or a branch for a first deploy), fetched with an installation token
 * scoped to that one repository: GitHub's zip archive of exactly that commit, extracted within the release budget. A
 * repository with a build script is built as a cloned one was (`buildProjectIfNeeded`: development only).
 */
export async function githubSourceFiles(github: GithubApp, repo: InstallationRepo, ref: string): Promise<DeployFiles> {
  const files = extractZip(await github.zipball(repo, ref, LIMITS.githubArchiveBytes));
  if (!hasBuildScript(files)) return files;
  const tmpDir = mkdtempSync(join(tmpdir(), "easier-gh-src-"));
  try {
    for (const [path, bytes] of Object.entries(files)) {
      mkdirSync(dirname(join(tmpDir, path)), { recursive: true });
      writeFileSync(join(tmpDir, path), bytes);
    }
    return collectDirFiles(await buildProjectIfNeeded(tmpDir));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Why the link may not deploy the private repository now ('' when it may): the person who linked it must still be
 * connected to GitHub as the same account, and GitHub must still give that account access to the repository. Their
 * access was checked when they linked it; this catches access lost since (they left the organization, were removed
 * from the repository). Public repositories aren't checked: anyone can read them.
 */
export async function linkAccessProblem(
  ctx: Pick<AppContext, "store">,
  github: GithubApp,
  link: GithubAppLink,
  repo: InstallationRepo & { readonly private: boolean },
): Promise<string> {
  if (!repo.private) return "";
  const connection = await ctx.store.github.connection(link.linkedBy);
  if (!connection) return `the person who linked ${repo.fullName} disconnected their GitHub account`;
  const { permission, userId } = await github.userPermission(repo, connection.login);
  if (userId !== connection.githubUserId || permission === "none") {
    return `@${connection.login}, who linked ${repo.fullName}, no longer has access to it on GitHub`;
  }
  return "";
}

/** The marker that finds the App's preview comment for `parent` on a pull request (one per parent app). */
const commentMarker = (parent: AppRecord) => `<!-- easier-preview:${parent.id} -->`;

/** Creates or updates the App's comment on the PR (`create`: false only updates an existing one). Never throws. */
async function commentOnPr(
  ctx: AppContext,
  github: GithubApp,
  repo: InstallationRepo,
  parent: AppRecord,
  key: PrKey,
  body: string,
  create: boolean,
): Promise<void> {
  try {
    const known = await ctx.store.github.prCommentId(key);
    if (!create && known <= 0) return;
    const marker = commentMarker(parent);
    const id = await github.upsertComment(repo, key.prNumber, marker, `${marker}\n${body}`, known);
    if (id !== known) await ctx.store.github.setPrCommentId(key, id);
  } catch (err) {
    console.warn(`[github] comment on ${repo.fullName}#${key.prNumber} failed:`, (err as Error)?.message);
  }
}

/** Records why a push or PR didn't deploy in the app's log (nobody waits for the webhook's answer). */
async function recordRefusal(ctx: AppContext, app: AppRecord, eventType: string, message: string, details = {}) {
  await ctx.store.audit.record(app.id, "github", "git", eventType, message, details).catch(() => {});
}

/**
 * The GitHub App's webhook (docs/operations/github-app.md): every delivery must carry the App's webhook secret's HMAC
 * (`X-Hub-Signature-256`, checked by @octokit/webhooks-methods in constant time). Pushes to a linked app's branch
 * deploy it, and pull requests of a linked repository get previews ([PR previews](../../docs/operations/pr-previews.md)):
 * each preview is associated with its parent app, repository and PR (store/pr-previews.ts). A PR event changes the
 * PR's state when it arrives, before any work is queued: a close deletes its previews at once, and the fetch/build/
 * publish queued for an update runs only while that update is still the PR's latest event, so a late job never revives
 * a closed PR's preview. Apps are matched by the installation and GitHub's repository id from the delivery, never by a
 * URL: only links made by someone GitHub gave access to the repository (routes/github.ts) deploy. Installation and
 * authorization events drop the access and links GitHub took away.
 */
export function registerGithubWebhookRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, deploys } = ctx;
  router.post("/v1/git/github-webhook", "public", async ({ req }) => {
    const github = ctx.github;
    if (!github) return jsonResponse({ error: "github_app_not_configured" }, 503);
    const rawBody = await readText(req, LIMITS.webhookBodyBytes);
    if (!(await github.verifyWebhook(rawBody, req.headers.get("x-hub-signature-256") ?? ""))) {
      return jsonResponse({ error: "invalid_webhook_signature" }, 401);
    }

    const event = req.headers.get("x-github-event") ?? "";
    let payload: GithubPayload;
    try {
      payload = JSON.parse(rawBody || "null");
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const action = payload?.action ?? "";
    const installationId = payload?.installation?.id;

    // The App's access changes: what GitHub took away is forgotten, and links built on it end.
    if (event === "installation" && action === "deleted" && isId(installationId)) {
      const unlinked = await store.github.installationLost(installationId, null, "The GitHub App was uninstalled");
      return jsonResponse({ ok: true, event, unlinked });
    }
    if (event === "installation_repositories" && action === "removed" && isId(installationId)) {
      const ids = (payload?.repositories_removed ?? []).map((r) => r.id).filter(isId);
      const unlinked = await store.github.installationLost(
        installationId,
        ids,
        "The repository was removed from the GitHub App's installation",
      );
      return jsonResponse({ ok: true, event, unlinked });
    }
    if (event === "github_app_authorization" && action === "revoked" && isId(payload?.sender?.id)) {
      const disconnected = await store.github.disconnectGithubUser(payload.sender.id);
      return jsonResponse({ ok: true, event, disconnected });
    }

    const repository = payload?.repository;
    if (!isId(installationId) || !isId(repository?.id) || !repository.full_name) {
      return jsonResponse({ ok: true, event, ignored: "event" });
    }
    const repo = {
      installationId,
      repoId: repository.id,
      fullName: repository.full_name,
      private: repository.private !== false,
    };

    const branch = event === "push" && payload?.ref?.startsWith("refs/heads/") ? payload.ref.slice("refs/heads/".length) : "";
    const pushSha = branch && !payload?.deleted && isSha(payload?.after) ? payload.after : "";
    const prNumber = payload?.number;
    const isPr = event === "pull_request" && isId(prNumber);
    const prAction = isPr && PR_ACTIONS.has(action as PrAction) ? (action as PrAction) : null;
    if (!pushSha && !prAction) return jsonResponse({ ok: true, event, ignored: "event" });
    // A pull request from a fork runs someone else's code: it gets no preview (it would be served to the parent's
    // audience, under the parent's sharing).
    const head = payload?.pull_request?.head;
    if (prAction && head?.repo?.id !== repository.id) return jsonResponse({ ok: true, event, ignored: "fork" });
    const prSha = prAction && isSha(head?.sha) ? head.sha : "";
    if (prAction && prAction !== "closed" && !prSha) return jsonResponse({ ok: true, event, ignored: "no_head_sha" });

    const linked = (await store.github.linkedApps(installationId, repository.id)).filter(
      ({ link }) => !pushSha || link.branch === branch,
    );
    if (linked.length === 0) return jsonResponse({ ok: true, event, matched: 0 });
    const prRepo = prRepoKey(repository)!;
    const keyFor = (parent: AppRecord): PrKey => ({ parentAppId: parent.id, repo: prRepo, prNumber: prNumber! });

    // A PR event changes the PR's state now, before anything is queued; only an update that was applied (not older
    // than what's recorded) queues work, under the generation it was recorded at.
    const previewJobs: Array<{ readonly parent: AppRecord; readonly link: GithubAppLink; readonly generation: number }> = [];
    if (prAction) {
      const updatedAt = Date.parse(payload?.pull_request?.updated_at ?? "");
      const prEvent: PrEvent = { action: prAction, at: Number.isFinite(updatedAt) ? updatedAt : Date.now() };
      const deleted: AppRecord[] = [];
      let stale = 0;
      for (const { app: parent, link } of linked) {
        const recorded = await recordPrEvent(ctx, parent, keyFor(parent), prEvent);
        if (!recorded) continue;
        if (!recorded.applied) stale++;
        else if (recorded.deleted) deleted.push(parent);
        else if (prAction !== "closed") previewJobs.push({ parent, link, generation: recorded.generation });
      }
      const ignoredStale = stale > 0 ? { ignored_stale: stale } : {};
      if (prAction === "closed") {
        void (async () => {
          for (const parent of deleted) {
            const body = `The preview of \`${parent.slug}\` was deleted when this pull request closed.`;
            await commentOnPr(ctx, github, repo, parent, keyFor(parent), body, false);
          }
        })();
        return jsonResponse({ ok: true, event, deleted: deleted.map((p) => `pr-${prNumber}-${p.slug}`), ...ignoredStale });
      }
      if (previewJobs.length === 0) return jsonResponse({ ok: true, event, queued: 0, ...ignoredStale });
    }

    /** The link's files at `sha`, or null (recorded in the app's log) when its linker no longer has access. */
    const filesFor = async (app: AppRecord, link: GithubAppLink, sha: string): Promise<DeployFiles | null> => {
      const problem = await linkAccessProblem(ctx, github, link, repo);
      if (problem) {
        await recordRefusal(ctx, app, "github.access_lost", `${repository.full_name}@${sha.slice(0, 7)} wasn't deployed: ${problem}`);
        return null;
      }
      return githubSourceFiles(github, repo, sha);
    };

    const jobs: Array<{ readonly app: AppRecord; readonly run: () => Promise<unknown> }> = prAction
      ? previewJobs.map(({ parent, link, generation }) => ({
          app: parent,
          run: async () => {
            // Fetched first: the preview is only created (or restored) once its deploy is admitted.
            const files = await filesFor(parent, link, prSha);
            if (!files || Object.keys(files).length === 0) return;
            const release = {
              bytes: Object.values(files).reduce((sum, content) => sum + content.byteLength, 0),
              needsBuild: isDynamicRelease(files),
            };
            let preview: AppRecord | null = null;
            const result = await deployPrPreview(
              ctx,
              parent,
              keyFor(parent),
              generation,
              async (app, owner, isCurrent) => {
                if (!(await isCurrent())) return;
                preview = app;
                await deploys.publish(app, owner, "git", files);
              },
              release,
            );
            if (result === "slug_taken") {
              console.warn(`[github-webhook] PR #${prNumber} preview of ${parent.slug}: its slug belongs to another app`);
            }
            if (result === "published" && preview) {
              const url = ctx.appUrl((preview as AppRecord).hostname);
              const body =
                `**Preview of \`${parent.slug}\`:** ${url}\n\n` +
                `Deployed from ${prSha.slice(0, 7)}. Only people who can open \`${parent.slug}\` can open it; it's ` +
                "deleted when this pull request closes.";
              await commentOnPr(ctx, github, repo, parent, keyFor(parent), body, true);
            }
          },
        }))
      : linked.map(({ app: parent, link }) => ({
          app: parent,
          run: async () => {
            const owner = await store.users.getById(parent.owner_user_id);
            if (!owner || (await store.abuse.isSuspended(owner.id))) return;
            const files = await filesFor(parent, link, pushSha);
            if (files && Object.keys(files).length > 0) await deploys.publish(parent, owner, "git", files);
          },
        }));

    // GitHub times out webhooks after ~10s: acknowledge now, fetch/build/deploy in the background.
    void runGithubJobs(ctx, jobs, prAction ? `Pull request #${prNumber}'s preview` : "The push", repository.full_name);
    return jsonResponse({ ok: true, event, queued: jobs.length }, 202);
  });
}

/** Runs deploy jobs one after another (one failing app doesn't stop the rest), logging why one didn't deploy. */
export async function runGithubJobs(
  ctx: AppContext,
  jobs: ReadonlyArray<{ readonly app: AppRecord; readonly run: () => Promise<unknown> }>,
  what: string,
  fullName: string,
): Promise<void> {
  for (const job of jobs) {
    await job.run().catch(async (err) => {
      if (isQuotaExceeded(err) || (err instanceof DomainError && err.code === "content_flagged")) {
        await recordRefusal(
          ctx,
          job.app,
          isQuotaExceeded(err) ? "quota.exceeded" : "app.content_flagged",
          `${what} wasn't deployed: ${err.message}`,
          err.details,
        );
      } else if (err instanceof DomainError) {
        // A repository that can't become a release (too large, not a valid archive, a build refused): the owner sees why.
        await recordRefusal(ctx, job.app, "github.deploy_failed", `${what} wasn't deployed: ${err.message}`);
      }
      console.error(`[github-webhook] deploy of ${job.app.slug} from ${fullName} failed:`, err);
    });
  }
}
