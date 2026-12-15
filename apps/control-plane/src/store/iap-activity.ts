import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import { compareAppIds } from "./deploy-fence.ts";

/** An IAP task that registered with the control plane (docs/design/4b-ecs-efs.md §6.4). */
export interface IapMemberRecord {
  readonly task_arn: string;
  readonly env_id: string;
  readonly registered_at: number;
  readonly last_seq: number;
  /** 0 until its first report. */
  readonly last_report_at: number;
  /** When it said `bye` (0: never). With requests still in flight it stays a member until ECS reports it STOPPED. */
  readonly bye_at: number;
  /** 0 while it is a member. */
  readonly retired_at: number;
  readonly retired_reason: string;
  /** When the control plane last asked ECS about this member (silent, or not verified yet). */
  readonly checked_at: number;
  /**
   * 1 once ECS confirmed it's a running task of the environment's IAP service; 0 while its lookup failed
   * (`verify_error`). An unverified member blocks every sleep of its environment.
   */
  readonly verified: number;
  readonly verify_error: string;
  /** Reports it sent after it was retired, and the last one's time: a live IAP outside the membership. */
  readonly retired_reports: number;
  readonly last_retired_report_at: number;
  /** The wake protocol version its latest report declared (0: it can't wake a sleeping app). */
  readonly wake_version: number;
}

export const REQUEST_CLASSES = ["browser", "api", "webhook", "cron"] as const;
export type RequestClass = (typeof REQUEST_CLASSES)[number];

/** One app's line of a member's latest report. */
export interface IapActivityRecord {
  readonly task_arn: string;
  readonly app_id: string;
  readonly env_id: string;
  readonly received_at: number;
  readonly last_request_at: number;
  readonly last_authenticated_request_at: number;
  readonly in_flight: number;
  /** Requests by class since the member's previous report. */
  readonly requests_browser: number;
  readonly requests_api: number;
  readonly requests_webhook: number;
  readonly requests_cron: number;
  /** The first of those requests (0 and '' when there was none). */
  readonly first_request_at: number;
  readonly first_request_class: RequestClass | "";
}

/** A report as the IAP sends it: a cumulative snapshot of the apps with a request in the last 120 minutes. */
export interface ActivityReport {
  readonly task_arn: string;
  readonly seq: number;
  readonly bye: boolean;
  /** The wake protocol version the IAP implements (0 or absent: none). */
  readonly wake?: number;
  readonly apps: Readonly<Record<string, ActivityLine>>;
}

export interface ActivityLine {
  readonly ms_since_last_request: number;
  readonly ms_since_last_authenticated_request?: number;
  readonly in_flight: number;
  /** Since the previous report. */
  readonly requests?: Readonly<Partial<Record<RequestClass, number>>>;
  readonly first_request?: { readonly class: RequestClass; readonly ms_since: number };
}

export type ReportOutcome = "ok" | "not_registered" | "retired" | "stale_seq";

/** How long a retired member is kept before it is deleted. Members are never deleted for being silent. */
const RETIRED_KEEP_MS = 24 * 3600_000;

const NUMERIC_MEMBER = [
  "registered_at",
  "last_seq",
  "last_report_at",
  "bye_at",
  "retired_at",
  "checked_at",
  "retired_reports",
  "last_retired_report_at",
  "verified",
  "wake_version",
] as const;

function mapMember(r: Record<string, unknown>): IapMemberRecord {
  const out: Record<string, unknown> = {
    task_arn: String(r["task_arn"]),
    env_id: String(r["env_id"]),
    retired_reason: String(r["retired_reason"] ?? ""),
    verify_error: String(r["verify_error"] ?? ""),
  };
  for (const k of NUMERIC_MEMBER) out[k] = Number(r[k] ?? 0);
  return out as unknown as IapMemberRecord;
}

function mapActivity(r: Record<string, unknown>): IapActivityRecord {
  const n = (k: string) => Number(r[k] ?? 0);
  return {
    task_arn: String(r["task_arn"]),
    app_id: String(r["app_id"]),
    env_id: String(r["env_id"]),
    received_at: n("received_at"),
    last_request_at: n("last_request_at"),
    last_authenticated_request_at: n("last_authenticated_request_at"),
    in_flight: n("in_flight"),
    requests_browser: n("requests_browser"),
    requests_api: n("requests_api"),
    requests_webhook: n("requests_webhook"),
    requests_cron: n("requests_cron"),
    first_request_at: n("first_request_at"),
    first_request_class: String(r["first_request_class"] ?? "") as RequestClass | "",
  };
}

/**
 * The environment's activity lock (a `runtime_capacity` row of its own, `activity:<env>`): every report's ingestion
 * and every sleep take it first, so a sleep never commits around a report it didn't see (§6.5). Call
 * prepareActivityLock outside the transaction first.
 */
export async function lockActivity(tx: DbQueries, envId: string): Promise<void> {
  await tx.run("UPDATE runtime_capacity SET version = version + 1 WHERE env_id = ?", `activity:${envId}`);
}

export async function prepareActivityLock(db: DbQueries, envId: string): Promise<void> {
  await db.run("INSERT INTO runtime_capacity (env_id) VALUES (?) ON CONFLICT (env_id) DO NOTHING", `activity:${envId}`);
}

/**
 * Runs a transaction that writes several apps' rows (an operator's quarantine of an app with its previews, an
 * account's suspension) with every environment it touches locked first, in sorted order, before any owner or app row
 * (the lock order in store/deploy-fence.ts). Without it such a walk takes `container_services` rows in the order it
 * finds the apps in while a report (taking only the environment's activity lock) takes them in its own: two rows, two
 * orders, a deadlock.
 *
 * `envsOf` reads the environments `run` will touch, outside the transaction. `run` gets the transaction with those
 * locks held and re-reads what it touches once it has the owner's row; if that needs an environment not locked (an app
 * created meanwhile), it throws `ActivityLocksMissing` (via `requireActivityLocks`): the transaction rolls back and
 * starts again with the full set.
 */
export async function withActivityLocks<T>(
  db: DbAdapter,
  envsOf: (q: DbQueries) => Promise<readonly string[]>,
  run: (tx: DbQueries, locked: ReadonlySet<string>) => Promise<T>,
): Promise<T> {
  let wanted: readonly string[] = await envsOf(db);
  for (let attempt = 0; attempt < 5; attempt++) {
    const envs = [...new Set(wanted)].sort();
    for (const envId of envs) await prepareActivityLock(db, envId);
    try {
      return await db.transaction(async (tx) => {
        for (const envId of envs) await lockActivity(tx, envId);
        return run(tx, new Set(envs));
      });
    } catch (err) {
      if (!(err instanceof ActivityLocksMissing)) throw err;
      wanted = [...envs, ...err.envIds];
    }
  }
  throw new DomainError(
    "activity_locks_contended",
    409,
    "The apps' environments kept changing while their locks were being taken; try again.",
  );
}

/** Thrown inside `withActivityLocks` when the transaction found it needs environments beyond the ones it locked. */
export class ActivityLocksMissing extends Error {
  constructor(readonly envIds: readonly string[]) {
    super("environment activity locks missing");
  }
}

/** Throws `ActivityLocksMissing` unless every environment in `envIds` is in `locked`. */
export function requireActivityLocks(locked: ReadonlySet<string>, envIds: Iterable<string>): void {
  const missing = [...envIds].filter((e) => !locked.has(e));
  if (missing.length) throw new ActivityLocksMissing(missing);
}

/** IAP membership and activity reports, the input of container apps' sleep decisions. */
export class IapActivity {
  constructor(private readonly db: DbAdapter) {}

  /**
   * Registers the IAP task (on its stream connection, before it gets any route). `verifyError` is set when ECS couldn't
   * confirm it's an IAP task of this environment (the lookup failed): it registers unverified. A retired member stays
   * retired: it said `bye`, or ECS (or an operator) ended it.
   */
  async register(envId: string, taskArn: string, now: number, verifyError = ""): Promise<void> {
    await this.db.run(
      `INSERT INTO iap_members (task_arn, env_id, registered_at, verified, verify_error) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (task_arn) DO NOTHING`,
      taskArn,
      envId,
      now,
      verifyError ? 0 : 1,
      verifyError,
    );
    if (verifyError) await this.setVerifyError(taskArn, verifyError);
    else await this.markVerified(taskArn);
    try {
      await this.prune(now);
    } catch (err) {
      console.error("[iap-activity] pruning retired IAP members failed:", err);
    }
  }

  async member(taskArn: string, q: DbQueries = this.db): Promise<IapMemberRecord | null> {
    const row = await q.get("SELECT * FROM iap_members WHERE task_arn = ?", taskArn);
    return row ? mapMember(row) : null;
  }

  /** The environment's members (not retired). */
  async members(envId: string): Promise<IapMemberRecord[]> {
    const rows = await this.db.all(
      "SELECT * FROM iap_members WHERE env_id = ? AND retired_at = 0 ORDER BY task_arn",
      envId,
    );
    return rows.map(mapMember);
  }

  /** The latest report lines of the environment's members. */
  async activity(envId: string): Promise<IapActivityRecord[]> {
    const rows = await this.db.all(
      `SELECT a.* FROM iap_activity a JOIN iap_members m ON m.task_arn = a.task_arn
       WHERE a.env_id = ? AND m.retired_at = 0`,
      envId,
    );
    return rows.map(mapActivity);
  }

  /**
   * Applies a report from a registered member of `envId` with a newer `seq`: its lines replace the previous ones (for
   * the environment's container apps only), and each app's last request times move forward. A `bye` retires the
   * member only when it reports nothing in flight; otherwise it stays (blocking sleeps) until ECS reports its task
   * STOPPED. A report from a retired member is counted on it (a live IAP outside the membership).
   */
  async report(envId: string, report: ActivityReport, now: number): Promise<ReportOutcome> {
    await prepareActivityLock(this.db, envId);
    return this.db.transaction(async (tx) => {
      await lockActivity(tx, envId);
      const { changes } = await tx.run(
        `UPDATE iap_members SET last_seq = ?, last_report_at = ?, wake_version = ?
         WHERE task_arn = ? AND env_id = ? AND retired_at = 0 AND last_seq < ?`,
        report.seq,
        now,
        report.wake ?? 0,
        report.task_arn,
        envId,
        report.seq,
      );
      if (changes !== 1) {
        const member = await this.member(report.task_arn, tx);
        if (!member || member.env_id !== envId) return "not_registered";
        if (!member.retired_at) return "stale_seq";
        await tx.run(
          `UPDATE iap_members SET retired_reports = retired_reports + 1, last_retired_report_at = ?
           WHERE task_arn = ?`,
          now,
          report.task_arn,
        );
        return "retired";
      }
      const containerApps = new Set(
        (
          await tx.all<{ app_id: string }>(
            "SELECT cs.app_id FROM container_services cs JOIN apps a ON a.id = cs.app_id WHERE a.env_id = ?",
            envId,
          )
        ).map((r) => r.app_id),
      );
      const drained = Object.values(report.apps).every((line) => line.in_flight === 0);
      await tx.run("DELETE FROM iap_activity WHERE task_arn = ?", report.task_arn);
      // In app-id order, whatever order the report lists them in: this transaction holds each `container_services` row
      // it has updated until it commits (store/deploy-fence.ts).
      for (const [appId, line] of Object.entries(report.apps).sort(([a], [b]) => compareAppIds(a, b))) {
        if (!containerApps.has(appId)) continue;
        const lastRequest = now - line.ms_since_last_request;
        const lastAuth =
          line.ms_since_last_authenticated_request === undefined ? 0 : now - line.ms_since_last_authenticated_request;
        if (!report.bye || !drained) {
          await tx.run(
            `INSERT INTO iap_activity
               (task_arn, app_id, env_id, received_at, last_request_at, last_authenticated_request_at, in_flight,
                requests_browser, requests_api, requests_webhook, requests_cron, first_request_at, first_request_class)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            report.task_arn,
            appId,
            envId,
            now,
            lastRequest,
            lastAuth,
            line.in_flight,
            ...REQUEST_CLASSES.map((c) => line.requests?.[c] ?? 0),
            line.first_request ? now - line.first_request.ms_since : 0,
            line.first_request?.class ?? "",
          );
        }
        await tx.run(
          `UPDATE container_services SET
             last_request_at = CASE WHEN last_request_at < ? THEN ? ELSE last_request_at END,
             last_authenticated_request_at =
               CASE WHEN last_authenticated_request_at < ? THEN ? ELSE last_authenticated_request_at END
           WHERE app_id = ?`,
          lastRequest,
          lastRequest,
          lastAuth,
          lastAuth,
          appId,
        );
      }
      if (report.bye) {
        if (drained) await this.retireIn(tx, report.task_arn, "bye", now);
        else await tx.run("UPDATE iap_members SET bye_at = ? WHERE task_arn = ?", now, report.task_arn);
      }
      return "ok";
    });
  }

  async markVerified(taskArn: string): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE iap_members SET verified = 1, verify_error = '' WHERE task_arn = ? AND verified = 0",
      taskArn,
    );
    return changes === 1;
  }

  /** Records why an unverified member's lookup failed (a verified member stays verified). */
  async setVerifyError(taskArn: string, error: string): Promise<void> {
    await this.db.run(
      "UPDATE iap_members SET verify_error = ? WHERE task_arn = ? AND verified = 0",
      error.slice(0, 500),
      taskArn,
    );
  }

  /** Whether a retired member of the environment reported since `since` (a live IAP outside the membership). */
  async retiredReporting(envId: string, since: number): Promise<boolean> {
    const row = await this.db.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM iap_members WHERE env_id = ? AND retired_at > 0 AND last_retired_report_at >= ?",
      envId,
      since,
    );
    return Number(row?.n ?? 0) > 0;
  }

  /** Claims the ECS check of a member (one control-plane task at a time). */
  async claimCheck(member: IapMemberRecord, now: number): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE iap_members SET checked_at = ? WHERE task_arn = ? AND checked_at = ? AND retired_at = 0",
      now,
      member.task_arn,
      member.checked_at,
    );
    return changes === 1;
  }

  async retire(taskArn: string, reason: string, now: number): Promise<boolean> {
    return this.db.transaction((tx) => this.retireIn(tx, taskArn, reason, now));
  }

  private async retireIn(tx: DbQueries, taskArn: string, reason: string, now: number): Promise<boolean> {
    const { changes } = await tx.run(
      "UPDATE iap_members SET retired_at = ?, retired_reason = ? WHERE task_arn = ? AND retired_at = 0",
      now,
      reason,
      taskArn,
    );
    await tx.run("DELETE FROM iap_activity WHERE task_arn = ?", taskArn);
    return changes === 1;
  }

  /**
   * Deletes members retired over a day ago (by `bye`, ECS, or an operator), with their report lines. A member is never
   * deleted for being silent: only ECS (or an operator) ends a membership.
   */
  async prune(now: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      const retired = "SELECT task_arn FROM iap_members WHERE retired_at > 0 AND retired_at < ?";
      await tx.run(`DELETE FROM iap_activity WHERE task_arn IN (${retired})`, now - RETIRED_KEEP_MS);
      await tx.run("DELETE FROM iap_members WHERE retired_at > 0 AND retired_at < ?", now - RETIRED_KEEP_MS);
    });
  }
}
