import type { DbAdapter, DbQueries } from "../db/adapter.ts";

/**
 * Per-app state of the app's Lambda function. Every change to a function happens under the row's lease, so control
 * plane tasks never update the same function concurrently. `deployed_release_id` and `synced_env_gen` describe the
 * published version `apps.lambda_arn` points at; `env_gen` counts runtime config/secrets changes. The function is in
 * sync once that version is of the app's active release and `synced_env_gen` caught up with `env_gen`.
 */
export interface LambdaFunctionRecord {
  readonly app_id: string;
  readonly deployed_release_id: string;
  readonly env_gen: number;
  readonly synced_env_gen: number;
  readonly lease_owner: string;
  readonly lease_until: number;
  readonly sync_attempts: number;
  readonly retry_at: number;
  readonly last_error: string;
}

function mapRow(row: Record<string, unknown>): LambdaFunctionRecord {
  return {
    app_id: String(row["app_id"]),
    deployed_release_id: String(row["deployed_release_id"]),
    env_gen: Number(row["env_gen"]),
    synced_env_gen: Number(row["synced_env_gen"]),
    lease_owner: String(row["lease_owner"]),
    lease_until: Number(row["lease_until"]),
    sync_attempts: Number(row["sync_attempts"]),
    retry_at: Number(row["retry_at"]),
    last_error: String(row["last_error"]),
  };
}

export class LambdaFunctions {
  constructor(private readonly db: DbAdapter) {}

  async ensure(appId: string): Promise<void> {
    await this.db.run("INSERT INTO lambda_functions (app_id) VALUES (?) ON CONFLICT (app_id) DO NOTHING", appId);
  }

  async get(appId: string, q: DbQueries = this.db): Promise<LambdaFunctionRecord | null> {
    const row = await q.get<Record<string, unknown>>("SELECT * FROM lambda_functions WHERE app_id = ?", appId);
    return row ? mapRow(row) : null;
  }

  /** Records a runtime config/secrets change; a no-op for apps that have no function. */
  async bumpEnvGeneration(appId: string): Promise<void> {
    await this.db.run("UPDATE lambda_functions SET env_gen = env_gen + 1 WHERE app_id = ?", appId);
  }

  async acquireLease(appId: string, owner: string, now: number, leaseMs: number): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE lambda_functions SET lease_owner = ?, lease_until = ? WHERE app_id = ? AND lease_until < ?",
      owner,
      now + leaseMs,
      appId,
      now,
    );
    return changes === 1;
  }

  async renewLease(appId: string, owner: string, until: number): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE lambda_functions SET lease_until = ? WHERE app_id = ? AND lease_owner = ?",
      until,
      appId,
      owner,
    );
    return changes === 1;
  }

  async releaseLease(appId: string, owner: string): Promise<void> {
    await this.db.run(
      "UPDATE lambda_functions SET lease_owner = '', lease_until = 0 WHERE app_id = ? AND lease_owner = ?",
      appId,
      owner,
    );
  }

  /**
   * Records the version now served, if `owner` still holds the lease. `envGen` is the generation read before the
   * config/secrets were read, so changes made meanwhile keep the function marked out of sync.
   */
  async markSynced(q: DbQueries, appId: string, owner: string, releaseId: string, envGen: number): Promise<boolean> {
    const { changes } = await q.run(
      `UPDATE lambda_functions SET deployed_release_id = ?,
         synced_env_gen = CASE WHEN synced_env_gen < ? THEN ? ELSE synced_env_gen END,
         sync_attempts = 0, retry_at = 0, last_error = ''
       WHERE app_id = ? AND lease_owner = ?`,
      releaseId,
      envGen,
      envGen,
      appId,
      owner,
    );
    return changes === 1;
  }

  /**
   * What `apps.lambda_arn` serves after a rollback switched it to `releaseId`'s existing version, regardless of who
   * holds the lease: a rollout still running elsewhere targets the previous release and won't be committed.
   */
  async setServing(q: DbQueries, appId: string, releaseId: string, envGen: number): Promise<void> {
    await q.run(
      "UPDATE lambda_functions SET deployed_release_id = ?, synced_env_gen = ? WHERE app_id = ?",
      releaseId,
      envGen,
      appId,
    );
  }

  /** Whether `owner` still holds a live lease (checked right before every AWS write). */
  async holdsLease(appId: string, owner: string, now: number): Promise<boolean> {
    const row = await this.db.get<{ app_id: string }>(
      "SELECT app_id FROM lambda_functions WHERE app_id = ? AND lease_owner = ? AND lease_until >= ?",
      appId,
      owner,
      now,
    );
    return row !== null;
  }

  async markSyncFailed(appId: string, owner: string, error: string, retryAt: number): Promise<void> {
    await this.db.run(
      `UPDATE lambda_functions SET sync_attempts = sync_attempts + 1, retry_at = ?, last_error = ?
       WHERE app_id = ? AND lease_owner = ?`,
      retryAt,
      error.slice(0, 500),
      appId,
      owner,
    );
  }

  /** Apps serving a release on Lambda whose function lags behind the active release or its config/secrets. */
  async dueForSync(now: number): Promise<string[]> {
    const rows = await this.db.all<{ app_id: string }>(
      `SELECT f.app_id FROM lambda_functions f JOIN apps a ON a.id = f.app_id
       WHERE a.state != 'deleted' AND a.runtime_tier = 'serverless' AND a.lambda_arn != ''
         AND (f.deployed_release_id != a.active_release_id OR f.synced_env_gen < f.env_gen)
         AND f.retry_at <= ? AND f.lease_until < ?`,
      now,
      now,
    );
    return rows.map((r) => r.app_id);
  }
}
