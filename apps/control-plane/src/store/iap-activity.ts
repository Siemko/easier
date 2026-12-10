import type { DbAdapter, DbQueries } from "../db/adapter.ts";

/** An IAP task that registered with the control plane (docs/design/4b-ecs-efs.md §6.4). */
export interface IapMemberRecord {
  readonly task_arn: string;
  readonly env_id: string;
  readonly registered_at: number;
  readonly last_seq: number;
  /** 0 until its first report. */
  readonly last_report_at: number;
  /** 0 while it is a member. */
  readonly retired_at: number;
  readonly retired_reason: string;
  /** When the control plane last asked ECS whether this silent member's task still runs. */
  readonly checked_at: number;
}

/** One app's line of a member's latest report. */
export interface IapActivityRecord {
  readonly task_arn: string;
  readonly app_id: string;
  readonly env_id: string;
  readonly received_at: number;
  readonly last_request_at: number;
  readonly last_authenticated_request_at: number;
  readonly in_flight: number;
}

/** A report as the IAP sends it: a cumulative snapshot of the apps with a request in the last 120 minutes. */
export interface ActivityReport {
  readonly task_arn: string;
  readonly seq: number;
  readonly bye: boolean;
  readonly apps: Readonly<
    Record<
      string,
      {
        readonly ms_since_last_request: number;
        readonly ms_since_last_authenticated_request?: number;
        readonly in_flight: number;
      }
    >
  >;
}

export type ReportOutcome = "ok" | "not_registered" | "retired" | "stale_seq";

/** How long a retired member, or one silent this long, is kept before it is deleted. */
const RETIRED_KEEP_MS = 24 * 3600_000;
const SILENT_KEEP_MS = 7 * 24 * 3600_000;

function mapMember(r: Record<string, unknown>): IapMemberRecord {
  return {
    task_arn: String(r["task_arn"]),
    env_id: String(r["env_id"]),
    registered_at: Number(r["registered_at"] ?? 0),
    last_seq: Number(r["last_seq"] ?? 0),
    last_report_at: Number(r["last_report_at"] ?? 0),
    retired_at: Number(r["retired_at"] ?? 0),
    retired_reason: String(r["retired_reason"] ?? ""),
    checked_at: Number(r["checked_at"] ?? 0),
  };
}

function mapActivity(r: Record<string, unknown>): IapActivityRecord {
  return {
    task_arn: String(r["task_arn"]),
    app_id: String(r["app_id"]),
    env_id: String(r["env_id"]),
    received_at: Number(r["received_at"] ?? 0),
    last_request_at: Number(r["last_request_at"] ?? 0),
    last_authenticated_request_at: Number(r["last_authenticated_request_at"] ?? 0),
    in_flight: Number(r["in_flight"] ?? 0),
  };
}

/** IAP membership and activity reports, the input of container apps' sleep decisions. */
export class IapActivity {
  constructor(private readonly db: DbAdapter) {}

  /**
   * Registers the IAP task (on its stream connection, before it gets any route). A retired member stays retired: it
   * said `bye` or ECS reported its task STOPPED, and it doesn't come back.
   */
  async register(envId: string, taskArn: string, now: number): Promise<void> {
    await this.db.run(
      `INSERT INTO iap_members (task_arn, env_id, registered_at) VALUES (?, ?, ?)
       ON CONFLICT (task_arn) DO NOTHING`,
      taskArn,
      envId,
      now,
    );
    await this.prune(now);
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
   * Applies a report from a registered member with a newer `seq`: its lines replace the previous ones (for the
   * environment's container apps only), and each app's last request times move forward. A `bye` retires the member.
   */
  async report(envId: string, report: ActivityReport, now: number): Promise<ReportOutcome> {
    return this.db.transaction(async (tx) => {
      const { changes } = await tx.run(
        `UPDATE iap_members SET last_seq = ?, last_report_at = ?
         WHERE task_arn = ? AND env_id = ? AND retired_at = 0 AND last_seq < ?`,
        report.seq,
        now,
        report.task_arn,
        envId,
        report.seq,
      );
      if (changes !== 1) {
        const member = await this.member(report.task_arn, tx);
        if (!member || member.env_id !== envId) return "not_registered";
        return member.retired_at ? "retired" : "stale_seq";
      }
      const containerApps = new Set(
        (
          await tx.all<{ app_id: string }>(
            "SELECT cs.app_id FROM container_services cs JOIN apps a ON a.id = cs.app_id WHERE a.env_id = ?",
            envId,
          )
        ).map((r) => r.app_id),
      );
      await tx.run("DELETE FROM iap_activity WHERE task_arn = ?", report.task_arn);
      for (const [appId, line] of Object.entries(report.apps)) {
        if (!containerApps.has(appId)) continue;
        const lastRequest = now - line.ms_since_last_request;
        const lastAuth =
          line.ms_since_last_authenticated_request === undefined ? 0 : now - line.ms_since_last_authenticated_request;
        if (!report.bye) {
          await tx.run(
            `INSERT INTO iap_activity
               (task_arn, app_id, env_id, received_at, last_request_at, last_authenticated_request_at, in_flight)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            report.task_arn,
            appId,
            envId,
            now,
            lastRequest,
            lastAuth,
            line.in_flight,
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
      if (report.bye) await this.retireIn(tx, report.task_arn, "bye", now);
      return "ok";
    });
  }

  /** Claims the ECS check of a silent member (one control-plane task at a time, at most once per `everyMs`). */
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

  /** Deletes members retired a day ago, and any silent for a week (with their report lines). */
  async prune(now: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      const stale = `(retired_at > 0 AND retired_at < ?)
        OR (CASE WHEN last_report_at > registered_at THEN last_report_at ELSE registered_at END) < ?`;
      const args = [now - RETIRED_KEEP_MS, now - SILENT_KEEP_MS];
      await tx.run(
        `DELETE FROM iap_activity WHERE task_arn IN (SELECT task_arn FROM iap_members WHERE ${stale})`,
        ...args,
      );
      await tx.run(`DELETE FROM iap_members WHERE ${stale}`, ...args);
    });
  }
}
