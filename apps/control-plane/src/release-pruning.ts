import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { KEPT_RELEASES, UNPUBLISHED_GRACE_MS } from "./store/releases.ts";
import type { ControlPlaneStore, ReleaseRecord } from "./store/index.ts";

/**
 * Where releases' files are kept besides the control plane's local storage: the bucket the deploy pipeline uploads
 * static releases to (`apps/<app>/static/<release>/…`; server releases under `releases/` without a build runtime).
 */
export interface ReleaseArtifacts {
  /** Removes every object under `prefix`. */
  removePrefix(prefix: string): Promise<void>;
  /** Total size of the objects under `prefix`. */
  prefixBytes(prefix: string): Promise<number>;
  /** Whether any object is under `prefix` (empty ones included). */
  hasObjects(prefix: string): Promise<boolean>;
}

/**
 * The data bucket's release artifacts with a client of their own. For scripts outside the control-plane package
 * (scripts/ops), which can't resolve its dependencies in the production image.
 */
export function bucketReleaseArtifacts(bucket: string, region = process.env["AWS_REGION"] ?? "eu-west-1"): ReleaseArtifacts {
  return s3ReleaseArtifacts(new S3Client({ region }), bucket);
}

export function s3ReleaseArtifacts(s3: Pick<S3Client, "send">, bucket: string): ReleaseArtifacts {
  const list = async function* (prefix: string) {
    let token: string | undefined;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
      yield page.Contents ?? [];
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  };
  return {
    async removePrefix(prefix) {
      for await (const objects of list(prefix)) {
        const keys = objects.flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
        if (keys.length === 0) continue;
        const res = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }));
        if (res.Errors?.length) throw new Error(`S3 refused to delete ${res.Errors.length} object(s) under ${prefix}`);
      }
    },
    async prefixBytes(prefix) {
      let bytes = 0;
      for await (const objects of list(prefix)) for (const o of objects) bytes += o.Size ?? 0;
      return bytes;
    },
    async hasObjects(prefix) {
      for await (const objects of list(prefix)) if (objects.some((o) => o.Key)) return true;
      return false;
    },
  };
}

/** The object prefixes of a release (one of them, depending on its tier). */
function prefixes(release: Pick<ReleaseRecord, "id" | "app_id">): string[] {
  return ["static", "releases"].map((kind) => `apps/${release.app_id}/${kind}/${release.id}/`);
}

function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    bytes += entry.isDirectory() ? dirBytes(full) : statSync(full).size;
  }
  return bytes;
}

export interface PruneResult {
  /** Releases pruned now (no longer offered for rollback). */
  readonly pruned: number;
  /** Pruned releases whose artifacts were removed now (they no longer count as storage). */
  readonly removed: number;
  /** Pruned releases whose artifacts couldn't be removed (retried at the next pass). */
  readonly failed: number;
}

/**
 * Release pruning: each app keeps its last `KEPT_RELEASES` releases (the live one always among them, and any a build,
 * the Lambda function or the ECS service still uses); a deleted app keeps none. A pruned release can't be rolled back
 * to; its files are removed from the bucket and the control plane's storage, and from then on it no longer counts
 * toward the owner's storage quota. Not removed (they aren't counted either): server releases' container images in
 * ECR and their Lambda versions, and build sources (the data bucket expires `_staging/` after a day).
 *
 * Runs after every deploy and app deletion (best effort: a failure is logged and retried at the app's next pass), and
 * for every app from scripts/ops/releases.ts.
 */
export class ReleasePruner {
  constructor(
    private readonly store: ControlPlaneStore,
    private readonly artifacts: ReleaseArtifacts | null,
    private readonly log: (line: string) => void = (line) => console.warn(line),
  ) {}

  async pruneApp(appId: string, now = Date.now()): Promise<PruneResult> {
    const marked = await this.store.releases.markPruned(appId, now);
    if (!marked) return { pruned: 0, removed: 0, failed: 0 };
    const { app, pruned, pending } = marked;
    if (pruned.length > 0) {
      const seqs = pruned.map((r) => Number(r.seq_num)).sort((a, b) => a - b);
      await this.store.audit.record(
        app.id,
        "system",
        "system",
        "app.releases.pruned",
        app.state === "deleted"
          ? `Removed ${pruned.length} release(s) of the deleted app (#${seqs.join(", #")})`
          : `Removed ${pruned.length} old release(s) (#${seqs.join(", #")}): each app keeps its last ${KEPT_RELEASES}`,
        { release_ids: pruned.map((r) => r.id), seq_nums: seqs },
      );
    }
    let removed = 0;
    let failed = 0;
    for (const release of pending) {
      // Files may still be arriving (an upload in flight): removed once it settled, so none outlives the cleanup.
      if (release.upload === "uploading" && now - Date.parse(release.created_at) < UNPUBLISHED_GRACE_MS) continue;
      try {
        for (const prefix of prefixes(release)) await this.artifacts?.removePrefix(prefix);
        for (const tier of ["static", "serverless"] as const) {
          rmSync(this.store.releases.dir(release.app_id, { id: release.id, runtime_tier: tier }), {
            recursive: true,
            force: true,
          });
        }
        await this.store.releases.markArtifactsRemoved(release.id, now);
        removed++;
      } catch (err) {
        failed++;
        this.log(`[releases] removing the files of pruned release ${release.id} (${app.slug}) failed: ${String(err)}`);
      }
    }
    // Defence in depth against a write that landed after its files were removed (an aborted PUT S3 completed anyway):
    // once the upload window has passed, the prefix is listed again. Files found count as storage again until they're
    // removed; an empty prefix (no object listed, not even an empty one) is final.
    for (const release of await this.store.releases.unverifiedRemovals(app.id)) {
      if (now - Date.parse(release.created_at) < UNPUBLISHED_GRACE_MS) continue;
      try {
        if (await this.objectsUnder(release)) {
          await this.store.releases.markArtifactsPresent(release.id);
          for (const prefix of prefixes(release)) await this.artifacts?.removePrefix(prefix);
          await this.store.releases.markArtifactsRemoved(release.id, now);
          removed++;
          this.log(`[releases] files written after the cleanup of release ${release.id} (${app.slug}) were removed`);
        }
        if (!(await this.objectsUnder(release))) await this.store.releases.markArtifactsVerified(release.id, now);
      } catch (err) {
        failed++;
        this.log(`[releases] checking the removed files of release ${release.id} (${app.slug}) failed: ${String(err)}`);
      }
    }
    return { pruned: pruned.length, removed, failed };
  }

  private async objectsUnder(release: ReleaseRecord): Promise<boolean> {
    if (this.artifacts) for (const prefix of prefixes(release)) if (await this.artifacts.hasObjects(prefix)) return true;
    return false;
  }

  /** `pruneApp` in the background: never fails or delays the caller. */
  pruneLater(appId: string): void {
    void this.pruneApp(appId).catch((err) => this.log(`[releases] pruning ${appId} failed: ${String(err)}`));
  }

  /**
   * Every app with something to do: more than `KEPT_RELEASES` kept releases, a deleted app's releases with files,
   * unfinished removals, unpublished releases past their hour (a deploy that never finished, an upload cut off), and
   * removed releases whose prefix is to be checked again for late writes.
   */
  async pruneAll(now = Date.now()): Promise<PruneResult & { readonly apps: number }> {
    const expired = new Date(now - UNPUBLISHED_GRACE_MS).toISOString();
    const rows = await this.store.db.all<{ app_id: string }>(
      `SELECT a.id AS app_id FROM apps a
       WHERE (a.state = 'deleted' AND EXISTS (
                SELECT 1 FROM releases r WHERE r.app_id = a.id AND r.artifacts_removed_at = 0))
          OR (SELECT COUNT(*) FROM releases r WHERE r.app_id = a.id AND r.pruned_at = 0) > ?
          OR EXISTS (
                SELECT 1 FROM releases r WHERE r.app_id = a.id AND (
                  (r.pruned_at > 0 AND r.artifacts_removed_at = 0)
                  OR (r.pruned_at = 0 AND r.activated_at IS NULL AND r.created_at < ?)
                  OR (r.artifacts_removed_at > 0 AND r.artifacts_verified_at = 0 AND r.upload != ''
                      AND r.created_at < ?)))
       ORDER BY a.id`,
      KEPT_RELEASES,
      expired,
      expired,
    );
    const total = { pruned: 0, removed: 0, failed: 0 };
    for (const { app_id } of rows) {
      const res = await this.pruneApp(app_id, now);
      total.pruned += res.pruned;
      total.removed += res.removed;
      total.failed += res.failed;
    }
    return { ...total, apps: rows.length };
  }

  /**
   * Records the size of releases from before sizes were recorded (`bytes` -1): their objects in the bucket, else their
   * files in the control plane's storage. Releases found in neither stay unknown (they count 0).
   */
  async backfillBytes(): Promise<{ readonly measured: number; readonly unknown: number }> {
    const rows = await this.store.db.all<ReleaseRecord>(
      "SELECT * FROM releases WHERE bytes < 0 AND artifacts_removed_at = 0 ORDER BY app_id, seq_num",
    );
    let measured = 0;
    for (const release of rows) {
      let bytes = 0;
      if (this.artifacts) for (const prefix of prefixes(release)) bytes += await this.artifacts.prefixBytes(prefix);
      if (bytes === 0) {
        for (const tier of ["static", "serverless"] as const) {
          bytes += dirBytes(this.store.releases.dir(release.app_id, { id: release.id, runtime_tier: tier }));
        }
      }
      if (bytes > 0) {
        await this.store.db.run("UPDATE releases SET bytes = ? WHERE id = ? AND bytes < 0", bytes, release.id);
        measured++;
      }
    }
    return { measured, unknown: rows.length - measured };
  }
}

/**
 * The background pass: every hour (first after 5 minutes), `pruneAll` in this control-plane task, so removals that
 * failed are retried and deleted apps' files go even if nothing is deployed again (every task runs it; it's
 * idempotent). Returns a stop function.
 */
export function startReleaseSweep(pruner: ReleasePruner, intervalMs = 60 * 60_000, log = console.warn): () => void {
  const run = () => void pruner.pruneAll().catch((err) => log(`[releases] the pruning pass failed: ${String(err)}`));
  const first = setTimeout(run, Math.min(intervalMs, 5 * 60_000));
  const timer = setInterval(run, intervalMs);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
