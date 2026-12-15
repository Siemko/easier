import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import { ORPHAN_DEADLINE_MS } from "./quotas.ts";

/**
 * queued → building → deploying → succeeded, or → failed from any non-final state.
 * `deploying` means the image is built and a control-plane task is (or will be) rolling it out to Lambda or, for
 * container releases, to the app's ECS service.
 */
export type BuildStatus = "queued" | "building" | "deploying" | "succeeded" | "failed";

const IN_FLIGHT: readonly BuildStatus[] = ["queued", "building", "deploying"];

/** The container build of one dynamic release (keyed by release). */
export interface BuildRecord {
  readonly release_id: string;
  readonly app_id: string;
  readonly status: BuildStatus;
  /** CodeBuild build id. */
  readonly build_id: string;
  readonly image_uri: string;
  /** Short failure reason shown to users; never contains secret values. */
  readonly error: string;
  /** Version-qualified ARN of the Lambda version serving this release ('' until published). */
  readonly version_arn: string;
  /** Config/secrets generation baked into `version_arn`. */
  readonly version_env_gen: number;
  /** 1 when a newer deploy or a rollback ended the build. */
  readonly superseded: number;
  /** Last lines of a failed build's log, with the app's secrets redacted ('' when unavailable). */
  readonly log_tail: string;
  /** Runtime shim version the image was wrapped with ('' when the control plane didn't choose one). */
  readonly shim_version: string;
  /**
   * The build of a static site (its release's tier is `static`): the bucket key its output archive is written to
   * (unguessable, under `_staging/static-builds/`); '' for a server build.
   */
  readonly output_key: string;
  /**
   * 1 while CodeBuild accepted this (static) build but it couldn't be tracked and stopping it failed: it may still be
   * running whatever the row's status says (a newer deploy may have superseded it), so its minutes stay reserved until
   * the reconcile loop sees it end or its hard deadline passes (`ORPHAN_DEADLINE_MS`).
   */
  readonly may_still_run: number;
  /** Rollouts of this build abandoned because the function changed concurrently. */
  readonly deploy_attempts: number;
  /** Epoch ms before which a deploying build isn't rolled out again (backoff after a concurrent change). */
  readonly next_attempt_at: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly finished_at: string | null;
}

export type BuildSummary = Pick<BuildRecord, "release_id" | "status" | "error" | "created_at" | "finished_at"> & {
  readonly seq_num: number;
  readonly log_tail: string | null;
};

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(", ");

function mapBuild(row: Record<string, unknown>): BuildRecord {
  return {
    ...(row as unknown as BuildRecord),
    version_env_gen: Number(row["version_env_gen"] ?? 0),
    superseded: Number(row["superseded"] ?? 0),
    may_still_run: Number(row["may_still_run"] ?? 0),
    deploy_attempts: Number(row["deploy_attempts"] ?? 0),
    next_attempt_at: Number(row["next_attempt_at"] ?? 0),
  };
}

/** Lease fencing for failing a deploying build: only its lease holder (or nobody, once the lease lapsed) may. */
export interface LeaseFence {
  readonly owner: string;
  readonly now: number;
}

/**
 * The build of a static release, created in the transaction that creates the release (its build minutes are reserved
 * with it, see Quotas.assertCanDeploy). Its output goes to `outputKey`.
 */
export async function createStaticBuild(
  q: DbQueries,
  appId: string,
  releaseId: string,
  outputKey: string,
  limit?: { readonly ownerId: string; readonly maxInFlight?: number },
): Promise<void> {
  if (limit?.maxInFlight !== undefined) {
    // The owner's builds that are running CodeBuild now, or are about to (queued or building; a published-in-progress
    // build uses none), plus any that may still run unseen (`may_still_run`, until its deadline like `buildMinutes`). Of this app's own, the ones already
    // building are left out: this release supersedes (and stops) them when it starts. Its queued ones aren't: they
    // haven't started, so nothing is superseded yet, and a burst of deploys to one app counts together.
    const running = await q.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM release_builds b JOIN apps a ON a.id = b.app_id
       WHERE a.owner_user_id = ? AND b.output_key != '' AND (
         (b.may_still_run = 1 AND b.created_at > ?)
         OR (a.id != ? AND b.status IN ('queued', 'building'))
         OR (a.id = ? AND b.status = 'queued'))`,
      limit.ownerId,
      new Date(Date.now() - ORPHAN_DEADLINE_MS).toISOString(),
      appId,
      appId,
    );
    if (Number(running?.n ?? 0) >= limit.maxInFlight) {
      throw new DomainError(
        "too_many_builds",
        429,
        `You already have ${limit.maxInFlight} builds running. Wait for one to finish, then deploy again.`,
      );
    }
  }
  const now = new Date().toISOString();
  await q.run(
    `INSERT INTO release_builds (release_id, app_id, status, output_key, created_at, updated_at)
     VALUES (?, ?, 'queued', ?, ?, ?)`,
    releaseId,
    appId,
    outputKey,
    now,
    now,
  );
}

export class Builds {
  constructor(private readonly db: DbAdapter) {}

  async create(appId: string, releaseId: string, shimVersion = ""): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO release_builds (release_id, app_id, status, shim_version, created_at, updated_at)
       VALUES (?, ?, 'queued', ?, ?, ?)`,
      releaseId,
      appId,
      shimVersion,
      now,
      now,
    );
  }

  async get(releaseId: string, q: DbQueries = this.db): Promise<BuildRecord | null> {
    const row = await q.get<Record<string, unknown>>("SELECT * FROM release_builds WHERE release_id = ?", releaseId);
    return row ? mapBuild(row) : null;
  }

  /**
   * Whether the build is still being deployed (the release's output is being published): read through `q`, a
   * transaction's, and on Postgres locked `FOR SHARE` until it commits, so a supersession (which updates the row) waits
   * for the change this guards, or has been seen by it.
   */
  async isDeploying(q: DbQueries, releaseId: string): Promise<boolean> {
    const share = this.db.kind === "postgres" ? " FOR SHARE" : "";
    return Boolean(
      await q.get(`SELECT 1 AS ok FROM release_builds WHERE release_id = ? AND status = 'deploying'${share}`, releaseId),
    );
  }

  /**
   * Whether any build is queued, building or deploying, or may still be running in CodeBuild unseen (the reconcile
   * loop's cheap check while idle).
   */
  async anyInFlight(): Promise<boolean> {
    const row = await this.db.get<{ found: unknown }>(
      "SELECT 1 AS found FROM release_builds WHERE status IN ('queued', 'building', 'deploying') OR may_still_run = 1 LIMIT 1",
    );
    return row !== null;
  }

  /**
   * CodeBuild accepted `buildId` for the release but the build couldn't be tracked: records the id (so a later stop or
   * supersession can find it) and that it may still be running. A minimal write, tried even when `markBuilding` failed.
   */
  async markMayStillRun(releaseId: string, buildId: string): Promise<void> {
    await this.db.run(
      "UPDATE release_builds SET build_id = CASE WHEN build_id = '' THEN ? ELSE build_id END, may_still_run = 1 WHERE release_id = ?",
      buildId,
      releaseId,
    );
  }

  /** Termination of the build's CodeBuild run was confirmed (or its deadline passed): its reservation follows its status again. */
  async clearMayStillRun(releaseId: string): Promise<void> {
    await this.db.run("UPDATE release_builds SET may_still_run = 0 WHERE release_id = ? AND may_still_run = 1", releaseId);
  }

  /** Builds that may still be running in CodeBuild unseen (see `markMayStillRun`), with the CodeBuild id recorded. */
  async listMayStillRun(): Promise<BuildRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM release_builds WHERE may_still_run = 1 AND build_id != '' ORDER BY created_at",
    );
    return rows.map(mapBuild);
  }

  async listByStatus(statuses: readonly BuildStatus[]): Promise<BuildRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM release_builds WHERE status IN (${placeholders(statuses.length)}) ORDER BY created_at`,
      ...statuses,
    );
    return rows.map(mapBuild);
  }

  /** Deploying builds of releases for one runtime: Lambda (`serverless`) or ECS (`container`). */
  async listDeploying(tier: "serverless" | "container"): Promise<BuildRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT b.* FROM release_builds b JOIN releases r ON r.id = b.release_id
       WHERE b.status = 'deploying' AND ${tier === "container" ? "r.runtime_tier = 'container'" : "COALESCE(r.runtime_tier, '') != 'container'"}
       ORDER BY b.created_at`,
    );
    return rows.map(mapBuild);
  }

  /**
   * queued → building once CodeBuild accepted it; older in-flight builds of the app are superseded atomically.
   * Returns whether this build is still wanted and the CodeBuild ids of the builds it superseded (to stop them).
   */
  markBuilding(
    release: { readonly id: string; readonly app_id: string; readonly seq_num: number },
    buildId: string,
  ): Promise<{ readonly started: boolean; readonly superseded: readonly string[] }> {
    return this.db.transaction(async (tx) => {
      const { changes } = await tx.run(
        "UPDATE release_builds SET status = 'building', build_id = ?, updated_at = ? WHERE release_id = ? AND status = 'queued'",
        buildId,
        new Date().toISOString(),
        release.id,
      );
      if (changes !== 1) return { started: false, superseded: [] };
      const superseded = await this.supersedeOlder(
        tx,
        release.app_id,
        Number(release.seq_num),
        `Superseded by release #${release.seq_num}`,
      );
      return { started: true, superseded };
    });
  }

  /**
   * Fails in-flight builds of releases older than `seqNum` (the newer release wins even if it finishes first).
   * Returns their CodeBuild ids.
   */
  async supersedeOlder(q: DbQueries, appId: string, seqNum: number, reason: string): Promise<string[]> {
    const now = new Date().toISOString();
    const rows = await q.all<{ build_id: string }>(
      `UPDATE release_builds SET status = 'failed', superseded = 1, error = ?, updated_at = ?, finished_at = ?
       WHERE app_id = ? AND status IN (${placeholders(IN_FLIGHT.length)})
         AND release_id IN (SELECT id FROM releases WHERE app_id = ? AND seq_num < ?)
       RETURNING build_id`,
      reason,
      now,
      now,
      appId,
      ...IN_FLIGHT,
      appId,
      seqNum,
    );
    return rows.map((r) => r.build_id).filter(Boolean);
  }

  /** Fails every in-flight build of the app (an explicit rollback decides what is live). Returns their CodeBuild ids. */
  async supersedeAll(appId: string, reason: string): Promise<string[]> {
    const now = new Date().toISOString();
    const rows = await this.db.all<{ build_id: string }>(
      `UPDATE release_builds SET status = 'failed', superseded = 1, error = ?, updated_at = ?, finished_at = ?
       WHERE app_id = ? AND status IN (${placeholders(IN_FLIGHT.length)})
       RETURNING build_id`,
      reason,
      now,
      now,
      appId,
      ...IN_FLIGHT,
    );
    return rows.map((r) => r.build_id).filter(Boolean);
  }

  /** building → deploying. Only the caller whose UPDATE matched owns the transition. */
  async markImageReady(releaseId: string, imageUri: string): Promise<boolean> {
    const now = new Date().toISOString();
    const { changes } = await this.db.run(
      "UPDATE release_builds SET status = 'deploying', image_uri = ?, updated_at = ?, built_at = ? WHERE release_id = ? AND status = 'building'",
      imageUri,
      now,
      now,
      releaseId,
    );
    return changes === 1;
  }

  /** Records an abandoned rollout attempt of a deploying build and when to try again. */
  async markDeployRetry(releaseId: string, attempts: number, nextAttemptAt: number): Promise<void> {
    await this.db.run(
      "UPDATE release_builds SET deploy_attempts = ?, next_attempt_at = ? WHERE release_id = ? AND status = 'deploying'",
      attempts,
      nextAttemptAt,
      releaseId,
    );
  }

  /** deploying → succeeded with the version now serving the release, inside the caller's activation transaction. */
  async markSucceeded(q: DbQueries, releaseId: string, versionArn: string, envGen: number): Promise<boolean> {
    const now = new Date().toISOString();
    const { changes } = await q.run(
      `UPDATE release_builds SET status = 'succeeded', version_arn = ?, version_env_gen = ?, updated_at = ?, finished_at = ?
       WHERE release_id = ? AND status = 'deploying'`,
      versionArn,
      envGen,
      now,
      now,
      releaseId,
    );
    return changes === 1;
  }

  /** Records a re-published version of a live release (new config/secrets, or a rollback without a version). */
  async setVersion(q: DbQueries, releaseId: string, versionArn: string, envGen: number): Promise<void> {
    await q.run(
      "UPDATE release_builds SET version_arn = ?, version_env_gen = ?, updated_at = ? WHERE release_id = ?",
      versionArn,
      envGen,
      new Date().toISOString(),
      releaseId,
    );
  }

  /**
   * Fails the build if it is still in `from`; true for exactly one caller, which then reports the failure. A deploying
   * build is never failed while someone other than `fence.owner` holds a live lease on the app's runtime (its Lambda
   * function or its ECS service).
   */
  async markFailed(
    releaseId: string,
    from: readonly BuildStatus[],
    reason: string,
    fence: LeaseFence = { owner: "", now: Date.now() },
    logTail = "",
  ): Promise<boolean> {
    const now = new Date().toISOString();
    const { changes } = await this.db.run(
      `UPDATE release_builds SET status = 'failed', error = ?, log_tail = ?, updated_at = ?, finished_at = ?
       WHERE release_id = ? AND status IN (${placeholders(from.length)})
         AND (status != 'deploying' OR (
           NOT EXISTS (
             SELECT 1 FROM lambda_functions f
             WHERE f.app_id = release_builds.app_id AND f.lease_until >= ? AND f.lease_owner != ?)
           AND NOT EXISTS (
             SELECT 1 FROM container_services c
             WHERE c.app_id = release_builds.app_id AND c.lease_until >= ? AND c.lease_owner != ?)))`,
      reason.slice(0, 500),
      logTail,
      now,
      now,
      releaseId,
      ...from,
      fence.now,
      fence.owner,
      fence.now,
      fence.owner,
    );
    return changes === 1;
  }

  /**
   * Builds queued/building since before `cutoff`, or deploying to Lambda since before `cutoff`. Container rollouts
   * have their own deadlines (and may wait for the op ahead of them), see container-runtime.ts.
   */
  async stuck(cutoff: string): Promise<BuildRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM release_builds
       WHERE (status IN ('queued', 'building') AND created_at < ?)
          OR (status = 'deploying' AND updated_at < ?
              AND release_id NOT IN (SELECT id FROM releases WHERE runtime_tier = 'container'))`,
      cutoff,
      cutoff,
    );
    return rows.map(mapBuild);
  }

  /**
   * The build of the app's latest release, or null when that release needed none (e.g. static) or its build was
   * deliberately ended by a newer deploy or a rollback.
   */
  async latestForApp(appId: string): Promise<BuildSummary | null> {
    const row = await this.db.get<BuildSummary & { readonly has_build: string | null; readonly superseded: unknown }>(
      `SELECT r.id AS release_id, r.seq_num, b.release_id AS has_build, b.status, b.error, b.superseded,
              b.log_tail, b.created_at, b.finished_at
       FROM releases r LEFT JOIN release_builds b ON b.release_id = r.id
       WHERE r.app_id = ? ORDER BY r.seq_num DESC LIMIT 1`,
      appId,
    );
    if (!row?.has_build || Number(row.superseded) === 1) return null;
    const { has_build: _, superseded: __, ...summary } = row;
    return { ...summary, seq_num: Number(summary.seq_num), log_tail: summary.log_tail || null };
  }
}
