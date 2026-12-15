import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import {
  DEFAULT_PLAN,
  effectiveLimits,
  formatQuantity,
  isPlanId,
  LIMIT_INFO,
  parseOverrides,
  PLANS,
  USAGE_LIMITS,
  type PlanId,
  type PlanLimits,
  type QuotaLimit,
  type QuotaOverrides,
} from "../plans.ts";
import { schedulableCrons, type CronRule } from "../cron-rules.ts";
import type { AuditLog } from "./audit.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A single build never counts for more than this (a row whose end was never recorded). */
const MAX_BUILD_MS = 60 * MINUTE_MS;
/**
 * What a server build reserves when it is admitted, and counts at least until it ends: concurrent admissions see each
 * other's reservations, so together they stay within the month's minutes unless a build runs longer than this.
 */
export const BUILD_RESERVATION_MINUTES = 10;
const BUILD_RESERVATION_MS = BUILD_RESERVATION_MINUTES * MINUTE_MS;
/** A server release whose build row doesn't exist yet (being started) holds its reservation this long at most. */
const PENDING_BUILD_MS = 15 * MINUTE_MS;

/** Where people ask for a higher limit: a public GitHub issue form (no email needed) until billing (issue #7). */
export const DEFAULT_UPGRADE_URL = "https://github.com/Siemko/easier/issues/new?template=limit-increase.yml";

export interface QuotaAccount {
  readonly userId: string;
  readonly email: string;
  readonly plan: PlanId;
  readonly limits: PlanLimits;
  readonly overrides: QuotaOverrides;
}

export interface LimitUsage {
  readonly name: QuotaLimit;
  readonly label: string;
  readonly unit: "count" | "bytes" | "minutes";
  readonly used: number;
  readonly max: number;
  /** An operator override replaces the plan's value. */
  readonly overridden: boolean;
  readonly window: "rolling_24h" | "calendar_month" | null;
  /** When usage goes down by itself: the next deploy slot frees up, or the month ends (null: it doesn't). */
  readonly resets_at: string | null;
  /** What is (and isn't) counted, for people. */
  readonly note?: string;
}

export interface UsageReport {
  readonly plan: { readonly id: PlanId; readonly name: string };
  readonly limits: readonly LimitUsage[];
  readonly upgrade_url?: string;
}

/**
 * Who is refused: the account itself (`self`), or someone acting on another account's app (an editor deploying, a
 * teammate sharing): then the message speaks of "this app's owner".
 */
export interface Requester {
  readonly self: boolean;
}

const SELF: Requester = { self: true };

/**
 * Where people raise their limits: `EASIER_UPGRADE_URL` (the control-plane stack's `UpgradeUrl`), by default the
 * "Request a higher limit" issue form; set to an empty string for none.
 */
export function upgradeUrl(): string | undefined {
  const configured = process.env["EASIER_UPGRADE_URL"];
  if (configured === undefined) return DEFAULT_UPGRADE_URL;
  return configured.trim() || undefined;
}

/** "in less than a minute", "in about 40 minutes", "in about 5 hours", "in 3 days". */
export function humanizeIn(ms: number): string {
  const minutes = Math.ceil(ms / MINUTE_MS);
  if (minutes <= 1) return "in less than a minute";
  if (minutes < 90) return `in about ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in about ${hours} hours`;
  return `in ${Math.round(hours / 24)} days`;
}

/**
 * The structured refusal agents explain to people: `{ error: "quota_exceeded", limit, used, max, plan, message,
 * upgrade_url? }`, with 429 for the daily deploys (retry later) and 402 for the plan caps.
 */
export function quotaExceeded(input: {
  readonly limit: QuotaLimit;
  readonly used: number;
  readonly max: number;
  readonly plan: PlanId;
  readonly message: string;
  readonly extra?: Record<string, unknown>;
}): DomainError {
  const url = upgradeUrl();
  const how = url ? ` To raise the limit, request a higher one: ${url}` : " To raise the limit, ask the Easier team.";
  return new DomainError("quota_exceeded", LIMIT_INFO[input.limit].status, `${input.message}${how}`, {
    limit: input.limit,
    used: input.used,
    max: input.max,
    plan: input.plan,
    ...(url ? { upgrade_url: url } : {}),
    ...input.extra,
  });
}

export function isQuotaExceeded(err: unknown): err is DomainError {
  return err instanceof DomainError && err.code === "quota_exceeded";
}

/** The owner's database apps awake at once are at their plan's cap (container wake, deploy, always on). */
export function awakeContainersExceeded(used: number, max: number, plan: PlanId, who: Requester = SELF): DomainError {
  return quotaExceeded({
    limit: "awake_containers",
    used,
    max,
    plan,
    message: `${who.self ? "You already have" : "This app's owner already has"} ${used} of ${max} database apps awake on the ${PLANS[plan].name} plan; let one sleep or pause it first.`,
    extra: { scope: "owner" },
  });
}

function startOfMonth(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function startOfNextMonth(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * A release's crons, as `assertCanDeploy` checks them against the plan (only while crons are scheduled, see
 * cron-scheduler.ts): how many it has and the shortest time between two runs of any of them.
 */
export interface CronDemand {
  readonly appId: string;
  readonly count: number;
  /** null when the release has no crons. */
  readonly shortestMinutes: number | null;
}

/** Excludes PR previews (they have their own allowance). */
const NOT_PREVIEW = "id NOT IN (SELECT preview_app_id FROM pr_previews)";

/**
 * Per-account usage against the account's plan limits, and the checks that enforce them. A check that must not let two
 * concurrent requests both pass runs inside the transaction that commits what it allows, after `lock` (a row lock on
 * the account's user row on Postgres; SQLite transactions are serialized), and reads the current state after locking.
 */
export class Quotas {
  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
    private readonly clock: () => number = Date.now,
  ) {}

  private accountFrom(row: Record<string, unknown> | null, fallbackId: string): QuotaAccount {
    const overrides = parseOverrides(row ? String(row["quota_overrides_json"] ?? "{}") : "{}");
    const { plan, limits } = effectiveLimits(row ? String(row["plan"] ?? DEFAULT_PLAN) : DEFAULT_PLAN, overrides);
    return {
      userId: row ? String(row["id"]) : fallbackId,
      email: row ? String(row["email"]) : "",
      plan,
      limits,
      overrides,
    };
  }

  /** The account's plan and limits (an unknown user: the default plan). */
  async account(userId: string, q: DbQueries = this.db): Promise<QuotaAccount> {
    const row = await q.get<Record<string, unknown>>(
      "SELECT id, email, plan, quota_overrides_json FROM users WHERE id = ?",
      userId,
    );
    return this.accountFrom(row, userId);
  }

  async accountByEmail(email: string, q: DbQueries = this.db): Promise<QuotaAccount | null> {
    const row = await q.get<Record<string, unknown>>(
      "SELECT id, email, plan, quota_overrides_json FROM users WHERE email = ?",
      email.trim().toLowerCase(),
    );
    return row ? this.accountFrom(row, "") : null;
  }

  /** Inside a transaction: serializes quota checks of this account until commit. */
  async lock(tx: DbQueries, userId: string): Promise<void> {
    await tx.run("UPDATE users SET quota_seq = quota_seq + 1 WHERE id = ?", userId);
  }

  /** `lock`, for callers that know the owner by email (apps record both). */
  async lockByEmail(tx: DbQueries, email: string): Promise<void> {
    await tx.run("UPDATE users SET quota_seq = quota_seq + 1 WHERE email = ?", email.trim().toLowerCase());
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Usage

  /** The owner's apps that aren't deleted (paused ones too), PR previews excepted. */
  async activeApps(q: DbQueries, userId: string): Promise<number> {
    const row = await q.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM apps WHERE owner_user_id = ? AND state != 'deleted' AND ${NOT_PREVIEW}`,
      userId,
    );
    return Number(row?.n ?? 0);
  }

  /** The owner's PR preview apps that aren't deleted (a closed PR's preview is deleted). */
  async openPreviews(q: DbQueries, userId: string): Promise<number> {
    const row = await q.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM apps WHERE owner_user_id = ? AND state != 'deleted'
         AND id IN (SELECT preview_app_id FROM pr_previews)`,
      userId,
    );
    return Number(row?.n ?? 0);
  }

  /** Releases created for the account's apps in the last 24 hours (every channel), and the oldest one's time. */
  async recentDeploys(
    q: DbQueries,
    userId: string,
    now: number,
  ): Promise<{ readonly count: number; readonly oldest: number | null }> {
    const row = await q.get<{ n: number | string; oldest: string | null }>(
      `SELECT COUNT(*) AS n, MIN(r.created_at) AS oldest FROM releases r JOIN apps a ON a.id = r.app_id
       WHERE a.owner_user_id = ? AND r.created_at >= ?`,
      userId,
      new Date(now - DAY_MS).toISOString(),
    );
    const oldest = row?.oldest ? Date.parse(row.oldest) : Number.NaN;
    return { count: Number(row?.n ?? 0), oldest: Number.isFinite(oldest) ? oldest : null };
  }

  /**
   * Build minutes of the account's server releases in the calendar month (UTC) of `now`, rounded up. Each build counts
   * the part of [its creation, the moment its image was ready (else its end)] that falls in the month, so a build
   * running over midnight on the 1st is split between both months. A build in progress, and a server release whose
   * build is being started, count at least `BUILD_RESERVATION_MINUTES` (their reservation) until they end.
   */
  async buildMinutes(q: DbQueries, userId: string, now: number): Promise<number> {
    return Math.ceil((await this.buildMs(q, userId, startOfMonth(now), startOfNextMonth(now), now)) / MINUTE_MS);
  }

  /** `buildMinutes`' count, in ms, of the part of each build (or reservation) within [from, to), as of `now`. */
  private async buildMs(q: DbQueries, userId: string, from: number, to: number, now: number): Promise<number> {
    const rows = await q.all<{
      release_at: string;
      status: string | null;
      created_at: string | null;
      built_at: string | null;
      finished_at: string | null;
      updated_at: string | null;
    }>(
      `SELECT r.created_at AS release_at, b.status, b.created_at, b.built_at, b.finished_at, b.updated_at
       FROM releases r JOIN apps a ON a.id = r.app_id LEFT JOIN release_builds b ON b.release_id = r.id
       WHERE a.owner_user_id = ? AND r.runtime_tier IN ('serverless', 'container') AND r.created_at >= ?`,
      userId,
      new Date(from - MAX_BUILD_MS - PENDING_BUILD_MS).toISOString(),
    );
    let ms = 0;
    for (const r of rows) {
      let start: number;
      let end: number;
      if (!r.status || !r.created_at) {
        // Admitted, its build not created yet (or never: a control plane without a build runtime).
        start = Date.parse(r.release_at);
        if (!(now - start < PENDING_BUILD_MS)) continue;
        end = start + BUILD_RESERVATION_MS;
      } else {
        start = Date.parse(r.created_at);
        const running = r.status === "queued" || r.status === "building";
        const endIso = r.built_at || (running ? null : r.finished_at || r.updated_at);
        end = endIso ? Date.parse(endIso) : Math.max(now, start + BUILD_RESERVATION_MS);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      end = Math.min(end, start + MAX_BUILD_MS);
      ms += Math.max(0, Math.min(end, to) - Math.max(start, from));
    }
    return ms;
  }

  /**
   * Bytes of the account's releases whose artifacts are kept: every app's last 10 releases (release-pruning.ts); a
   * deleted app's releases count until the pruner removed them. Releases of unknown size (from before sizes were
   * recorded and not backfilled, `bytes` -1) count 0.
   */
  async storageBytes(q: DbQueries, userId: string): Promise<number> {
    const row = await q.get<{ n: number | string | null }>(
      `SELECT COALESCE(SUM(CASE WHEN r.bytes > 0 THEN r.bytes ELSE 0 END), 0) AS n
       FROM releases r JOIN apps a ON a.id = r.app_id
       WHERE a.owner_user_id = ? AND r.artifacts_removed_at = 0`,
      userId,
    );
    return Number(row?.n ?? 0);
  }

  /**
   * Public apps (not deleted). A PR preview that mirrors a public parent doesn't count (the parent does); one made
   * public on its own (possible before #24 refused sharing changes on previews) does.
   */
  async publicApps(q: DbQueries, userId: string, exceptAppId = ""): Promise<number> {
    const row = await q.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM apps
       WHERE owner_user_id = ? AND state != 'deleted' AND visibility = 'public' AND id != ?
         AND NOT EXISTS (
           SELECT 1 FROM pr_previews p JOIN apps parent ON parent.id = p.parent_app_id
           WHERE p.preview_app_id = apps.id AND parent.visibility = 'public' AND parent.state != 'deleted')`,
      userId,
      exceptAppId,
    );
    return Number(row?.n ?? 0);
  }

  /** Apps with persistent storage holding a capacity slot, in every environment (awake, starting, or kept awake). */
  async awakeContainers(q: DbQueries, ownerEmail: string): Promise<number> {
    const row = await q.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM container_services c JOIN apps a ON a.id = c.app_id
       WHERE c.capacity_reserved = 1 AND a.owner_email = ?`,
      ownerEmail,
    );
    return Number(row?.n ?? 0);
  }

  /**
   * Crons that run on a schedule, of the owner's apps that aren't deleted (paused ones too, like `active_apps`) except
   * `exceptAppId`; PR previews' crons aren't scheduled and don't count. From each app's live manifest.
   */
  async scheduledCrons(q: DbQueries, userId: string, exceptAppId = ""): Promise<number> {
    const rows = await q.all<{ manifest_json: string | null }>(
      `SELECT manifest_json FROM apps
       WHERE owner_user_id = ? AND state != 'deleted' AND id != ? AND ${NOT_PREVIEW} AND manifest_json LIKE '%"crons"%'`,
      userId,
      exceptAppId,
    );
    let n = 0;
    for (const row of rows) {
      try {
        const manifest = JSON.parse(row.manifest_json ?? "{}") as { crons?: CronRule[] };
        n += schedulableCrons(Array.isArray(manifest.crons) ? manifest.crons : []).length;
      } catch {
        // An unreadable manifest schedules nothing.
      }
    }
    return n;
  }

  /** Whether the app is a pull request's preview (its crons aren't scheduled). */
  private async isPreview(q: DbQueries, appId: string): Promise<boolean> {
    return Boolean(await q.get("SELECT 1 AS x FROM pr_previews WHERE preview_app_id = ?", appId));
  }

  /** Every limit's used/max for the account (`GET /v1/me/usage`, the ops script). */
  async usage(userId: string): Promise<UsageReport> {
    const now = this.clock();
    const account = await this.account(userId);
    const deploys = await this.recentDeploys(this.db, userId, now);
    const used: Record<QuotaLimit, number> = {
      active_apps: await this.activeApps(this.db, userId),
      deploys_per_day: deploys.count,
      build_minutes_per_month: await this.buildMinutes(this.db, userId, now),
      storage_bytes: await this.storageBytes(this.db, userId),
      public_apps: await this.publicApps(this.db, userId),
      awake_containers: account.email ? await this.awakeContainers(this.db, account.email) : 0,
      previews: await this.openPreviews(this.db, userId),
      scheduled_crons: await this.scheduledCrons(this.db, userId),
      cron_min_interval_minutes: 0,
    };
    const resets: Partial<Record<QuotaLimit, string>> = {
      ...(deploys.oldest !== null ? { deploys_per_day: new Date(deploys.oldest + DAY_MS).toISOString() } : {}),
      build_minutes_per_month: new Date(startOfNextMonth(now)).toISOString(),
    };
    const notes: Partial<Record<QuotaLimit, string>> = {
      active_apps: "Pull request previews don't count here; they have their own limit.",
      storage_bytes:
        "Files of your apps' releases. Each app keeps its last 10 releases; older ones are removed. Data in apps' databases isn't counted.",
      build_minutes_per_month: `Builds of server apps. A build in progress counts at least ${BUILD_RESERVATION_MINUTES} minutes until it ends. Static deploys don't use build minutes.`,
      public_apps: "Apps anyone with the link can open. A pull request preview of a public app doesn't count.",
      awake_containers: "Apps with a database (persistent storage) that are running now; sleeping apps don't count.",
      previews: "Preview apps of open pull requests; a preview is deleted when its pull request closes.",
      scheduled_crons: `[[crons]] of your apps that run on a schedule (pull request previews' don't). Each runs at most every ${plural(account.limits.cron_min_interval_minutes, "minute")}.`,
    };
    const url = upgradeUrl();
    return {
      plan: { id: account.plan, name: PLANS[account.plan].name },
      limits: USAGE_LIMITS.map((name) => ({
        name,
        label: LIMIT_INFO[name].label,
        unit: LIMIT_INFO[name].unit,
        used: used[name],
        max: account.limits[name],
        overridden: account.overrides[name] !== undefined,
        window: LIMIT_INFO[name].window,
        resets_at: resets[name] ?? null,
        ...(notes[name] ? { note: notes[name] } : {}),
      })),
      ...(url ? { upgrade_url: url } : {}),
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Checks (throw `quota_exceeded`). Inside a transaction after `lock` they are exact; elsewhere, an early refusal.

  /** Before creating (or restoring) an app of the account: a PR preview counts against `previews`, others `active_apps`. */
  async assertCanAddApp(q: DbQueries, userId: string, options: { readonly preview?: boolean } = {}): Promise<void> {
    const account = await this.account(userId, q);
    const planName = PLANS[account.plan].name;
    if (options.preview) {
      const used = await this.openPreviews(q, userId);
      const max = account.limits.previews;
      if (used < max) return;
      throw quotaExceeded({
        limit: "previews",
        used,
        max,
        plan: account.plan,
        message: `This app's owner has ${used} of ${plural(max, "open pull request preview")} on the ${planName} plan. Close or merge a pull request (its preview goes with it) first.`,
      });
    }
    const used = await this.activeApps(q, userId);
    const max = account.limits.active_apps;
    if (used < max) return;
    throw quotaExceeded({
      limit: "active_apps",
      used,
      max,
      plan: account.plan,
      message: `You have ${used} of ${plural(max, "active app")} on the ${planName} plan. Delete an app you no longer need first.`,
    });
  }

  /**
   * Before a release of `bytes` bytes is created for an app of the account (`needsBuild`: a server release, which
   * reserves `BUILD_RESERVATION_MINUTES` of the month's build minutes).
   */
  async assertCanDeploy(
    q: DbQueries,
    userId: string,
    release: { readonly bytes: number; readonly needsBuild: boolean; readonly crons?: CronDemand },
    who: Requester = SELF,
  ): Promise<void> {
    const now = this.clock();
    const account = await this.account(userId, q);
    const planName = PLANS[account.plan].name;
    if (release.crons && release.crons.count > 0 && !(await this.isPreview(q, release.crons.appId))) {
      await this.assertCronsFit(q, userId, account, release.crons, who);
    }
    const deploys = await this.recentDeploys(q, userId, now);
    const maxDeploys = account.limits.deploys_per_day;
    if (deploys.count >= maxDeploys) {
      const retryAt = (deploys.oldest ?? now) + DAY_MS;
      throw quotaExceeded({
        limit: "deploys_per_day",
        used: deploys.count,
        max: maxDeploys,
        plan: account.plan,
        message: `${who.self ? "You" : "This app's owner"} deployed ${plural(deploys.count, "time")} in the last 24 hours, the most the ${planName} plan allows. ${who.self ? "You can deploy" : "Deploys can resume"} again ${humanizeIn(retryAt - now)}.`,
        extra: { retry_after_s: Math.max(1, Math.ceil((retryAt - now) / 1000)), resets_at: new Date(retryAt).toISOString() },
      });
    }
    const stored = await this.storageBytes(q, userId);
    const maxBytes = account.limits.storage_bytes;
    if (stored + release.bytes > maxBytes) {
      throw quotaExceeded({
        limit: "storage_bytes",
        used: stored,
        max: maxBytes,
        plan: account.plan,
        message: `This release (${formatQuantity("storage_bytes", release.bytes)}) would take ${who.self ? "your" : "this app's owner's"} storage to ${formatQuantity("storage_bytes", stored + release.bytes)}, over the ${formatQuantity("storage_bytes", maxBytes)} of the ${planName} plan. Each app keeps its last 10 releases; delete apps you no longer need to free space.`,
        extra: { requested: release.bytes },
      });
    }
    if (release.needsBuild) {
      // The reservation [now, now + 10 min) counts in each UTC month for its part there, as usage does: near midnight
      // on the 1st, part of it falls in the next month.
      const maxMinutes = account.limits.build_minutes_per_month;
      const end = now + BUILD_RESERVATION_MS;
      for (let from = startOfMonth(now); from < end; from = startOfNextMonth(from)) {
        const to = startOfNextMonth(from);
        const usedMs = await this.buildMs(q, userId, from, to, now);
        const reservedMs = Math.min(end, to) - Math.max(now, from);
        if (Math.ceil((usedMs + reservedMs) / MINUTE_MS) <= maxMinutes) continue;
        const minutes = Math.ceil(usedMs / MINUTE_MS);
        const thisMonth = from <= now;
        const needed = Math.ceil(reservedMs / MINUTE_MS);
        throw quotaExceeded({
          limit: "build_minutes_per_month",
          used: minutes,
          max: maxMinutes,
          plan: account.plan,
          message: thisMonth
            ? `${who.self ? "Your" : "This app's owner's"} server app builds used ${minutes} of ${maxMinutes} build minutes this month on the ${planName} plan, and a build needs ${needed} free. Static deploys still work; build minutes reset ${humanizeIn(to - now)} (${new Date(to).toISOString().slice(0, 10)}).`
            : `${who.self ? "Your" : "This app's owner's"} server app builds already have ${minutes} of ${maxMinutes} build minutes of next month (from ${new Date(from).toISOString().slice(0, 10)}) on the ${planName} plan, and a build starting now needs ${needed} of them. Static deploys still work.`,
          extra: {
            resets_at: new Date(to).toISOString(),
            reservation: BUILD_RESERVATION_MINUTES,
            month: new Date(from).toISOString().slice(0, 7),
          },
        });
      }
    }
  }

  /**
   * A release's crons against the plan: each runs at most every `cron_min_interval_minutes`, and the owner's scheduled
   * crons (this app's other releases' replaced by this one's) stay within `scheduled_crons`.
   */
  private async assertCronsFit(
    q: DbQueries,
    userId: string,
    account: QuotaAccount,
    crons: CronDemand,
    who: Requester,
  ): Promise<void> {
    const planName = PLANS[account.plan].name;
    const floor = account.limits.cron_min_interval_minutes;
    if (crons.shortestMinutes !== null && crons.shortestMinutes < floor) {
      throw quotaExceeded({
        limit: "cron_min_interval_minutes",
        used: crons.shortestMinutes,
        max: floor,
        plan: account.plan,
        message: `A cron in this release runs every ${plural(crons.shortestMinutes, "minute")}; the ${planName} plan runs crons at most every ${plural(floor, "minute")}. Schedule it less often.`,
        extra: { requested: crons.shortestMinutes },
      });
    }
    const others = await this.scheduledCrons(q, userId, crons.appId);
    const max = account.limits.scheduled_crons;
    if (others + crons.count <= max) return;
    throw quotaExceeded({
      limit: "scheduled_crons",
      used: others,
      max,
      plan: account.plan,
      message: `This release has ${plural(crons.count, "cron")}, and ${who.self ? "your" : "this app's owner's"} other apps have ${others}: more than the ${plural(max, "scheduled cron")} of the ${planName} plan. Remove crons (here or from other apps) first.`,
      extra: { requested: crons.count },
    });
  }

  /**
   * Before `app` becomes public. Read `app` after `lock`: a PR preview whose parent is public mirrors it and passes;
   * any other app counts against `public_apps`.
   */
  async assertCanMakePublic(
    q: DbQueries,
    app: { readonly id: string; readonly owner_user_id: string },
    who: Requester = SELF,
  ): Promise<void> {
    const mirrorsPublicParent = await q.get(
      `SELECT 1 AS x FROM pr_previews p JOIN apps parent ON parent.id = p.parent_app_id
       WHERE p.preview_app_id = ? AND parent.visibility = 'public' AND parent.state != 'deleted'`,
      app.id,
    );
    if (mirrorsPublicParent) return;
    const account = await this.account(app.owner_user_id, q);
    const used = await this.publicApps(q, app.owner_user_id, app.id);
    const max = account.limits.public_apps;
    if (used < max) return;
    throw quotaExceeded({
      limit: "public_apps",
      used,
      max,
      plan: account.plan,
      message: `${who.self ? "You have" : "This app's owner has"} ${used} of ${plural(max, "public app")} on the ${PLANS[account.plan].name} plan. Make one of them private (or share it with the organization or specific people) first.`,
    });
  }

  /** The cap on the owner's database apps awake at once (their plan's; an unknown owner: the default plan's). */
  async awakeContainerLimit(q: DbQueries, ownerEmail: string): Promise<{ readonly plan: PlanId; readonly max: number }> {
    const account = await this.accountByEmail(ownerEmail, q);
    const plan = account?.plan ?? DEFAULT_PLAN;
    return { plan, max: account?.limits.awake_containers ?? PLANS[plan].limits.awake_containers };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Operator changes (scripts/ops/quota.ts), audited under `account:<user id>`.

  async setPlan(userId: string, plan: string, operator: string, reason: string): Promise<QuotaAccount> {
    if (!isPlanId(plan)) {
      throw new DomainError("unknown_plan", 400, `unknown plan '${plan}' (one of ${Object.keys(PLANS).join(", ")})`);
    }
    return this.db.transaction(async (tx) => {
      const before = await this.account(userId, tx);
      await tx.run("UPDATE users SET plan = ? WHERE id = ?", plan, userId);
      await this.audit.record(
        `account:${userId}`,
        operator,
        "operator",
        "account.plan.changed",
        `Plan ${before.plan} -> ${plan}${reason ? `: ${reason}` : ""}`,
        { from: before.plan, to: plan, reason },
        tx,
      );
      return this.account(userId, tx);
    });
  }

  /** Replaces the account's overrides with `overrides` (validated by the caller, see `validateOverrides`). */
  async setOverrides(userId: string, overrides: QuotaOverrides, operator: string, reason: string): Promise<QuotaAccount> {
    return this.db.transaction(async (tx) => {
      const before = await this.account(userId, tx);
      await tx.run("UPDATE users SET quota_overrides_json = ? WHERE id = ?", JSON.stringify(overrides), userId);
      await this.audit.record(
        `account:${userId}`,
        operator,
        "operator",
        "account.quota_overrides.changed",
        `Quota overrides ${JSON.stringify(before.overrides)} -> ${JSON.stringify(overrides)}${reason ? `: ${reason}` : ""}`,
        { from: before.overrides, to: overrides, reason },
        tx,
      );
      return this.account(userId, tx);
    });
  }
}
