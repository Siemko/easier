import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publishRouteDeleteInTx } from "../app-events.ts";
import { buildProjectIfNeeded, gitBuildMode, type DeployPipeline } from "../deploy.ts";
import { DomainError } from "../errors.ts";
import { collectDirFiles, fileText } from "../files.ts";
import { canDeployWith, type GithubApp, type InstallationRepo } from "../github-app.ts";
import { readText } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { LIMITS } from "../limits.ts";
import type { AppRecord, UserRecord } from "../store/index.ts";
import type { GithubAppLink } from "../store/github.ts";
import { isQuotaExceeded } from "../store/quotas.ts";
import { isDeploySuperseded, STALE_FENCE_MESSAGE } from "../store/deploy-fence.ts";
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

/**
 * The repository's files at `ref` (a commit SHA, or a branch for a first deploy), fetched with an installation token
 * scoped to that one repository: GitHub's zip archive of exactly that commit, extracted within the release budget. A
 * repository with a build script is built where `app`'s deploys are built: in isolated CodeBuild in production (the
 * source is returned as it is, and `publish` builds it), in this process in development (`buildProjectIfNeeded`), and
 * refused where neither is available.
 */
export async function githubSourceFiles(
  github: GithubApp,
  repo: InstallationRepo,
  ref: string,
  deploys: Pick<DeployPipeline, "needsBuild">,
  app: Pick<AppRecord, "env_id" | "owner_email">,
): Promise<DeployFiles> {
  const files = extractZip(await github.zipball(repo, ref, LIMITS.githubArchiveBytes));
  // Without a build script (or with `build = false`), as it is; in CodeBuild, `publish` builds it (server apps, with an
  // entrypoint, are built from their Dockerfile on deploy, not by their build script).
  if (gitBuildMode(deploys, app, files) !== "local") return files;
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
 * Why the person who linked the app may no longer deploy into it ('' when they may): they must still have an Easier
 * account, not be suspended, and still be an editor (or the owner) of the app. A link rests on its linker's authority:
 * once that is gone the link is removed (`admitLinkedDeploy`), so a revoked editor's repository stops deploying.
 */
async function linkerProblem(ctx: Pick<AppContext, "store">, app: AppRecord, link: GithubAppLink): Promise<string> {
  const linker = await ctx.store.users.getById(link.linkedBy);
  if (!linker) return "the person who linked it no longer has an Easier account";
  if (await ctx.store.abuse.isSuspended(linker.id)) return `${linker.email}, who linked it, is suspended`;
  if (!(await ctx.store.apps.canEdit(app, linker))) return `${linker.email}, who linked it, can no longer edit the app`;
  return "";
}

/**
 * Why `linkedBy` may not deploy the repository now ('' when they may), whether it is private or public: they must still
 * be connected to GitHub as the same account, and GitHub must give that account `write` or `admin` permission on it
 * (`GET /repos/{repo}/collaborators/{login}/permission`, asked again each time: someone may have left the organization
 * or been made read-only). Checked when linking and before every deploy.
 */
export async function githubAccessProblem(
  ctx: Pick<AppContext, "store">,
  github: GithubApp,
  linkedBy: string,
  repo: InstallationRepo,
): Promise<string> {
  const connection = await ctx.store.github.connection(linkedBy);
  if (!connection) return `the person who linked ${repo.fullName} disconnected their GitHub account`;
  const { permission, userId } = await github.userPermission(repo, connection.login);
  if (userId !== connection.githubUserId || permission === "none") {
    return `@${connection.login}, who linked ${repo.fullName}, no longer has access to it on GitHub`;
  }
  if (!canDeployWith(permission)) {
    return `@${connection.login}, who linked ${repo.fullName}, has ${permission} permission on it on GitHub (write or admin is needed)`;
  }
  return "";
}

/**
 * Whether a job queued for the app's link may deploy now, with the app as it is now and its owner (null when it may
 * not; the app's log says why, except for a deleted app). The link must still be the one
 * the job was queued under; its linker must still have authority over the app (otherwise the app is unlinked) and
 * write access to the repository on GitHub.
 */
async function admitLinkedDeploy(
  ctx: AppContext,
  github: GithubApp,
  app: AppRecord,
  link: GithubAppLink,
  repo: InstallationRepo,
  what: string,
): Promise<{ readonly app: AppRecord; readonly owner: UserRecord } | null> {
  const current = await ctx.store.apps.getById(app.id);
  if (!current || current.state === "deleted") return null;
  if (!(await ctx.store.github.isLinked(app.id, link.linkId))) {
    await recordRefusal(ctx, current, "github.deploy_skipped", `${what} wasn't deployed: the app was unlinked or linked again since`);
    return null;
  }
  const lost = await linkerProblem(ctx, current, link);
  if (lost) {
    await ctx.store.github.unlink(app.id, "github", "git", `Stopped deploying from GitHub: ${lost}`, link.linkId);
    await recordRefusal(ctx, current, "github.access_lost", `${what} wasn't deployed, and the app was unlinked: ${lost}`);
    return null;
  }
  const problem = await githubAccessProblem(ctx, github, link.linkedBy, repo);
  if (problem) {
    await recordRefusal(ctx, current, "github.access_lost", `${what} wasn't deployed: ${problem}`);
    return null;
  }
  // Published as the app's owner, like every deploy from GitHub; nothing for a suspended owner.
  const owner = await ctx.store.users.getById(current.owner_user_id);
  if (!owner) return null;
  if (await ctx.store.abuse.isSuspended(owner.id)) {
    await recordRefusal(ctx, current, "github.deploy_skipped", `${what} wasn't deployed: the app's owner is suspended`);
    return null;
  }
  return { app: current, owner };
}

/** How many times a branch deploy claims again when another one claimed while its commit is still the head. */
const MAX_RECLAIMS = 2;

/**
 * Deploys commit `sha` of the link's branch into the app (a push, or the branch's head when it is linked), published as
 * the app's owner. Deploys of one link are fenced (store/deploy-fence.ts): each claims the next number under the link
 * (`claimBranchDeploy`) once GitHub confirms `sha` is the branch's head. After the download (and build), right before
 * publishing, the linker's authority is checked again (`admitLinkedDeploy`), `sha` must still be the head and the claim
 * the latest under the same link; the release then carries the claim, which its creation and its activation (here, or
 * when its build is deployed, on whichever control plane) check again in their transactions. So a newer push wins over
 * an older one still in flight, an unlink or a new link drops what was queued, and a replayed or late delivery of an
 * older push never rolls the app back. A deploy whose claim was taken by another while `sha` is still the head (two
 * near-simultaneous deliveries of the same head) claims again, at most `MAX_RECLAIMS` times, so they can't all give up.
 * Skips are recorded in the app's log.
 */
export async function deployBranchCommit(
  ctx: AppContext,
  github: GithubApp,
  app: AppRecord,
  link: GithubAppLink,
  repo: InstallationRepo,
  sha: string,
  what: string,
): Promise<void> {
  const label = `${what} (${repo.fullName}@${sha.slice(0, 7)})`;
  const admitted = await admitLinkedDeploy(ctx, github, app, link, repo, label);
  if (!admitted) return;
  const skip = (why: string) =>
    recordRefusal(ctx, admitted.app, "github.deploy_skipped", `${label} wasn't deployed: ${why}`, { sha });
  const moved = `${link.branch} points at a newer commit now`;
  const unlinked = "the app was unlinked or linked again since";
  if ((await github.branchHead(repo, link.branch)) !== sha) return skip(moved);
  let seq = await ctx.store.github.claimBranchDeploy(app.id, link.linkId);
  if (seq === null) return skip(unlinked);
  const files = await githubSourceFiles(github, repo, sha, ctx.deploys, app);
  if (Object.keys(files).length === 0) return recordEmptyArchive(ctx, admitted.app, label, sha);
  for (let reclaims = 0; ; reclaims++) {
    // The download and build took a while: whoever linked it may have lost their authority meanwhile.
    const current = await admitLinkedDeploy(ctx, github, app, link, repo, label);
    if (!current) return;
    if ((await github.branchHead(repo, link.branch)) !== sha) return skip(moved);
    if (await ctx.store.github.isLatestBranchDeploy(app.id, link.linkId, seq)) {
      try {
        await ctx.deploys.publish(current.app, current.owner, "git", files, {
          source: "git",
          fence: { kind: "github_branch", appId: app.id, linkId: link.linkId, seq },
        });
        return;
      } catch (err) {
        // Another deploy claimed while this one was published: as below.
        if (!isDeploySuperseded(err)) throw err;
      }
    }
    // Another deploy of the link claimed since, while `sha` is still the head (checked above): claim again, a bounded
    // number of times, so near-simultaneous deploys of the head can't all give up. A newer head never gets here.
    if (reclaims >= MAX_RECLAIMS) return skip(STALE_FENCE_MESSAGE);
    const again = await ctx.store.github.claimBranchDeploy(app.id, link.linkId);
    if (again === null) return skip(unlinked);
    seq = again;
  }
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

/** A commit whose archive had no files (after the release's filters) deploys nothing: said in the app's log. */
async function recordEmptyArchive(ctx: AppContext, app: AppRecord, label: string, sha: string): Promise<void> {
  await recordRefusal(ctx, app, "github.deploy_failed", `${label} wasn't deployed: the commit has no files to deploy`, {
    sha,
    code: "empty_archive",
  });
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
    const repo: InstallationRepo = { installationId, repoId: repository.id, fullName: repository.full_name };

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
    // A tied update GitHub couldn't confirm for some parent (see `headNow`): the delivery fails once the rest is queued.
    let unverified: DomainError | null = null;
    if (prAction) {
      const updatedAt = Date.parse(payload?.pull_request?.updated_at ?? "");
      const prEvent: PrEvent = { action: prAction, at: Number.isFinite(updatedAt) ? updatedAt : Date.now() };
      const deleted: AppRecord[] = [];
      let stale = 0;
      // `updated_at` has a resolution of one second: two pushes in the same second give two updates with the same time,
      // possibly delivered out of order. An update whose time ties the recorded one is applied only if its commit is
      // the PR's head on GitHub now (asked once per delivery), so the older one can't replace the newer one's work.
      // If GitHub can't be read, the update is neither applied nor dropped as stale: the app's log says so and the
      // delivery fails (5xx), so it can be redelivered.
      let head: Promise<boolean> | undefined;
      const headNow = () =>
        (head ??= github.pullRequest(repo, prNumber!).then((pr) => Boolean(pr?.open && pr.headSha === prSha)));
      for (const { app: parent, link } of linked) {
        // (A tie with a recorded close needs no answer from GitHub: the close wins, and `record` ignores the update.)
        if (
          prAction !== "closed" &&
          (await store.prPreviews.eventAt(keyFor(parent))) === prEvent.at &&
          !(await store.prPreviews.isClosed(keyFor(parent)))
        ) {
          let current: boolean;
          try {
            current = await headNow();
          } catch (err) {
            unverified =
              err instanceof DomainError
                ? err
                : new DomainError("github_unavailable", 503, `GitHub didn't answer reading ${repository.full_name}#${prNumber}`);
            const why = unverified.message;
            console.warn(`[github-webhook] ${repository.full_name}#${prNumber}: reading the PR failed:`, (err as Error)?.message);
            await recordRefusal(
              ctx,
              parent,
              "github.deploy_failed",
              `Pull request #${prNumber}'s update (${repository.full_name}@${prSha.slice(0, 7)}) wasn't applied: ` +
                `checking its head on GitHub failed: ${why.replace(/\.?$/, ".")} Redeliver the webhook or push again.`,
              { sha: prSha, code: unverified.code },
            );
            continue;
          }
          if (!current) {
            stale++;
            continue;
          }
        }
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
      if (previewJobs.length === 0) {
        if (unverified) return jsonResponse({ error: unverified.code, event, queued: 0, ...ignoredStale }, unverified.status);
        return jsonResponse({ ok: true, event, queued: 0, ...ignoredStale });
      }
    }

    const jobs: GithubJob[] = prAction
      ? previewJobs.map(({ parent, link, generation }) => ({
          app: parent,
          run: async () => {
            const label = `Pull request #${prNumber}'s preview (${repository.full_name}@${prSha.slice(0, 7)})`;
            const admitted = await admitLinkedDeploy(ctx, github, parent, link, repo, label);
            if (!admitted) return;
            // Fetched first: the preview is only created (or restored) once its deploy is admitted.
            const files = await githubSourceFiles(github, repo, prSha, ctx.deploys, parent);
            if (Object.keys(files).length === 0) return recordEmptyArchive(ctx, parent, label, prSha);
            const release = {
              bytes: Object.values(files).reduce((sum, content) => sum + content.byteLength, 0),
              needsBuild: isDynamicRelease(files) || ctx.deploys.needsBuild(parent, files, { source: "git" }),
            };
            let preview: AppRecord | null = null;
            let building = false;
            const result = await deployPrPreview(
              ctx,
              admitted.app,
              keyFor(parent),
              generation,
              async (app, owner, isCurrent) => {
                if (!(await isCurrent())) return;
                // Right before publishing (the download and build took a while): the link and its linker's authority
                // again, and the PR as GitHub has it now (still open, `prSha` still its head).
                if (!(await admitLinkedDeploy(ctx, github, parent, link, repo, label))) return;
                const skip = (why: string) =>
                  recordRefusal(ctx, parent, "github.deploy_skipped", `${label} wasn't deployed: ${why}`, { sha: prSha });
                const pr = await github.pullRequest(repo, prNumber!);
                if (!pr?.open) return skip("the pull request is closed");
                if (pr.headSha !== prSha) return skip("the pull request has a newer commit now");
                try {
                  // Fenced: the release goes live only while this update is the PR's latest, the PR is open and the
                  // parent is still linked as `link` (store/deploy-fence.ts), whenever its activation happens.
                  const published = await deploys.publish(app, owner, "git", files, {
                    source: "git",
                    fence: {
                      kind: "github_preview",
                      parentAppId: parent.id,
                      repo: prRepo,
                      prNumber: prNumber!,
                      generation,
                      linkId: link.linkId,
                    },
                  });
                  preview = app;
                  building = Boolean(published.build);
                } catch (err) {
                  if (!isDeploySuperseded(err)) throw err;
                  await skip(STALE_FENCE_MESSAGE);
                }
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
                (building
                  ? `Building ${prSha.slice(0, 7)}; the preview shows it once the build finishes. The preview app's ` +
                    "logs show the build's progress and any error. "
                  : `Deployed from ${prSha.slice(0, 7)}. `) +
                `Only people who can open \`${parent.slug}\` can open it; it's deleted when this pull request closes.`;
              await commentOnPr(ctx, github, repo, parent, keyFor(parent), body, true);
            }
          },
        }))
      : linked.map(({ app: parent, link }) => ({
          app: parent,
          run: () => deployBranchCommit(ctx, github, parent, link, repo, pushSha, "The push"),
        }));

    // GitHub times out webhooks after ~10s: acknowledge now, fetch/build/deploy in the background.
    void runGithubJobs(ctx, jobs, prAction ? `Pull request #${prNumber}'s preview` : "The push", repository.full_name);
    if (unverified) return jsonResponse({ error: unverified.code, event, queued: jobs.length }, unverified.status);
    return jsonResponse({ ok: true, event, queued: jobs.length }, 202);
  });
}

/** A deploy queued for an app. */
export interface GithubJob {
  readonly app: AppRecord;
  readonly run: () => Promise<unknown>;
}

/** Each app's queue of GitHub deploys: one runs at a time per app, in the order they were queued. */
const appQueues = new Map<string, Promise<void>>();

function runSerialized(appId: string, run: () => Promise<unknown>): Promise<void> {
  const next = (appQueues.get(appId) ?? Promise.resolve()).then(async () => {
    await run();
  });
  const tail = next.catch(() => {});
  appQueues.set(appId, tail);
  void tail.then(() => {
    if (appQueues.get(appId) === tail) appQueues.delete(appId);
  });
  return next;
}

/**
 * Runs deploy jobs one after another (one failing app doesn't stop the rest), each after the app's earlier GitHub
 * deploys, and records why one didn't deploy in the app's log (GitHub's failures included: `github_unavailable`).
 */
export async function runGithubJobs(
  ctx: AppContext,
  jobs: ReadonlyArray<GithubJob>,
  what: string,
  fullName: string,
): Promise<void> {
  for (const job of jobs) {
    await runSerialized(job.app.id, job.run).catch(async (err) => {
      if (isDeploySuperseded(err)) {
        await recordRefusal(ctx, job.app, "github.deploy_skipped", `${what} wasn't deployed: ${STALE_FENCE_MESSAGE}`);
        return;
      }
      if (isQuotaExceeded(err) || (err instanceof DomainError && err.code === "content_flagged")) {
        await recordRefusal(
          ctx,
          job.app,
          isQuotaExceeded(err) ? "quota.exceeded" : "app.content_flagged",
          `${what} wasn't deployed: ${err.message}`,
          err.details,
        );
      } else if (err instanceof DomainError) {
        // A repository that can't become a release (too large, not a valid archive, a build refused), or GitHub not
        // answering: the owner sees why.
        await recordRefusal(ctx, job.app, "github.deploy_failed", `${what} wasn't deployed: ${err.message}`, {
          code: err.code,
        });
      }
      console.error(`[github-webhook] deploy of ${job.app.slug} from ${fullName} failed:`, err);
    });
  }
}
