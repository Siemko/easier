import { createHash } from "node:crypto";
import type { Visibility } from "@easier/schema";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import {
  contentFlaggedError,
  evaluatePublicSharingEligibility,
  isPublicLikeVisibility,
  publicSharingGuardrailReason,
  publicSharingRefusedError,
  type PublicSharingEligibility,
} from "../guardrails.ts";
import { isOperator } from "../operators.ts";
import { appendOutboxEvent } from "../sse.ts";
import type { AuditLog } from "./audit.ts";
import { lockAppRow, type TxGuard } from "./deploy-fence.ts";
import { listEnvIds } from "./dataplane.ts";
import { requireActivityLocks, withActivityLocks } from "./iap-activity.ts";
import { pendingFlaggedRelease } from "./releases.ts";
import type { Quotas } from "./quotas.ts";
import {
  makeId,
  mapAbuseReportRow,
  mapAppRow,
  type AbuseReportReason,
  type AbuseReportRecord,
  type AbuseReportSource,
  type AbuseReportStatus,
  type AppRecord,
  type UserRecord,
} from "./records.ts";

const REVIEW_REAPPLY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const REPORT_WINDOW_MS = 60 * 60 * 1000;
const MAX_REPORTS_PER_IP_PER_HOUR = 10;
const MAX_REPORTS_PER_IP_APP_PER_HOUR = 5;
const MAX_USER_REPORT_EMAILS_PER_HOUR = 30;

export interface PendingReviewRecord {
  readonly user_id: string;
  readonly email: string;
  readonly display_name: string;
  readonly org_domain: string;
  readonly plan: string;
  readonly created_at: string;
  readonly requested_at: string;
  readonly note: string;
  readonly app_count: number;
}

export interface SuspendedAccountRecord {
  readonly user_id: string;
  readonly email: string;
  readonly display_name: string;
  readonly org_domain: string;
  readonly plan: string;
  readonly suspended_at: string;
  readonly suspended_by: string;
  readonly suspended_reason: string;
  readonly app_count: number;
}

export interface AccountTrustDetails {
  readonly user_id: string;
  readonly email: string;
  readonly display_name: string;
  readonly org_domain: string;
  readonly plan: string;
  readonly created_at: string;
  readonly public_sharing: PublicSharingEligibility;
  readonly public_sharing_approved_by: string;
  readonly public_sharing_request_note: string;
  readonly suspended: boolean;
  readonly suspended_at: string | null;
  readonly suspended_by: string;
  readonly suspended_reason: string;
  readonly apps: readonly Pick<
    AppRecord,
    | "id"
    | "slug"
    | "hostname"
    | "visibility"
    | "state"
    | "operator_quarantined"
    | "quarantine_reason"
    | "content_flagged_at"
    | "content_flag_summary"
    | "content_cleared_at"
    | "created_at"
  >[];
  readonly recent_reports: readonly AbuseReportRecord[];
}

export interface AbuseReportWithApp extends AbuseReportRecord {
  readonly app_state: string | null;
  readonly app_visibility: string | null;
  readonly app_operator_quarantined: boolean;
  readonly app_content_flagged: boolean;
  readonly owner_suspended: boolean;
}

export interface SuspendAccountResult {
  readonly user_id: string;
  readonly email: string;
  readonly suspended_at: string;
  readonly revoked_tokens: number;
  readonly session_ver: number;
  readonly quarantined_apps: readonly { readonly id: string; readonly slug: string }[];
}

/** Whether an operator cleared exactly these findings on `app` (a clearance never covers different ones). */
export function isClearedFor(app: AppRecord, fingerprint: string): boolean {
  return fingerprint !== "" && (app.content_cleared_fingerprint ?? "") === fingerprint;
}

export function hashReporterIp(ip: string): string {
  const clean = ip.trim();
  if (!clean) return "";
  return createHash("sha256").update(`easier-abuse-ip:${clean}`).digest("hex").slice(0, 24);
}

/**
 * Trust & safety store: public-sharing guardrails and operator review requests, abuse reports, deploy-time content
 * flags, operator quarantine/resume, and account suspension.
 */
export class AbuseStore {
  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
    private readonly quotas: Quotas,
    private readonly clock: () => number = Date.now,
  ) {}

  private async loadUserTrustRow(q: DbQueries, userId: string): Promise<{
    readonly id: string;
    readonly email: string;
    readonly display_name: string;
    readonly org_domain: string;
    readonly plan: string;
    readonly created_at: string;
    readonly public_sharing_approved_at: number;
    readonly public_sharing_approved_by: string;
    readonly public_sharing_requested_at: number;
    readonly public_sharing_request_note: string;
    readonly suspended_at: number;
    readonly suspended_by: string;
    readonly suspended_reason: string;
  } | null> {
    const row = await q.get<Record<string, unknown>>(
      `SELECT id, email, display_name, org_domain, plan, created_at,
         public_sharing_approved_at, public_sharing_approved_by,
         public_sharing_requested_at, public_sharing_request_note,
         suspended_at, suspended_by, suspended_reason
       FROM users WHERE id = ?`,
      userId,
    );
    if (!row) return null;
    return {
      id: String(row["id"]),
      email: String(row["email"]),
      display_name: String(row["display_name"]),
      org_domain: String(row["org_domain"]),
      plan: String(row["plan"] ?? "free"),
      created_at: String(row["created_at"]),
      public_sharing_approved_at: Number(row["public_sharing_approved_at"] ?? 0),
      public_sharing_approved_by: String(row["public_sharing_approved_by"] ?? ""),
      public_sharing_requested_at: Number(row["public_sharing_requested_at"] ?? 0),
      public_sharing_request_note: String(row["public_sharing_request_note"] ?? ""),
      suspended_at: Number(row["suspended_at"] ?? 0),
      suspended_by: String(row["suspended_by"] ?? ""),
      suspended_reason: String(row["suspended_reason"] ?? ""),
    };
  }

  /** Resolves an account by user id or email. */
  async findUserByKey(key: string, q: DbQueries = this.db): Promise<UserRecord | null> {
    const trimmed = key.trim();
    if (!trimmed) return null;
    const row =
      (await q.get<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", trimmed)) ??
      (await q.get<Record<string, unknown>>("SELECT * FROM users WHERE email = ?", trimmed.toLowerCase()));
    if (!row) return null;
    return {
      id: String(row["id"]),
      email: String(row["email"]),
      display_name: String(row["display_name"]),
      org_domain: String(row["org_domain"]),
      session_ver: Number(row["session_ver"]),
    };
  }

  async isSuspended(userId: string, q: DbQueries = this.db): Promise<boolean> {
    const row = await q.get<{ suspended_at: number | string }>("SELECT suspended_at FROM users WHERE id = ?", userId);
    return Number(row?.suspended_at ?? 0) > 0;
  }

  async isEmailSuspended(email: string, q: DbQueries = this.db): Promise<boolean> {
    const row = await q.get<{ suspended_at: number | string }>(
      "SELECT suspended_at FROM users WHERE email = ?",
      email.trim().toLowerCase(),
    );
    return Number(row?.suspended_at ?? 0) > 0;
  }

  async publicSharingEligibility(userId: string, q: DbQueries = this.db): Promise<PublicSharingEligibility> {
    const row = await this.loadUserTrustRow(q, userId);
    if (!row) {
      return evaluatePublicSharingEligibility({
        plan: "free",
        org_domain: "",
        public_sharing_approved_at: 0,
        public_sharing_requested_at: 0,
        suspended_at: 0,
      });
    }
    return evaluatePublicSharingEligibility(row);
  }

  /**
   * Enforces the public-sharing guardrail and content-flag check before widening `app`'s visibility to `nextVisibility`.
   * Run both as an early check (before creating an agent approval link) and inside `updateSharing`'s transaction under
   * the owner's account lock.
   */
  async assertCanWidenSharing(
    q: DbQueries,
    app: AppRecord,
    nextVisibility: Visibility | undefined,
    options: { readonly self: boolean },
  ): Promise<void> {
    const blockReason = publicSharingGuardrailReason(app.visibility, nextVisibility, app.org_domain);
    if (!blockReason) return;

    const eligibility = await this.publicSharingEligibility(app.owner_user_id, q);
    if (!eligibility.allowed) {
      throw publicSharingRefusedError({
        blockReason,
        orgDomain: app.org_domain,
        self: options.self,
        reviewRequested: eligibility.requested_at !== null,
        suspended: eligibility.reason === "suspended",
      });
    }

    if ((app.content_flagged_at ?? 0) > 0) {
      throw contentFlaggedError({ summary: app.content_flag_summary ?? "", context: "share" });
    }
  }

  /**
   * Whether `ownerId` is allowed to have a preview app inherit `visibility` on `orgDomain` (GitHub PR previews).
   * Unlike `assertCanWidenSharing`, returns a boolean so `copyAclToPreview` can cap the preview to `restricted`.
   */
  async canPreviewInheritVisibility(
    q: DbQueries,
    parent: AppRecord,
    visibility: Visibility,
    preview?: AppRecord,
  ): Promise<boolean> {
    const blockReason = publicSharingGuardrailReason("restricted", visibility, parent.org_domain);
    if (!blockReason) return true;
    if (parent.operator_quarantined) return false;
    if ((preview?.content_flagged_at ?? 0) > 0) return false;
    const eligibility = await this.publicSharingEligibility(parent.owner_user_id, q);
    if (!eligibility.allowed) return false;
    if ((parent.content_flagged_at ?? 0) > 0) return false;
    return true;
  }

  /** Records a free-plan user's request for operator approval to share publicly. */
  async requestPublicSharingReview(
    user: UserRecord,
    noteRaw: string,
  ): Promise<
    | { readonly status: "already_approved"; readonly eligibility: PublicSharingEligibility }
    | { readonly status: "already_pending"; readonly requested_at: string; readonly app_count: number }
    | { readonly status: "requested"; readonly requested_at: string; readonly note: string; readonly app_count: number }
  > {
    const note = noteRaw.trim().slice(0, 500);
    const now = this.clock();
    return this.db.transaction(async (tx) => {
      await this.quotas.lock(tx, user.id);
      const row = await this.loadUserTrustRow(tx, user.id);
      if (!row) throw new DomainError("user_not_found", 404);
      const eligibility = evaluatePublicSharingEligibility(row);
      if (eligibility.reason === "suspended") {
        throw new DomainError("account_suspended", 403, "Your account is suspended.");
      }
      if (eligibility.allowed) {
        return { status: "already_approved" as const, eligibility };
      }
      const appCount = await this.quotas.activeApps(tx, user.id);
      if (row.public_sharing_requested_at > 0 && now - row.public_sharing_requested_at < REVIEW_REAPPLY_COOLDOWN_MS) {
        return {
          status: "already_pending" as const,
          requested_at: new Date(row.public_sharing_requested_at).toISOString(),
          app_count: appCount,
        };
      }
      await tx.run(
        "UPDATE users SET public_sharing_requested_at = ?, public_sharing_request_note = ? WHERE id = ?",
        now,
        note,
        user.id,
      );
      await this.audit.record(
        `account:${user.id}`,
        user.email,
        "human",
        "account.public_sharing.requested",
        `Requested operator review for public sharing${note ? `: ${note.slice(0, 120)}` : ""}`,
        { note },
        tx,
      );
      return {
        status: "requested" as const,
        requested_at: new Date(now).toISOString(),
        note,
        app_count: appCount,
      };
    });
  }

  async approvePublicSharing(
    accountKey: string,
    operator: string,
    reason: string,
  ): Promise<{ readonly user: UserRecord; readonly eligibility: PublicSharingEligibility }> {
    const cleanReason = reason.trim();
    return this.db.transaction(async (tx) => {
      const user = await this.findUserByKey(accountKey, tx);
      if (!user) throw new DomainError("user_not_found", 404, `Unknown account '${accountKey}'`);
      await this.quotas.lock(tx, user.id);
      const now = this.clock();
      await tx.run(
        "UPDATE users SET public_sharing_approved_at = ?, public_sharing_approved_by = ?, public_sharing_requested_at = 0 WHERE id = ?",
        now,
        operator,
        user.id,
      );
      await this.audit.record(
        `account:${user.id}`,
        operator,
        "operator",
        "operator.public_sharing.approved",
        `Approved public sharing for ${user.email}${cleanReason ? `: ${cleanReason}` : ""}`,
        { reason: cleanReason },
        tx,
      );
      return { user, eligibility: await this.publicSharingEligibility(user.id, tx) };
    });
  }

  async revokePublicSharing(
    accountKey: string,
    operator: string,
    reason: string,
  ): Promise<{ readonly user: UserRecord; readonly eligibility: PublicSharingEligibility }> {
    const cleanReason = reason.trim();
    return this.db.transaction(async (tx) => {
      const user = await this.findUserByKey(accountKey, tx);
      if (!user) throw new DomainError("user_not_found", 404, `Unknown account '${accountKey}'`);
      await this.quotas.lock(tx, user.id);
      await tx.run(
        "UPDATE users SET public_sharing_approved_at = 0, public_sharing_approved_by = '' WHERE id = ?",
        user.id,
      );
      await this.audit.record(
        `account:${user.id}`,
        operator,
        "operator",
        "operator.public_sharing.revoked",
        `Revoked public sharing approval for ${user.email}${cleanReason ? `: ${cleanReason}` : ""}`,
        { reason: cleanReason },
        tx,
      );
      return { user, eligibility: await this.publicSharingEligibility(user.id, tx) };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Content scan flags

  /**
   * Checks a flagged scan of a release about to be published (or rolled back to), before anything is uploaded, under
   * the owner's account lock — so a concurrent widening either sees the flag or is seen here.
   * - `cleared`: an operator cleared exactly these findings (`fingerprint`) on this app; nothing changes.
   * - `refused`: the app is public-like now. The release must not go live; the app isn't flagged (the live release
   *   didn't change) but keeps the findings for an operator's clearance, and the caller files a report.
   * - otherwise the app is flagged with these findings, so it can't be widened while they may be live.
   * With `guard` (a static build's output: the build must still be the current one), nothing changes when it doesn't
   * hold inside the transaction: `superseded`, and the caller drops the release. The guard's first lock (a preview's PR
   * row) is taken before the owner's and the app's rows, in the fence's order (store/deploy-fence.ts).
   */
  async flagReleaseBeforePublish(
    appId: string,
    finding: { readonly summary: string; readonly fingerprint: string },
    actorEmail: string,
    guard?: TxGuard,
  ): Promise<{
    readonly app: AppRecord;
    readonly cleared: boolean;
    readonly refused: boolean;
    readonly superseded?: boolean;
  }> {
    return this.db.transaction(async (tx) => {
      await guard?.lockFirst(tx);
      const owner = await tx.get<{ owner_user_id: string }>("SELECT owner_user_id FROM apps WHERE id = ?", appId);
      if (!owner) throw new DomainError("app_not_found", 404);
      await this.quotas.lock(tx, owner.owner_user_id);
      if (guard) await lockAppRow(tx, appId);
      const app = mapAppRow((await tx.get<Record<string, unknown>>("SELECT * FROM apps WHERE id = ?", appId))!);
      if (guard && !(await guard.holds(tx))) return { app, cleared: false, refused: false, superseded: true };
      if (isClearedFor(app, finding.fingerprint)) return { app, cleared: true, refused: false };
      if (isPublicLikeVisibility(app.visibility, app.org_domain)) {
        // Not flagged (nothing changes on the live app), but the findings are kept as the app's latest: what an
        // operator's clear-flag covers when they turn out to be a false positive.
        await tx.run(
          "UPDATE apps SET content_flag_summary = ?, content_flag_fingerprint = ? WHERE id = ? AND content_flagged_at = 0",
          finding.summary.slice(0, 500),
          finding.fingerprint,
          app.id,
        );
        return { app, cleared: false, refused: true };
      }
      await this.flagAppContent(app, finding.summary, actorEmail, tx, finding.fingerprint);
      return { app, cleared: false, refused: false };
    });
  }

  /** Flags `app` unless it is flagged already (an operator's earlier clearance stays: it covers its own findings only). */
  async flagAppContent(
    app: AppRecord,
    summary: string,
    actorEmail: string,
    q: DbQueries = this.db,
    fingerprint: string = summary,
  ): Promise<void> {
    const now = this.clock();
    const trimmed = summary.slice(0, 500);
    // An app already flagged keeps its findings (those of what may be live; a release going live resyncs them), so
    // an operator's clearance never covers some other, never-published release's findings instead.
    await q.run(
      `UPDATE apps SET content_flagged_at = ?, content_flag_summary = ?, content_flag_fingerprint = ?
       WHERE id = ? AND content_flagged_at = 0`,
      now,
      trimmed,
      fingerprint,
      app.id,
    );
    await this.audit.record(
      app.id,
      actorEmail,
      "system",
      "app.content_flagged",
      `Automated safety scan flagged release: ${trimmed}`,
      { summary: trimmed },
      q,
    );
  }

  /** The deploy-time scan's findings on a release, null when it was clean. */
  async releaseFlag(releaseId: string): Promise<{ readonly summary: string; readonly fingerprint: string } | null> {
    const row = await this.db.get<{ content_flag_summary: string | null; content_flag_fingerprint: string | null }>(
      "SELECT content_flag_summary, content_flag_fingerprint FROM releases WHERE id = ?",
      releaseId,
    );
    const summary = row?.content_flag_summary ?? "";
    if (!summary) return null;
    return { summary, fingerprint: row?.content_flag_fingerprint || summary };
  }

  async clearAppContentFlag(appKey: string, operator: string, reason: string): Promise<AppRecord> {
    const cleanReason = reason.trim();
    return this.db.transaction(async (tx) => {
      const app = await this.findAppByKey(appKey, tx);
      if (!app) throw new DomainError("app_not_found", 404, `Unknown app '${appKey}'`);
      await this.quotas.lock(tx, app.owner_user_id);
      const now = this.clock();
      // The clearance covers the findings flagged now (`isClearedFor`), not whatever is flagged later. Another flagged
      // release that may still go live keeps the app flagged, now showing its findings (what still blocks it).
      // The app's row too (Postgres; SQLite serializes writers): a release going live (which locks it) either committed
      // before this read — its findings are the current ones — or waits for this clear.
      const current =
        this.db.kind === "postgres"
          ? mapAppRow((await tx.get<Record<string, unknown>>("SELECT * FROM apps WHERE id = ? FOR UPDATE", app.id))!)
          : ((await this.findAppByKey(app.id, tx)) ?? app);
      const cleared = current.content_flag_fingerprint || current.content_flag_summary || "";
      const pending = await pendingFlaggedRelease(tx, app.id, cleared);
      await tx.run(
        `UPDATE apps SET content_cleared_at = ?, content_cleared_by = ?, content_cleared_fingerprint = ?,
           content_flagged_at = ?, content_flag_summary = ?, content_flag_fingerprint = ?
         WHERE id = ?`,
        now,
        operator,
        cleared,
        pending ? now : 0,
        pending ? pending.summary : (current.content_flag_summary ?? ""),
        pending ? pending.fingerprint : (current.content_flag_fingerprint ?? ""),
        app.id,
      );
      await this.audit.record(
        app.id,
        operator,
        "operator",
        "operator.app.content_cleared",
        `Cleared automated safety flag on ${app.slug}${cleanReason ? `: ${cleanReason}` : ""}`,
        { reason: cleanReason },
        tx,
      );
      const updated = await tx.get<Record<string, unknown>>("SELECT * FROM apps WHERE id = ?", app.id);
      return mapAppRow(updated!);
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Abuse reports

  /**
   * Whether operators may be emailed about a just-recorded user report (scanner reports aren't capped): while the
   * hour's recorded reports, this one included, are within the cap. Every report is recorded before this check, so
   * however concurrent reports commit, at most the cap's number of them pass.
   */
  async withinUserReportEmailBudget(): Promise<boolean> {
    const row = await this.db.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM abuse_reports WHERE source = 'user' AND created_at >= ?",
      new Date(this.clock() - REPORT_WINDOW_MS).toISOString(),
    );
    return Number(row?.n ?? 0) <= MAX_USER_REPORT_EMAILS_PER_HOUR;
  }

  async checkReportRateLimit(ipHash: string, appId: string): Promise<boolean> {
    if (!ipHash) ipHash = hashReporterIp("unknown");
    const since = new Date(this.clock() - REPORT_WINDOW_MS).toISOString();
    const total = await this.db.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM abuse_reports WHERE reporter_ip_hash = ? AND created_at >= ?",
      ipHash,
      since,
    );
    if (Number(total?.n ?? 0) >= MAX_REPORTS_PER_IP_PER_HOUR) return false;
    if (appId) {
      const perApp = await this.db.get<{ n: number | string }>(
        "SELECT COUNT(*) AS n FROM abuse_reports WHERE reporter_ip_hash = ? AND app_id = ? AND created_at >= ?",
        ipHash,
        appId,
        since,
      );
      if (Number(perApp?.n ?? 0) >= MAX_REPORTS_PER_IP_APP_PER_HOUR) return false;
    }
    return true;
  }

  async findOpenScannerReport(appId: string): Promise<AbuseReportRecord | null> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM abuse_reports WHERE app_id = ? AND source = 'scanner' AND status = 'open'
       ORDER BY created_at DESC LIMIT 1`,
      appId,
    );
    return row ? mapAbuseReportRow(row) : null;
  }

  async createReport(input: {
    readonly app?: AppRecord | null;
    readonly appHostnameFallback?: string;
    readonly source: AbuseReportSource;
    readonly reason: AbuseReportReason;
    readonly details: string;
    readonly pagePath?: string;
    readonly reporterEmail?: string;
    readonly reporterIpHash?: string;
  }): Promise<AbuseReportRecord> {
    const id = makeId("abr");
    const now = new Date(this.clock()).toISOString();
    const app = input.app ?? null;
    const details = input.details.trim().slice(0, 2000);
    const pagePath = (input.pagePath ?? "").trim().slice(0, 512);
    const reporterEmail = (input.reporterEmail ?? "").trim().toLowerCase().slice(0, 200);
    const hostname = app?.hostname ?? (input.appHostnameFallback ?? "").trim().toLowerCase().slice(0, 255);
    await this.db.transaction(async (tx) => {
      // An open report holds its app's name (`Apps.rename` refuses while one is open), and nothing else ties this insert
      // to the app: `abuse_reports.app_id` has no foreign key, which would share-lock the row. So share-lock it here,
      // before the insert and before anything else: a rename that holds the row (FOR UPDATE) makes this wait until it
      // commits, and one that asks for it later waits for this report to commit and then sees it. Nothing is held while
      // waiting, and after it only rows of this transaction's own, so it cannot be part of a lock cycle. Reports don't
      // conflict with each other. SQLite serializes write transactions.
      if (app && this.db.kind === "postgres") await tx.get("SELECT 1 AS x FROM apps WHERE id = ? FOR SHARE", app.id);
      await tx.run(
        `INSERT INTO abuse_reports
           (id, app_id, app_slug, app_hostname, owner_user_id, owner_email, source, reason, details, page_path,
            reporter_email, reporter_ip_hash, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
        id,
        app?.id ?? "",
        app?.slug ?? "",
        hostname,
        app?.owner_user_id ?? "",
        app?.owner_email ?? "",
        input.source,
        input.reason,
        details,
        pagePath,
        reporterEmail,
        input.reporterIpHash ?? "",
        now,
      );
      await this.audit.record(
        app?.id ?? "abuse:reports",
        reporterEmail || (input.source === "scanner" ? "scanner" : "anonymous"),
        input.source === "scanner" ? "system" : "reporter",
        "abuse.reported",
        `Abuse report ${id} (${input.source}/${input.reason})${app ? ` on ${app.slug}` : hostname ? ` on ${hostname}` : ""}`,
        { report_id: id, source: input.source, reason: input.reason, page_path: pagePath || undefined },
        tx,
      );
    });
    return (await this.getReport(id))!;
  }

  async markReportNotified(reportId: string, result: { readonly delivered: boolean; readonly error?: string }): Promise<void> {
    if (result.delivered) {
      await this.db.run(
        "UPDATE abuse_reports SET notified_at = ?, notify_error = '' WHERE id = ?",
        this.clock(),
        reportId,
      );
    } else if (result.error) {
      await this.db.run(
        "UPDATE abuse_reports SET notify_error = ? WHERE id = ?",
        result.error.slice(0, 500),
        reportId,
      );
    }
  }

  async getReport(id: string): Promise<AbuseReportRecord | null> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM abuse_reports WHERE id = ?", id);
    return row ? mapAbuseReportRow(row) : null;
  }

  async listReports(
    options: { readonly status?: AbuseReportStatus | "all"; readonly limit?: number } = {},
  ): Promise<readonly AbuseReportWithApp[]> {
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const status = options.status ?? "open";
    const where = status === "all" ? "" : "WHERE r.status = ?";
    const params = status === "all" ? [limit] : [status, limit];
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT r.*, a.state AS app_state, a.visibility AS app_visibility,
         a.operator_quarantined AS app_operator_quarantined, a.content_flagged_at AS app_content_flagged_at,
         u.suspended_at AS owner_suspended_at
       FROM abuse_reports r
       LEFT JOIN apps a ON a.id = r.app_id
       LEFT JOIN users u ON u.id = COALESCE(NULLIF(r.owner_user_id, ''), a.owner_user_id)
       ${where}
       ORDER BY r.created_at DESC LIMIT ?`,
      ...params,
    );
    return rows.map((row) => ({
      ...mapAbuseReportRow(row),
      app_state: row["app_state"] ? String(row["app_state"]) : null,
      app_visibility: row["app_visibility"] ? String(row["app_visibility"]) : null,
      app_operator_quarantined: Boolean(Number(row["app_operator_quarantined"] ?? 0)),
      app_content_flagged: Number(row["app_content_flagged_at"] ?? 0) > 0,
      owner_suspended: Number(row["owner_suspended_at"] ?? 0) > 0,
    }));
  }

  async resolveReport(
    reportId: string,
    status: "resolved" | "dismissed",
    operator: string,
    note = "",
  ): Promise<AbuseReportRecord> {
    const cleanNote = note.trim().slice(0, 1000);
    return this.db.transaction(async (tx) => {
      const existing = await tx.get<Record<string, unknown>>("SELECT * FROM abuse_reports WHERE id = ?", reportId);
      if (!existing) throw new DomainError("report_not_found", 404, `Unknown abuse report '${reportId}'`);
      const now = this.clock();
      await tx.run(
        "UPDATE abuse_reports SET status = ?, resolved_by = ?, resolved_note = ?, resolved_at = ? WHERE id = ?",
        status,
        operator,
        cleanNote,
        now,
        reportId,
      );
      const report = mapAbuseReportRow(existing);
      await this.audit.record(
        report.app_id || "abuse:reports",
        operator,
        "operator",
        `operator.abuse_report.${status}`,
        `Operator ${status} abuse report ${reportId}${cleanNote ? `: ${cleanNote}` : ""}`,
        { report_id: reportId, status, note: cleanNote },
        tx,
      );
      const updated = await tx.get<Record<string, unknown>>("SELECT * FROM abuse_reports WHERE id = ?", reportId);
      return mapAbuseReportRow(updated!);
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Operator quarantine / resume and account suspension

  async findAppByKey(key: string, q: DbQueries = this.db): Promise<AppRecord | null> {
    const trimmed = key.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    const row =
      (await q.get<Record<string, unknown>>("SELECT * FROM apps WHERE id = ?", trimmed)) ??
      (await q.get<Record<string, unknown>>("SELECT * FROM apps WHERE slug = ?", lower)) ??
      (await q.get<Record<string, unknown>>("SELECT * FROM apps WHERE hostname = ?", lower));
    return row ? mapAppRow(row) : null;
  }

  /** The parent's PR previews that are live and not yet held by an operator, in app-id order. */
  private async livePreviews(q: DbQueries, parentAppId: string): Promise<AppRecord[]> {
    const rows = await q.all<Record<string, unknown>>(
      `SELECT a.* FROM apps a JOIN pr_previews p ON p.preview_app_id = a.id
       WHERE p.parent_app_id = ? AND a.state != 'deleted' AND a.operator_quarantined = 0
       ORDER BY a.id`,
      parentAppId,
    );
    return rows.map(mapAppRow);
  }

  /**
   * Operator quarantine: works on any non-deleted app regardless of ownership, sets `operator_quarantined = 1` so the
   * owner/editors cannot self-resume it, publishes `app.state` to the environment's IAPs in the same transaction, and
   * records audit events on both the app and its owner's account.
   */
  async operatorQuarantineApp(
    appKey: string,
    operator: string,
    reason: string,
    options: { readonly stopContainerInTx?: (tx: DbQueries, app: AppRecord) => Promise<void> } = {},
  ): Promise<AppRecord> {
    const cleanReason = reason.trim().slice(0, 500);
    // The app's and its previews' environments are locked first, in sorted order (`withActivityLocks`): this walk
    // writes several apps' `container_services` rows, as an activity report does.
    const envsOf = async (q: DbQueries): Promise<string[]> => {
      const app = await this.findAppByKey(appKey, q);
      return app && app.state !== "deleted" ? [app.env_id, ...(await this.livePreviews(q, app.id)).map((p) => p.env_id)] : [];
    };
    return withActivityLocks(this.db, envsOf, async (tx, locked) => {
      let app = await this.findAppByKey(appKey, tx);
      if (!app || app.state === "deleted") throw new DomainError("app_not_found", 404, `Unknown app '${appKey}'`);
      await this.quotas.lock(tx, app.owner_user_id);
      app = (await this.findAppByKey(app.id, tx))!;
      if (app.state === "deleted") throw new DomainError("app_not_found", 404, `Unknown app '${appKey}'`);
      // Its live PR previews serve the same content: held with it (each is resumed on its own).
      const previews = await this.livePreviews(tx, app.id);
      requireActivityLocks(locked, [app.env_id, ...previews.map((p) => p.env_id)]);

      await tx.run(
        `UPDATE apps SET state = 'quarantined', operator_quarantined = 1, quarantine_reason = ?, acl_epoch = acl_epoch + 1
         WHERE id = ?`,
        cleanReason,
        app.id,
      );
      await options.stopContainerInTx?.(tx, app);
      await appendOutboxEvent(tx, { type: "app.state", app_id: app.id, state: "quarantined" }, app.env_id);
      const msg = `Operator quarantined app ${app.slug}${cleanReason ? `: ${cleanReason}` : ""}`;
      await this.audit.record(app.id, operator, "operator", "operator.app.quarantined", msg, { reason: cleanReason }, tx);
      const previewReason = `Parent app ${app.slug} quarantined by an operator${cleanReason ? `: ${cleanReason}` : ""}`.slice(0, 500);
      for (const preview of previews) {
        await tx.run(
          `UPDATE apps SET state = 'quarantined', operator_quarantined = 1, quarantine_reason = ?, acl_epoch = acl_epoch + 1
           WHERE id = ?`,
          previewReason,
          preview.id,
        );
        await options.stopContainerInTx?.(tx, preview);
        await appendOutboxEvent(tx, { type: "app.state", app_id: preview.id, state: "quarantined" }, preview.env_id);
        await this.audit.record(
          preview.id,
          operator,
          "operator",
          "operator.app.quarantined",
          `Operator quarantined preview ${preview.slug} with its parent ${app.slug}`,
          { reason: previewReason, parent_app_id: app.id },
          tx,
        );
      }
      await this.audit.record(
        `account:${app.owner_user_id}`,
        operator,
        "operator",
        "operator.app.quarantined",
        msg,
        { app_id: app.id, app_slug: app.slug, reason: cleanReason },
        tx,
      );
      const updated = await tx.get<Record<string, unknown>>("SELECT * FROM apps WHERE id = ?", app.id);
      return mapAppRow(updated!);
    });
  }

  /** Operator resume: lifts operator quarantine on a non-deleted app whose owner is not suspended. */
  async operatorResumeApp(
    appKey: string,
    operator: string,
    reason: string,
    options: { readonly resumeContainerInTx?: (tx: DbQueries, app: AppRecord) => Promise<void> } = {},
  ): Promise<AppRecord> {
    const cleanReason = reason.trim().slice(0, 500);
    return this.db.transaction(async (tx) => {
      let app = await this.findAppByKey(appKey, tx);
      if (!app || app.state === "deleted") throw new DomainError("app_not_found", 404, `Unknown app '${appKey}'`);
      await this.quotas.lock(tx, app.owner_user_id);
      app = (await this.findAppByKey(app.id, tx))!;
      if (app.state === "deleted") throw new DomainError("app_not_found", 404, `Unknown app '${appKey}'`);
      if (await this.isSuspended(app.owner_user_id, tx)) {
        throw new DomainError(
          "owner_suspended",
          409,
          `Owner ${app.owner_email} is suspended; unsuspend the account before resuming its apps.`,
        );
      }

      await tx.run(
        `UPDATE apps SET state = 'active', operator_quarantined = 0, quarantine_reason = '', acl_epoch = acl_epoch + 1
         WHERE id = ?`,
        app.id,
      );
      const updated = mapAppRow((await tx.get<Record<string, unknown>>("SELECT * FROM apps WHERE id = ?", app.id))!);
      await options.resumeContainerInTx?.(tx, updated);
      await appendOutboxEvent(tx, { type: "app.state", app_id: updated.id, state: "active" }, updated.env_id);
      const msg = `Operator resumed app ${updated.slug}${cleanReason ? `: ${cleanReason}` : ""}`;
      await this.audit.record(updated.id, operator, "operator", "operator.app.resumed", msg, { reason: cleanReason }, tx);
      await this.audit.record(
        `account:${updated.owner_user_id}`,
        operator,
        "operator",
        "operator.app.resumed",
        msg,
        { app_id: updated.id, app_slug: updated.slug, reason: cleanReason },
        tx,
      );
      return updated;
    });
  }

  private async ownedAppEnvs(q: DbQueries, userId: string): Promise<string[]> {
    const rows = await q.all<{ env_id: string }>(
      "SELECT DISTINCT env_id FROM apps WHERE owner_user_id = ? AND state != 'deleted'",
      userId,
    );
    return rows.map((r) => String(r.env_id));
  }

  /**
   * Suspends an account in one transaction:
   * - marks `users.suspended_at`, bumps `session_ver`, deletes EVERY token (session, cli, agent, service),
   * - publishes `user.revoked` to every environment's IAPs (so existing app cookies stop working immediately),
   * - quarantines every non-deleted app owned by the account (`operator_quarantined = 1`), stops container tasks via
   *   `stopContainerInTx`, publishes `app.state = quarantined` for each,
   * - audits both the account and every quarantined app.
   */
  async suspendAccount(
    accountKey: string,
    operator: string,
    reason: string,
    options: { readonly stopContainerInTx?: (tx: DbQueries, app: AppRecord) => Promise<void> } = {},
  ): Promise<SuspendAccountResult> {
    const cleanReason = reason.trim().slice(0, 500);
    // Every environment the account's apps are in is locked first, in sorted order (`withActivityLocks`): a suspension
    // writes all of them (their `container_services` rows too), as an activity report does.
    const envsOf = async (q: DbQueries): Promise<string[]> => {
      const user = await this.findUserByKey(accountKey, q);
      return user ? this.ownedAppEnvs(q, user.id) : [];
    };
    return withActivityLocks(this.db, envsOf, async (tx, locked) => {
      const user = await this.findUserByKey(accountKey, tx);
      if (!user) throw new DomainError("user_not_found", 404, `Unknown account '${accountKey}'`);
      if (isOperator(user.email)) {
        throw new DomainError("cannot_suspend_operator", 400, `Refusing to suspend operator account ${user.email}.`);
      }
      await this.quotas.lock(tx, user.id);
      requireActivityLocks(locked, await this.ownedAppEnvs(tx, user.id));
      const now = this.clock();
      const row = await tx.get<{ session_ver: number | string }>(
        `UPDATE users SET suspended_at = ?, suspended_by = ?, suspended_reason = ?,
           session_ver = session_ver + 1, public_sharing_requested_at = 0
         WHERE id = ? RETURNING session_ver`,
        now,
        operator,
        cleanReason,
        user.id,
      );
      const sessionVer = Number(row!.session_ver);
      const revoked = (await tx.run("DELETE FROM tokens WHERE user_id = ?", user.id)).changes;
      const revokeEvent = { type: "user.revoked", user_id: user.id, min_session_ver: sessionVer } as const;
      for (const envId of await listEnvIds(tx)) await appendOutboxEvent(tx, revokeEvent, envId);

      const appRows = await tx.all<Record<string, unknown>>(
        "SELECT * FROM apps WHERE owner_user_id = ? AND state != 'deleted' ORDER BY id",
        user.id,
      );
      const quarantinedApps: { id: string; slug: string }[] = [];
      const appReason = cleanReason ? `Account suspended: ${cleanReason}` : "Account suspended";
      for (const raw of appRows) {
        const app = mapAppRow(raw);
        await tx.run(
          `UPDATE apps SET state = 'quarantined', operator_quarantined = 1, quarantine_reason = ?, acl_epoch = acl_epoch + 1
           WHERE id = ?`,
          appReason,
          app.id,
        );
        await options.stopContainerInTx?.(tx, app);
        await appendOutboxEvent(tx, { type: "app.state", app_id: app.id, state: "quarantined" }, app.env_id);
        await this.audit.record(
          app.id,
          operator,
          "operator",
          "operator.app.quarantined",
          `Quarantined app ${app.slug} (account ${user.email} suspended${cleanReason ? `: ${cleanReason}` : ""})`,
          { reason: appReason, account_suspended: true },
          tx,
        );
        quarantinedApps.push({ id: app.id, slug: app.slug });
      }

      await this.audit.record(
        `account:${user.id}`,
        operator,
        "operator",
        "operator.account.suspended",
        `Suspended account ${user.email}${cleanReason ? `: ${cleanReason}` : ""} (${quarantinedApps.length} app(s) quarantined, ${revoked} token(s) revoked)`,
        {
          reason: cleanReason,
          revoked_tokens: revoked,
          session_ver: sessionVer,
          quarantined_apps: quarantinedApps.map((a) => a.id),
        },
        tx,
      );

      return {
        user_id: user.id,
        email: user.email,
        suspended_at: new Date(now).toISOString(),
        revoked_tokens: revoked,
        session_ver: sessionVer,
        quarantined_apps: quarantinedApps,
      };
    });
  }

  /** Lifts account suspension so the user can sign in again. Quarantined apps stay quarantined until explicitly resumed. */
  async unsuspendAccount(
    accountKey: string,
    operator: string,
    reason: string,
  ): Promise<{ readonly user_id: string; readonly email: string }> {
    const cleanReason = reason.trim().slice(0, 500);
    return this.db.transaction(async (tx) => {
      const user = await this.findUserByKey(accountKey, tx);
      if (!user) throw new DomainError("user_not_found", 404, `Unknown account '${accountKey}'`);
      await this.quotas.lock(tx, user.id);
      await tx.run(
        "UPDATE users SET suspended_at = 0, suspended_by = '', suspended_reason = '' WHERE id = ?",
        user.id,
      );
      await this.audit.record(
        `account:${user.id}`,
        operator,
        "operator",
        "operator.account.unsuspended",
        `Unsuspended account ${user.email}${cleanReason ? `: ${cleanReason}` : ""}`,
        { reason: cleanReason },
        tx,
      );
      return { user_id: user.id, email: user.email };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Operator dashboard / CLI queries

  async listPendingReviews(): Promise<readonly PendingReviewRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT u.id, u.email, u.display_name, u.org_domain, u.plan, u.created_at,
         u.public_sharing_requested_at, u.public_sharing_request_note,
         (SELECT COUNT(*) FROM apps a WHERE a.owner_user_id = u.id AND a.state != 'deleted') AS app_count
       FROM users u
       WHERE u.public_sharing_requested_at > 0 AND u.public_sharing_approved_at = 0
         AND u.plan = 'free' AND u.suspended_at = 0
       ORDER BY u.public_sharing_requested_at ASC`,
    );
    return rows.map((r) => ({
      user_id: String(r["id"]),
      email: String(r["email"]),
      display_name: String(r["display_name"]),
      org_domain: String(r["org_domain"]),
      plan: String(r["plan"]),
      created_at: String(r["created_at"]),
      requested_at: new Date(Number(r["public_sharing_requested_at"])).toISOString(),
      note: String(r["public_sharing_request_note"] ?? ""),
      app_count: Number(r["app_count"] ?? 0),
    }));
  }

  async listSuspendedAccounts(): Promise<readonly SuspendedAccountRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT u.id, u.email, u.display_name, u.org_domain, u.plan,
         u.suspended_at, u.suspended_by, u.suspended_reason,
         (SELECT COUNT(*) FROM apps a WHERE a.owner_user_id = u.id AND a.state != 'deleted') AS app_count
       FROM users u
       WHERE u.suspended_at > 0
       ORDER BY u.suspended_at DESC`,
    );
    return rows.map((r) => ({
      user_id: String(r["id"]),
      email: String(r["email"]),
      display_name: String(r["display_name"]),
      org_domain: String(r["org_domain"]),
      plan: String(r["plan"]),
      suspended_at: new Date(Number(r["suspended_at"])).toISOString(),
      suspended_by: String(r["suspended_by"] ?? ""),
      suspended_reason: String(r["suspended_reason"] ?? ""),
      app_count: Number(r["app_count"] ?? 0),
    }));
  }

  async listFlaggedOrQuarantinedApps(): Promise<readonly AppRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM apps
       WHERE state != 'deleted' AND (operator_quarantined = 1 OR content_flagged_at > 0)
       ORDER BY created_at DESC LIMIT 200`,
    );
    return rows.map(mapAppRow);
  }

  async getAccountDetails(accountKey: string): Promise<AccountTrustDetails | null> {
    const user = await this.findUserByKey(accountKey);
    if (!user) return null;
    const row = await this.loadUserTrustRow(this.db, user.id);
    if (!row) return null;
    const appRows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM apps WHERE owner_user_id = ? AND state != 'deleted' ORDER BY created_at DESC",
      user.id,
    );
    const reportRows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM abuse_reports WHERE owner_user_id = ? ORDER BY created_at DESC LIMIT 25",
      user.id,
    );
    return {
      user_id: row.id,
      email: row.email,
      display_name: row.display_name,
      org_domain: row.org_domain,
      plan: row.plan,
      created_at: row.created_at,
      public_sharing: evaluatePublicSharingEligibility(row),
      public_sharing_approved_by: row.public_sharing_approved_by,
      public_sharing_request_note: row.public_sharing_request_note,
      suspended: row.suspended_at > 0,
      suspended_at: row.suspended_at > 0 ? new Date(row.suspended_at).toISOString() : null,
      suspended_by: row.suspended_by,
      suspended_reason: row.suspended_reason,
      apps: appRows.map((r) => {
        const a = mapAppRow(r);
        return {
          id: a.id,
          slug: a.slug,
          hostname: a.hostname,
          visibility: a.visibility,
          state: a.state,
          operator_quarantined: a.operator_quarantined,
          quarantine_reason: a.quarantine_reason,
          content_flagged_at: a.content_flagged_at,
          content_flag_summary: a.content_flag_summary,
          content_cleared_at: a.content_cleared_at,
          created_at: a.created_at,
        };
      }),
      recent_reports: reportRows.map(mapAbuseReportRow),
    };
  }
}
