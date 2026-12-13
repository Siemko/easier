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
  QUOTA_LIMITS,
  type PlanId,
  type PlanLimits,
  type QuotaLimit,
  type QuotaOverrides,
} from "../plans.ts";
import type { AuditLog } from "./audit.ts";

const DAY_MS = 24 * 60 * 60_000;
/** A single build never counts for more than this (a row whose end was never recorded). */
const MAX_BUILD_MS = 60 * 60_000;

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

/** Where people raise their limits (billing, issue #7), when configured: `EASIER_UPGRADE_URL`. */
export function upgradeUrl(): string | undefined {
  return process.env["EASIER_UPGRADE_URL"]?.trim() || undefined;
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
  const how = url ? ` To raise the limit, upgrade your plan: ${url}` : " To raise the limit, ask the Easier team.";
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

/** The owner's awake apps with persistent storage are at their plan's cap (container wake, deploy, always on). */
export function awakeContainersExceeded(used: number, max: number, plan: PlanId): DomainError {
  return quotaExceeded({
    limit: "awake_containers",
    used,
    max,
    plan,
    message: `You already have ${used} of ${max} awake apps with persistent storage on the ${PLANS[plan].name} plan; let one sleep or stop it first.`,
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
 * Per-account usage against the account's plan limits, and the checks that enforce them. Checks that must not let two
 * concurrent requests both pass at the boundary run inside the caller's transaction after `lock` (a row lock on the
 * account's user row on Postgres; SQLite transactions are serialized), and count what that transaction will add.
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

  // ---------------------------------------------------------------------------------------------------------------
  // Usage

  async activeApps(q: DbQueries, userId: string): Promise<number> {
    const row = await q.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM apps WHERE owner_user_id = ? AND state != 'deleted'",
      userId,
    );
    return Number(row?.n ?? 0);
  }

  /** Releases created for the account's apps in the last 24 hours (every channel), and the oldest one's time. */
  async recentDeploys(q: DbQueries, userId: string, now: number): Promise<{ readonly count: number; readonly oldest: number | null }> {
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
   * Build minutes of the account's server releases this calendar month (UTC), rounded up: from the build's creation
   * until its image was ready (`built_at`), else until it ended; a build still running counts until now.
   */
  async buildMinutes(q: DbQueries, userId: string, now: number): Promise<number> {
    const rows = await q.all<{
      status: string;
      created_at: string;
      built_at: string | null;
      finished_at: string | null;
      updated_at: string;
    }>(
      `SELECT b.status, b.created_at, b.built_at, b.finished_at, b.updated_at
       FROM release_builds b JOIN apps a ON a.id = b.app_id
       WHERE a.owner_user_id = ? AND b.created_at >= ?`,
      userId,
      new Date(startOfMonth(now)).toISOString(),
    );
    let ms = 0;
    for (const b of rows) {
      const start = Date.parse(b.created_at);
      const running = b.status === "queued" || b.status === "building";
      const endIso = b.built_at || (running ? null : b.finished_at || b.updated_at);
      const end = endIso ? Date.parse(endIso) : now;
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) ms += Math.min(end - start, MAX_BUILD_MS);
    }
    return Math.ceil(ms / 60_000);
  }

  /** Bytes of every release of the account's apps that aren't deleted (rollback targets are kept). */
  async storageBytes(q: DbQueries, userId: string): Promise<number> {
    const row = await q.get<{ n: number | string | null }>(
      `SELECT COALESCE(SUM(r.bytes), 0) AS n FROM releases r JOIN apps a ON a.id = r.app_id
       WHERE a.owner_user_id = ? AND a.state != 'deleted'`,
      userId,
    );
    return Number(row?.n ?? 0);
  }

  /** Public apps (not deleted); a PR preview mirrors its parent's visibility and doesn't count. */
  async publicApps(q: DbQueries, userId: string, exceptAppId = ""): Promise<number> {
    const row = await q.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM apps
       WHERE owner_user_id = ? AND state != 'deleted' AND visibility = 'public' AND id != ?
         AND id NOT IN (SELECT preview_app_id FROM pr_previews)`,
      userId,
      exceptAppId,
    );
    return Number(row?.n ?? 0);
  }

  /** Apps with persistent storage holding a capacity slot (awake, starting, or kept awake). */
  async awakeContainers(q: DbQueries, ownerEmail: string): Promise<number> {
    const row = await q.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM container_services c JOIN apps a ON a.id = c.app_id
       WHERE c.capacity_reserved = 1 AND a.owner_email = ?`,
      ownerEmail,
    );
    return Number(row?.n ?? 0);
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
    };
    const resets: Partial<Record<QuotaLimit, string>> = {
      ...(deploys.oldest !== null ? { deploys_per_day: new Date(deploys.oldest + DAY_MS).toISOString() } : {}),
      build_minutes_per_month: new Date(startOfNextMonth(now)).toISOString(),
    };
    const notes: Partial<Record<QuotaLimit, string>> = {
      storage_bytes: "Files of your apps' releases (kept for rollback). Data in apps' SQLite databases isn't counted yet.",
      build_minutes_per_month: "Builds of server apps. Static deploys don't use build minutes.",
      public_apps: "Apps anyone with the link can open. Pull request previews don't count.",
      awake_containers: "Apps with persistent storage that are running now; sleeping apps don't count.",
    };
    const url = upgradeUrl();
    return {
      plan: { id: account.plan, name: PLANS[account.plan].name },
      limits: QUOTA_LIMITS.map((name) => ({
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

  /** Before creating (or restoring) an app of the account. */
  async assertCanAddApp(q: DbQueries, userId: string): Promise<void> {
    const account = await this.account(userId, q);
    const used = await this.activeApps(q, userId);
    const max = account.limits.active_apps;
    if (used < max) return;
    throw quotaExceeded({
      limit: "active_apps",
      used,
      max,
      plan: account.plan,
      message: `You have ${used} of ${plural(max, "active app")} on the ${PLANS[account.plan].name} plan. Delete an app you no longer need first.`,
    });
  }

  /** Before a release of `bytes` bytes is created for an app of the account (`needsBuild`: a server release). */
  async assertCanDeploy(
    q: DbQueries,
    userId: string,
    release: { readonly bytes: number; readonly needsBuild: boolean },
  ): Promise<void> {
    const now = this.clock();
    const account = await this.account(userId, q);
    const planName = PLANS[account.plan].name;
    const deploys = await this.recentDeploys(q, userId, now);
    const maxDeploys = account.limits.deploys_per_day;
    if (deploys.count >= maxDeploys) {
      const retryAt = (deploys.oldest ?? now) + DAY_MS;
      throw quotaExceeded({
        limit: "deploys_per_day",
        used: deploys.count,
        max: maxDeploys,
        plan: account.plan,
        message: `You deployed ${plural(deploys.count, "time")} in the last 24 hours, the most the ${planName} plan allows. You can deploy again after ${new Date(retryAt).toISOString()}.`,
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
        message: `This release (${formatQuantity("storage_bytes", release.bytes)}) would take your apps' storage to ${formatQuantity("storage_bytes", stored + release.bytes)}, over the ${formatQuantity("storage_bytes", maxBytes)} of the ${planName} plan. Delete apps you no longer need first.`,
        extra: { requested: release.bytes },
      });
    }
    if (release.needsBuild) {
      const minutes = await this.buildMinutes(q, userId, now);
      const maxMinutes = account.limits.build_minutes_per_month;
      if (minutes >= maxMinutes) {
        const resetsAt = new Date(startOfNextMonth(now)).toISOString();
        throw quotaExceeded({
          limit: "build_minutes_per_month",
          used: minutes,
          max: maxMinutes,
          plan: account.plan,
          message: `Your server app builds used ${minutes} of ${maxMinutes} build minutes this month on the ${planName} plan. Static deploys still work; build minutes reset on ${resetsAt.slice(0, 10)}.`,
          extra: { resets_at: resetsAt },
        });
      }
    }
  }

  /** Before `app` becomes public (not for a PR preview, which mirrors its parent). */
  async assertCanMakePublic(q: DbQueries, app: { readonly id: string; readonly owner_user_id: string }): Promise<void> {
    const preview = await q.get("SELECT 1 AS x FROM pr_previews WHERE preview_app_id = ?", app.id);
    if (preview) return;
    const account = await this.account(app.owner_user_id, q);
    const used = await this.publicApps(q, app.owner_user_id, app.id);
    const max = account.limits.public_apps;
    if (used < max) return;
    throw quotaExceeded({
      limit: "public_apps",
      used,
      max,
      plan: account.plan,
      message: `You have ${used} of ${plural(max, "public app")} on the ${PLANS[account.plan].name} plan. Make one of them private (or share it with your organization or specific people) first.`,
    });
  }

  /** The cap on the owner's awake apps with persistent storage (their plan's; an unknown owner: the default plan's). */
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
