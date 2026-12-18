import type { DbAdapter } from "./db/adapter.ts";

/**
 * Audit-log retention (docs/operations/data-retention.md): `audit_events` older than a year are deleted, a batch at a
 * time, oldest first, so the pass is cheap on a large table (an index on `created_at`) and never holds a long lock.
 * The retention period is stated in the privacy policy: change `AUDIT_RETENTION_DAYS` only together with it.
 *
 * What reads the table, and what it loses once events are gone:
 * - `GET /v1/apps/:id/logs` and the dashboard's activity: the last 200 events of an app. Nothing older than a year.
 * - The activation funnel (funnel.ts) replays sharing, state, delete and rollback events for sign-up cohorts of up to 52
 *   weeks, and a 52-week report reads events up to about 378 days back (the oldest cohort's sign-up, plus its week).
 *   That is older than the retention period: the oldest week or two of such a report can undercount, because events
 *   of the oldest cohorts' apps are already deleted. Reports of fewer weeks are unaffected.
 * - `Activation.firstRun` (a user's first share) and the container usage estimate (usage-estimate.ts: lifecycle events
 *   up to the month's end) look at one user's or one app's whole history. For an account or a container app older than
 *   a year they lose the oldest events: a first share is then missing, so a repeat share can read as a "first share"
 *   once the original event is deleted, and a container app with no lifecycle event for a year is estimated as not
 *   running before its next one.
 * - `apps.deleted_at` is its own column (backfilled once from `app.deleted` events, in the migration): no reader of it
 *   needs the event.
 * Events of an app under review (an operator's hold, a content flag or an open abuse report) stay until it is released:
 * they are the record an investigation needs.
 */
export const AUDIT_RETENTION_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AuditRetentionOptions {
  /** Events older than this many days are deleted (default 365). 0 turns retention off. */
  readonly retentionDays?: number;
  /** Rows per DELETE (default 1000). */
  readonly batch?: number;
  /** DELETEs per pass at most (default 100): a long backlog is worked off over several passes. */
  readonly maxBatches?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

/** `EASIER_AUDIT_RETENTION_DAYS`: unset is 365; "0" or "off" turns retention off (an operator's emergency brake). */
export function auditRetentionDaysFromEnv(env: Record<string, string | undefined>): number {
  const raw = env["EASIER_AUDIT_RETENTION_DAYS"]?.trim();
  if (!raw) return AUDIT_RETENTION_DAYS;
  if (raw === "off") return 0;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 0) throw new Error("EASIER_AUDIT_RETENTION_DAYS must be a whole number of days (0: off)");
  return days;
}

/** Whether an app is under review (the hold of `Apps.nameHold`): its events are kept. */
const HELD_APP = `EXISTS (
  SELECT 1 FROM apps a WHERE a.id = audit_events.app_id AND (
    a.operator_quarantined = 1 OR a.content_flagged_at > 0
    OR EXISTS (SELECT 1 FROM abuse_reports r WHERE r.app_id = a.id AND r.status = 'open')))`;

export class AuditRetention {
  private readonly retentionDays: number;
  private readonly batch: number;
  private readonly maxBatches: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(
    private readonly db: DbAdapter,
    options: AuditRetentionOptions = {},
  ) {
    this.retentionDays = options.retentionDays ?? AUDIT_RETENTION_DAYS;
    this.batch = options.batch ?? 1000;
    this.maxBatches = options.maxBatches ?? 100;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console.log;
  }

  /** The events created before this instant (epoch ms) are deleted; null when retention is off. */
  cutoff(): number | null {
    return this.retentionDays > 0 ? this.now() - this.retentionDays * DAY_MS : null;
  }

  /**
   * Deletes the expired events, at most `maxBatches` × `batch` of them. `created_at` is an ISO-8601 UTC string
   * (`toISOString`), which sorts like the time it stands for. Returns how many were deleted and whether more are left.
   */
  async prune(): Promise<{ readonly deleted: number; readonly more: boolean }> {
    const cutoff = this.cutoff();
    if (cutoff === null) return { deleted: 0, more: false };
    const before = new Date(cutoff).toISOString();
    let deleted = 0;
    for (let i = 0; i < this.maxBatches; i++) {
      // `id IN (SELECT … LIMIT)`: one bounded DELETE that both SQLite and Postgres accept.
      const { changes } = await this.db.run(
        `DELETE FROM audit_events WHERE id IN (
           SELECT id FROM audit_events WHERE created_at < ? AND NOT ${HELD_APP}
           ORDER BY created_at LIMIT ?)`,
        before,
        this.batch,
      );
      deleted += changes;
      if (changes < this.batch) {
        if (deleted > 0) this.log(`[audit-retention] deleted ${deleted} audit event(s) older than ${this.retentionDays} days`);
        return { deleted, more: false };
      }
      // Let other work in between batches (SQLite has one writer).
      await Bun.sleep(0);
    }
    this.log(`[audit-retention] deleted ${deleted} audit event(s) older than ${this.retentionDays} days; more are left for the next pass`);
    return { deleted, more: true };
  }
}
