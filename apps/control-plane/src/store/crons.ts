import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { makeId } from "./records.ts";

/**
 * Scheduled crons' records (cron-scheduler.ts, docs/operations/crons.md): the EventBridge schedules the control plane
 * manages (`cron_schedules`) and every cron run, scheduled or "Run now" (`cron_runs`).
 */

export type CronRunTrigger = "schedule" | "manual";
/** `missed`: nothing ran (the app couldn't start, the run came too late, it was never delivered, it was cut short). */
export type CronRunStatus = "running" | "succeeded" | "failed" | "missed";

export interface CronRunRecord {
  readonly id: string;
  readonly app_id: string;
  readonly cron_name: string;
  readonly trigger: CronRunTrigger;
  /** When the schedule fired (ms; 0 for "Run now"). */
  readonly scheduled_at: number;
  readonly started_at: number;
  /** 0 while running. */
  readonly finished_at: number;
  readonly status: CronRunStatus;
  /** The app's answer (0 when it gave none). */
  readonly http_status: number;
  readonly duration_ms: number;
  /** Why it failed or was missed, for people. */
  readonly detail: string;
  /** Who ran it ("Run now"); '' for the schedule. */
  readonly actor_email: string;
}

export type CronScheduleState = "pending" | "active" | "error";

export interface CronScheduleRecord {
  readonly schedule_name: string;
  readonly app_id: string;
  readonly cron_name: string;
  readonly expression: string;
  readonly timezone: string;
  /** The signature of the definition EventBridge has; '' when unknown (written again). */
  readonly applied: string;
  readonly state: CronScheduleState;
  readonly last_error: string;
  readonly attempts: number;
  readonly retry_at: number;
  readonly claimed_until: number;
  readonly applied_at: number;
}

function runFrom(row: Record<string, unknown>): CronRunRecord {
  return {
    id: String(row["id"]),
    app_id: String(row["app_id"]),
    cron_name: String(row["cron_name"]),
    trigger: String(row["run_trigger"]) as CronRunTrigger,
    scheduled_at: Number(row["scheduled_at"] ?? 0),
    started_at: Number(row["started_at"] ?? 0),
    finished_at: Number(row["finished_at"] ?? 0),
    status: String(row["status"]) as CronRunStatus,
    http_status: Number(row["http_status"] ?? 0),
    duration_ms: Number(row["duration_ms"] ?? 0),
    detail: String(row["detail"] ?? ""),
    actor_email: String(row["actor_email"] ?? ""),
  };
}

function scheduleFrom(row: Record<string, unknown>): CronScheduleRecord {
  return {
    schedule_name: String(row["schedule_name"]),
    app_id: String(row["app_id"]),
    cron_name: String(row["cron_name"]),
    expression: String(row["expression"] ?? ""),
    timezone: String(row["timezone"] ?? "UTC"),
    applied: String(row["applied"] ?? ""),
    state: String(row["state"] ?? "pending") as CronScheduleState,
    last_error: String(row["last_error"] ?? ""),
    attempts: Number(row["attempts"] ?? 0),
    retry_at: Number(row["retry_at"] ?? 0),
    claimed_until: Number(row["claimed_until"] ?? 0),
    applied_at: Number(row["applied_at"] ?? 0),
  };
}

/** The outcome of a finished run. */
export interface CronRunOutcome {
  readonly status: Exclude<CronRunStatus, "running">;
  readonly httpStatus?: number;
  readonly durationMs?: number;
  readonly detail?: string;
}

const MAX_DETAIL = 500;

export class CronStore {
  constructor(private readonly db: DbAdapter) {}

  // ---------------------------------------------------------------------------------------------------------------
  // Runs

  /**
   * Records a run as started; null when a run with `runKey` exists already (a scheduled time delivered again, or run
   * by another task): it isn't run twice.
   */
  async startRun(input: {
    readonly appId: string;
    readonly cronName: string;
    readonly trigger: CronRunTrigger;
    readonly runKey: string;
    readonly scheduledAt?: number;
    readonly actorEmail?: string;
    readonly now: number;
  }): Promise<string | null> {
    const id = makeId("crun");
    const { changes } = await this.db.run(
      `INSERT INTO cron_runs (id, app_id, cron_name, run_trigger, run_key, scheduled_at, started_at, status, actor_email)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?) ON CONFLICT (run_key) DO NOTHING`,
      id,
      input.appId,
      input.cronName,
      input.trigger,
      input.runKey,
      input.scheduledAt ?? 0,
      input.now,
      input.actorEmail ?? "",
    );
    return changes === 1 ? id : null;
  }

  /** Ends a running run (a run already ended, e.g. marked interrupted meanwhile, stays as it is). */
  async finishRun(id: string, outcome: CronRunOutcome, now: number): Promise<void> {
    await this.db.run(
      `UPDATE cron_runs SET status = ?, http_status = ?, duration_ms = ?, detail = ?, finished_at = ?
       WHERE id = ? AND status = 'running'`,
      outcome.status,
      outcome.httpStatus ?? 0,
      Math.max(0, Math.round(outcome.durationMs ?? 0)),
      (outcome.detail ?? "").slice(0, MAX_DETAIL),
      now,
      id,
    );
  }

  /** A run that ended before it started (missed); nothing when `runKey` was recorded already. */
  async recordMissed(input: {
    readonly appId: string;
    readonly cronName: string;
    readonly runKey: string;
    readonly scheduledAt: number;
    readonly detail: string;
    readonly now: number;
  }): Promise<boolean> {
    const { changes } = await this.db.run(
      `INSERT INTO cron_runs (id, app_id, cron_name, run_trigger, run_key, scheduled_at, started_at, finished_at, status, detail)
       VALUES (?, ?, ?, 'schedule', ?, ?, ?, ?, 'missed', ?) ON CONFLICT (run_key) DO NOTHING`,
      makeId("crun"),
      input.appId,
      input.cronName,
      input.runKey,
      input.scheduledAt,
      input.now,
      input.now,
      input.detail.slice(0, MAX_DETAIL),
    );
    return changes === 1;
  }

  async runByKey(runKey: string): Promise<CronRunRecord | null> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM cron_runs WHERE run_key = ?", runKey);
    return row ? runFrom(row) : null;
  }

  /**
   * The app's latest runs, newest first by the time each is for (a scheduled run's time, else when it started: a
   * firing delivered late sits where it was due): up to `perCron` of each cron.
   */
  async recentRuns(appId: string, perCron = 10): Promise<ReadonlyMap<string, readonly CronRunRecord[]>> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM cron_runs WHERE app_id = ?
       ORDER BY CASE WHEN scheduled_at > 0 THEN scheduled_at ELSE started_at END DESC, started_at DESC, id DESC LIMIT 500`,
      appId,
    );
    const out = new Map<string, CronRunRecord[]>();
    for (const row of rows) {
      const run = runFrom(row);
      const list = out.get(run.cron_name) ?? [];
      if (list.length < perCron) list.push(run);
      out.set(run.cron_name, list);
    }
    return out;
  }

  /**
   * The status of the cron's scheduled run before its latest ended one (the one just recorded), by scheduled time;
   * null when there's none.
   */
  async previousScheduledOutcome(appId: string, cronName: string): Promise<CronRunStatus | null> {
    const rows = await this.db.all<{ status: string }>(
      `SELECT status FROM cron_runs WHERE app_id = ? AND cron_name = ? AND run_trigger = 'schedule' AND status != 'running'
       ORDER BY scheduled_at DESC, started_at DESC LIMIT 2`,
      appId,
      cronName,
    );
    return rows[1] ? (rows[1].status as CronRunStatus) : null;
  }

  /**
   * Whether a later scheduled time of the cron was taken up before `startedBefore` (an older one delivered after it is
   * then missed; one started since is a backlog handled side by side). A later firing recorded as missed (it never
   * reached a run: the dead-letter queue, too late) ran nothing, so it takes no one's place.
   */
  async hasLaterScheduledRun(
    appId: string,
    cronName: string,
    scheduledAt: number,
    startedBefore: number,
  ): Promise<boolean> {
    return Boolean(
      await this.db.get(
        `SELECT 1 AS x FROM cron_runs WHERE app_id = ? AND cron_name = ? AND run_trigger = 'schedule' AND scheduled_at > ?
           AND started_at < ? AND status != 'missed'
         LIMIT 1`,
        appId,
        cronName,
        scheduledAt,
        startedBefore,
      ),
    );
  }

  /**
   * Runs still 'running' that started before `before` were cut short (their task stopped mid-run): they are recorded
   * as missed, and never run again (a cron may have done part of its work). Returns how many.
   */
  async markInterrupted(before: number, now: number): Promise<number> {
    const { changes } = await this.db.run(
      `UPDATE cron_runs SET status = 'missed', finished_at = ?,
         detail = 'Interrupted: the control plane stopped during the run; it was not run again.'
       WHERE status = 'running' AND started_at < ?`,
      now,
      before,
    );
    return changes;
  }

  /** Forgets runs that started before `before`. */
  async pruneRuns(before: number): Promise<number> {
    const { changes } = await this.db.run("DELETE FROM cron_runs WHERE started_at < ?", before);
    return changes;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Schedules

  /** A pull request's preview app: its crons are never scheduled (it would run its parent's jobs a second time). */
  async isPreview(appId: string): Promise<boolean> {
    return Boolean(await this.db.get("SELECT 1 AS x FROM pr_previews WHERE preview_app_id = ?", appId));
  }

  async schedules(q: DbQueries = this.db): Promise<CronScheduleRecord[]> {
    const rows = await q.all<Record<string, unknown>>("SELECT * FROM cron_schedules ORDER BY schedule_name");
    return rows.map(scheduleFrom);
  }

  async schedule(name: string): Promise<CronScheduleRecord | null> {
    const row = await this.db.get<Record<string, unknown>>(
      "SELECT * FROM cron_schedules WHERE schedule_name = ?",
      name,
    );
    return row ? scheduleFrom(row) : null;
  }

  async schedulesForApp(appId: string): Promise<CronScheduleRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM cron_schedules WHERE app_id = ? ORDER BY cron_name",
      appId,
    );
    return rows.map(scheduleFrom);
  }

  /**
   * Records a schedule the control plane is about to write (before writing it: a schedule EventBridge has is always
   * known here), or updates what it should be. What EventBridge has (`applied`) is left as it is.
   */
  async upsertDesired(input: {
    readonly scheduleName: string;
    readonly appId: string;
    readonly cronName: string;
    readonly expression: string;
    readonly timezone: string;
    readonly now: number;
  }): Promise<void> {
    await this.db.run(
      `INSERT INTO cron_schedules (schedule_name, app_id, cron_name, expression, timezone, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (schedule_name) DO UPDATE SET app_id = excluded.app_id, cron_name = excluded.cron_name,
         expression = excluded.expression, timezone = excluded.timezone`,
      input.scheduleName,
      input.appId,
      input.cronName,
      input.expression,
      input.timezone,
      input.now,
    );
  }

  /** Claims a schedule until `until`, unless another task holds it; true when this one got it. */
  async claim(name: string, until: number, now: number): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE cron_schedules SET claimed_until = ? WHERE schedule_name = ? AND claimed_until <= ?",
      until,
      name,
      now,
    );
    return changes === 1;
  }

  /** Before writing under a claim: what EventBridge has is unknown until the write is recorded. */
  async markWriting(name: string, claimedUntil: number): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE cron_schedules SET applied = '' WHERE schedule_name = ? AND claimed_until = ?",
      name,
      claimedUntil,
    );
    return changes === 1;
  }

  /** The write under this claim went through: EventBridge has `signature`. */
  async markApplied(name: string, signature: string, claimedUntil: number, now: number): Promise<void> {
    await this.db.run(
      `UPDATE cron_schedules SET applied = ?, state = 'active', last_error = '', attempts = 0, retry_at = 0,
         claimed_until = 0, applied_at = ?
       WHERE schedule_name = ? AND claimed_until = ?`,
      signature,
      now,
      name,
      claimedUntil,
    );
  }

  /** The write under this claim failed: retried after `retryAt`. */
  async markFailed(name: string, error: string, retryAt: number, claimedUntil: number): Promise<void> {
    await this.db.run(
      `UPDATE cron_schedules SET state = 'error', last_error = ?, attempts = attempts + 1, retry_at = ?, claimed_until = 0
       WHERE schedule_name = ? AND claimed_until = ?`,
      error.slice(0, MAX_DETAIL),
      retryAt,
      name,
      claimedUntil,
    );
  }

  /**
   * Claims a schedule no record knows (the hourly check found it in EventBridge), so that deleting it is serialized
   * with a pass creating it: records a placeholder (no app, no cron) held until `until`. False when a record exists
   * (it's known now) or another task holds the name. While it's held, a pass recording the cron updates the row but
   * can't claim it, so it can't write the schedule or mark it applied.
   */
  async claimUnknown(name: string, until: number, now: number): Promise<boolean> {
    const { changes } = await this.db.run(
      `INSERT INTO cron_schedules (schedule_name, app_id, cron_name, claimed_until, created_at)
       VALUES (?, '', '', ?, ?) ON CONFLICT (schedule_name) DO NOTHING`,
      name,
      until,
      now,
    );
    return changes === 1;
  }

  /**
   * Ends a `claimUnknown` claim: the placeholder goes; a row a pass recorded meanwhile stays, unclaimed and with what
   * EventBridge has unknown (written again on the next pass).
   */
  async releaseUnknown(name: string, claimedUntil: number): Promise<void> {
    await this.db.run(
      "DELETE FROM cron_schedules WHERE schedule_name = ? AND claimed_until = ? AND app_id = ''",
      name,
      claimedUntil,
    );
    await this.db.run(
      "UPDATE cron_schedules SET applied = '', claimed_until = 0 WHERE schedule_name = ? AND claimed_until = ?",
      name,
      claimedUntil,
    );
  }

  /** The schedule is gone from EventBridge (deleted under this claim): so is its record. */
  async remove(name: string, claimedUntil: number): Promise<void> {
    await this.db.run("DELETE FROM cron_schedules WHERE schedule_name = ? AND claimed_until = ?", name, claimedUntil);
  }

  /** EventBridge doesn't have it (anymore): written again on the next pass. */
  async forgetApplied(name: string): Promise<void> {
    await this.db.run(
      "UPDATE cron_schedules SET applied = '', state = 'pending', retry_at = 0 WHERE schedule_name = ?",
      name,
    );
  }
}
