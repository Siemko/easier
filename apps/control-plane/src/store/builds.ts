import type { DbAdapter, DbQueries } from "../db/adapter.ts";

/**
 * queued → building → deploying → succeeded, or → failed from any non-final state.
 * `deploying` means the image is built and a control-plane task is (or will be) rolling it out to Lambda.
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
  readonly created_at: string;
  readonly updated_at: string;
  readonly finished_at: string | null;
}

export type BuildSummary = Pick<BuildRecord, "release_id" | "status" | "error" | "created_at" | "finished_at"> & {
  readonly seq_num: number;
};

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(", ");

export class Builds {
  constructor(private readonly db: DbAdapter) {}

  async create(appId: string, releaseId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(
      "INSERT INTO release_builds (release_id, app_id, status, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?)",
      releaseId,
      appId,
      now,
      now,
    );
  }

  get(releaseId: string): Promise<BuildRecord | null> {
    return this.db.get<BuildRecord>("SELECT * FROM release_builds WHERE release_id = ?", releaseId);
  }

  listByStatus(statuses: readonly BuildStatus[]): Promise<BuildRecord[]> {
    return this.db.all<BuildRecord>(
      `SELECT * FROM release_builds WHERE status IN (${placeholders(statuses.length)}) ORDER BY created_at`,
      ...statuses,
    );
  }

  /** queued → building once CodeBuild accepted it; older in-flight builds of the app are superseded atomically. */
  markBuilding(release: { readonly id: string; readonly app_id: string; readonly seq_num: number }, buildId: string) {
    return this.db.transaction(async (tx) => {
      const { changes } = await tx.run(
        "UPDATE release_builds SET status = 'building', build_id = ?, updated_at = ? WHERE release_id = ? AND status = 'queued'",
        buildId,
        new Date().toISOString(),
        release.id,
      );
      if (changes === 1) {
        await this.supersedeOlder(
          tx,
          release.app_id,
          Number(release.seq_num),
          `Superseded by release #${release.seq_num}`,
        );
      }
      return changes === 1;
    });
  }

  /** Fails in-flight builds of releases older than `seqNum`: the newer release wins even if it finishes first. */
  async supersedeOlder(q: DbQueries, appId: string, seqNum: number, reason: string): Promise<void> {
    const now = new Date().toISOString();
    await q.run(
      `UPDATE release_builds SET status = 'failed', error = ?, updated_at = ?, finished_at = ?
       WHERE app_id = ? AND status IN (${placeholders(IN_FLIGHT.length)})
         AND release_id IN (SELECT id FROM releases WHERE app_id = ? AND seq_num < ?)`,
      reason,
      now,
      now,
      appId,
      ...IN_FLIGHT,
      appId,
      seqNum,
    );
  }

  /** Fails every in-flight build of the app (an explicit rollback decides what is live). */
  async supersedeAll(appId: string, reason: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(
      `UPDATE release_builds SET status = 'failed', error = ?, updated_at = ?, finished_at = ?
       WHERE app_id = ? AND status IN (${placeholders(IN_FLIGHT.length)})`,
      reason,
      now,
      now,
      appId,
      ...IN_FLIGHT,
    );
  }

  /** building → deploying. Only the caller whose UPDATE matched owns the transition. */
  async markImageReady(releaseId: string, imageUri: string): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE release_builds SET status = 'deploying', image_uri = ?, updated_at = ? WHERE release_id = ? AND status = 'building'",
      imageUri,
      new Date().toISOString(),
      releaseId,
    );
    return changes === 1;
  }

  /** deploying → succeeded, inside the caller's activation transaction. */
  async markSucceeded(q: DbQueries, releaseId: string): Promise<boolean> {
    const now = new Date().toISOString();
    const { changes } = await q.run(
      "UPDATE release_builds SET status = 'succeeded', updated_at = ?, finished_at = ? WHERE release_id = ? AND status = 'deploying'",
      now,
      now,
      releaseId,
    );
    return changes === 1;
  }

  /** Fails the build if it is still in `from`; true for exactly one caller, which then reports the failure. */
  async markFailed(releaseId: string, from: readonly BuildStatus[], reason: string): Promise<boolean> {
    const now = new Date().toISOString();
    const { changes } = await this.db.run(
      `UPDATE release_builds SET status = 'failed', error = ?, updated_at = ?, finished_at = ?
       WHERE release_id = ? AND status IN (${placeholders(from.length)})`,
      reason.slice(0, 500),
      now,
      now,
      releaseId,
      ...from,
    );
    return changes === 1;
  }

  /** Builds queued/building since before `cutoff`, or deploying since before `cutoff`. */
  stuck(cutoff: string): Promise<BuildRecord[]> {
    return this.db.all<BuildRecord>(
      `SELECT * FROM release_builds
       WHERE (status IN ('queued', 'building') AND created_at < ?) OR (status = 'deploying' AND updated_at < ?)`,
      cutoff,
      cutoff,
    );
  }

  /** The build of the app's latest release, or null when that release needed none (e.g. static). */
  async latestForApp(appId: string): Promise<BuildSummary | null> {
    const row = await this.db.get<BuildSummary & { readonly has_build: string | null }>(
      `SELECT r.id AS release_id, r.seq_num, b.release_id AS has_build, b.status, b.error, b.created_at, b.finished_at
       FROM releases r LEFT JOIN release_builds b ON b.release_id = r.id
       WHERE r.app_id = ? ORDER BY r.seq_num DESC LIMIT 1`,
      appId,
    );
    if (!row?.has_build) return null;
    const { has_build: _, ...summary } = row;
    return { ...summary, seq_num: Number(summary.seq_num) };
  }
}
