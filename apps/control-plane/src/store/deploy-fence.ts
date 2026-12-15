import type { DbQueries } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";

/**
 * What a deploy from GitHub claimed before it started (routes/github-webhook.ts), carried by its release
 * (`releases.deploy_fence`) and checked again in the transaction that creates the release and in the one that makes it
 * the app's live release, whichever task does it and however late (a static upload, a Lambda or ECS build finishing):
 *
 * - `github_branch`: a push to the linked branch (or the link's first deploy) claimed `seq` under link `linkId`. It holds
 *   while the app is still linked as `linkId` and no newer branch deploy was claimed under it.
 * - `github_preview`: a pull request's update recorded as `generation` for the parent app linked as `linkId`. It holds
 *   while the PR is open, `generation` is its latest event and the parent is still linked as `linkId`.
 *
 * A release whose fence no longer holds never goes live: a newer push (or PR update) replaced it, or the app was
 * unlinked or linked again.
 */
export type DeployFence =
  | { readonly kind: "github_branch"; readonly appId: string; readonly linkId: string; readonly seq: number }
  | {
      readonly kind: "github_preview";
      readonly parentAppId: string;
      readonly repo: string;
      readonly prNumber: number;
      readonly generation: number;
      readonly linkId: string;
    };

/** A release's fence as stored (`''`: none). */
export const serializeFence = (fence: DeployFence | undefined): string => (fence ? JSON.stringify(fence) : "");

function parseFence(raw: string | null | undefined): DeployFence | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DeployFence;
  } catch {
    return null;
  }
}

/** The database a fence is read from: on Postgres its rows are read `FOR SHARE` (see `fenceHolds`). */
export type FenceDialect = "sqlite" | "postgres";

/**
 * The order every transaction touching a fence takes its locks in, so none waits on another in a cycle:
 *
 *   the PR's `pr_previews` row (a preview's fence) → the app's `apps` row → the link's `github_app_links` row.
 *
 * A PR event (store/pr-previews.ts) locks its PR's row and then the preview's app row; linking (`GithubStore.setLink`)
 * updates the app's row and then the link; unlinking and claiming a branch deploy touch only the link. An activation or
 * a fenced release's creation calls `lockFenceHead` first, then locks the app's row, then reads the fence with
 * `fenceHolds`. A static build's output is published in guarded transactions (`TxGuard`: `replaceFiles`,
 * `setContentFlag`, `flagReleaseBeforePublish`) that take the guard's first lock, then the owner's row, then the app's,
 * and only then read the fence. SQLite serializes write transactions, so this only matters on Postgres.
 *
 * An environment's `app_domains` row (the app domain every hostname write holds until commit: `Apps.lockAppDomain`) comes
 * after the owner's `users` row and before the apps' rows:
 *
 *   (the PR's `pr_previews` row) → the owner's `users` row → the `app_domains` rows → the app's `apps` row.
 *
 * So creating an app (`createOrGet`, which a preview's claim calls under its PR row and the owner's row), renaming one
 * (`rename`) and releasing the name of a deleted app they take (`releaseName`) lock the owner first, whatever they
 * write, and then the domain: a rename that took the domain first would wait on the owner's row held by a claim that
 * waits on the domain. A transaction that needs several environments' domains takes them in environment id order
 * (`lockAppDomains`: the new app's and the deleted app's whose name it takes). An app domain's move
 * (`Apps.moveAppDomain`) holds the environment's activity row, then the domain's row, then the apps' rows, and never the
 * owner's.
 *
 * The container runtime's rows (`container_services`) come last, after the app's row, whatever the operation:
 *
 *   (the environment's activity and capacity rows) → the owner's `users` row → the app's `apps` row → the app's
 *   `container_services` row.
 *
 * A PR close deletes the preview under its PR row, the owner's row and the app's row, and its deletion callback then
 * stops the task (`container_services`). So every other transaction that writes both tables takes the app's row first
 * (`lockAppRow`): the completion of any op (a wake or a restore as much as a deploy: `completeInTx`), `transition` when it
 * changes the app's state, the sleep, always-on (which also takes the owner's row before the app's, after the capacity
 * row, as reserving does), `leaveTierInTx` and `stopAppInTx`. Writers of `container_services` alone (leases, retry
 * times, task-definition bookkeeping, a wake request's queueing) hold no other row, so they cannot be part of a cycle.
 *
 * That order holds per row of one kind, not only between kinds: two `container_services` rows are never held in
 * opposite orders, because a transaction that writes several apps' rows does one of two things:
 *
 * - It takes the activity locks of every environment those apps are in first, in sorted environment order, before the
 *   owner's row (`withActivityLocks`, store/iap-activity.ts): an operator's quarantine of an app with its previews
 *   (`operatorQuarantineApp`) and an account's suspension (`suspendAccount`). An activity report holds its environment's
 *   activity row the whole time it writes, so it cannot interleave with them; two such transactions queue on the
 *   first activity row they share.
 * - Or it holds nothing but its environment's activity lock and writes the rows in app-id order: the activity report
 *   (`IapActivity.report`), whatever order the IAP listed the apps in.
 *
 * The apps such a walk visits are also read in app-id order, and written in it. The activity lock is what keeps an
 * activity report from interleaving with a walk of the first kind; the sort is defence in depth, not a guarantee (the
 * database's `ORDER BY id` follows its collation, the report's JavaScript sort compares code units, and the two can
 * disagree on some ids). Without either, a report of `[preview, parent]` (the preview's row, then the parent's) and
 * the quarantine of the parent (the parent's row, then its preview's) each waited for the row the other held:
 * `deadlock detected`.
 *
 * The same holds for the `apps` rows themselves, which several transactions write in bulk:
 *
 * - An app-domain move (`AppStore.moveAppDomain`) rewrites every app of an environment. It takes that environment's
 *   activity lock first (so it queues behind, and ahead of, the two walks above), then the app domain's row, and
 *   updates the apps in app-id order. It holds no owner's row, so a transaction that writes several of one owner's
 *   apps under the owner's row alone must write them in app-id order too (or lock them in it up front): a plan
 *   downgrade clearing always-on (`BillingStore.enforceAlwaysOn`), and a parent's sharing change or deletion with its
 *   PR previews (`AppStore.lockParentAndPreviews`: the parent's row and its previews', in app-id order, before the
 *   first write). The parent's row is never locked alone first: a sharing change takes those id-ordered locks inside
 *   `AppStore.lockSharing`, right after the owner's row and before it reads the parent, so every caller of it (an
 *   approval's decision as much as `updateSharing`) gets them. Holding the parent first, with a preview whose id is
 *   below its parent's, deadlocked with a move that had updated the preview and waited for the parent.
 *
 * A rename (`Apps.rename`) locks its app's row `FOR UPDATE` after the domains' and reads whether the app is held for
 * review only then: the writers of a hold that don't take the owner's row serialize with it on this one. A content
 * flag (`Releases.setContentFlag`) updates the row (`lockAppRow`); an abuse report (`AbuseStore.createReport`) share-locks
 * it before inserting (`abuse_reports.app_id` has no foreign key) and holds nothing else while it waits. Releasing the
 * name of a deleted app (`releaseName`) then writes that holder's row after the renamed app's own: two apps' rows, in no
 * id order, which is safe only because the holder is a deleted app of the same owner and every writer of a holder takes
 * the owner's row first.
 *
 * Other single-app locks on a parent's row cannot be part of that cycle: operator clearing of a content flag
 * (`AbuseStore.clearAppContentFlag`) takes the owner's row, then the one app's row (`FOR UPDATE`), and writes that app
 * alone, never its previews, so it never holds one app's row while waiting for another's. A preview's ACL copy
 * (`AppStore.copyAclToPreview`) holds the owner's row and writes the preview alone, reading the parent without a lock.
 *
 * `lockFenceHead` takes the first row of the fence's order (a preview's PR row); `lockAppRow` the app's.
 */
export async function lockFenceHead(q: DbQueries, raw: string | null | undefined, dialect: FenceDialect): Promise<void> {
  if (dialect !== "postgres") return;
  const fence = parseFence(raw);
  if (fence?.kind !== "github_preview") return;
  await q.get(
    "SELECT 1 AS ok FROM pr_previews WHERE parent_app_id = ? AND repo = ? AND pr_number = ? FOR SHARE",
    fence.parentAppId,
    fence.repo,
    fence.prNumber,
  );
}

/** The order transactions write several apps' rows in: by id, compared as JavaScript strings (not the database's collation). */
export const compareAppIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Locks the app's `apps` row until the caller's transaction ends (a no-op update), in the order described above. */
export async function lockAppRow(q: DbQueries, appId: string): Promise<void> {
  await q.run("UPDATE apps SET release_seq = release_seq WHERE id = ?", appId);
}

/**
 * Whether the stored fence `raw` still holds, read through `q` (inside the caller's transaction, so the answer commits
 * with what it guards). A release without a fence always passes; an unreadable one never does.
 *
 * On Postgres the rows it reads are locked `FOR SHARE` until the caller commits: a claim, unlink, new link or PR event
 * that would make the fence stale waits for the activation (or the release's creation) to commit, and one that changed
 * them first makes this wait for its commit and then read the new rows. So a release never goes live on a fence that
 * stopped holding before it committed. Callers lock in the order `lockFenceHead` describes.
 */
export async function fenceHolds(q: DbQueries, raw: string | null | undefined, dialect: FenceDialect): Promise<boolean> {
  if (!raw) return true;
  const fence = parseFence(raw);
  if (!fence) return false;
  const share = dialect === "postgres" ? " FOR SHARE" : "";
  if (fence.kind === "github_branch") {
    return Boolean(
      await q.get(
        `SELECT 1 AS ok FROM github_app_links WHERE app_id = ? AND link_id = ? AND push_seq = ?${share}`,
        fence.appId,
        fence.linkId,
        fence.seq,
      ),
    );
  }
  if (fence.kind === "github_preview") {
    return Boolean(
      await q.get(
        `SELECT 1 AS ok FROM pr_previews p JOIN github_app_links l ON l.app_id = p.parent_app_id
         WHERE p.parent_app_id = ? AND p.repo = ? AND p.pr_number = ? AND p.closed_at = 0 AND p.generation = ?
           AND l.link_id = ?${share}`,
        fence.parentAppId,
        fence.repo,
        fence.prNumber,
        fence.generation,
        fence.linkId,
      ),
    );
  }
  return false;
}

/**
 * A condition a transaction makes its changes under (a static build's output: the build is still the current one and
 * its deploy fence still holds). The transaction calls `lockFirst` before taking any other lock (the preview's PR row
 * comes first in the order above, before the owner's and the app's rows), then, with the app's row locked, `holds`
 * (which reads the fence's rows). Nothing changes when `holds` answers false.
 */
export interface TxGuard {
  readonly lockFirst: (tx: DbQueries) => Promise<void>;
  readonly holds: (tx: DbQueries) => Promise<boolean>;
}

/** Why a fenced release was not created or activated, for the app's log. */
export const STALE_FENCE_MESSAGE = "a newer push or pull request update, an unlink or a new link replaced it";

/** Thrown when a fenced deploy's release is about to be created or activated and its fence no longer holds. */
export function deploySuperseded(): DomainError {
  return new DomainError("deploy_superseded", 409, `This deploy wasn't published: ${STALE_FENCE_MESSAGE}.`);
}

export const isDeploySuperseded = (err: unknown): boolean =>
  err instanceof DomainError && err.code === "deploy_superseded";
