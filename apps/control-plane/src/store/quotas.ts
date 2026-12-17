import { billingConfigured, billingPageUrl, parsePolarConfig, type PolarConfig } from "../billing-config.ts";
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
/**
 * How long a static build that may still be running in CodeBuild unseen (`release_builds.may_still_run`) counts as
 * running whatever its row says: its CodeBuild queue wait and timeout (15 + 10 minutes, easier-dataplane.yaml) and a
 * margin. After it, its reservation follows the row again.
 */
export const ORPHAN_DEADLINE_MS = 30 * MINUTE_MS;
/** A server release whose build row doesn't exist yet (being started) holds its reservation this long at most. */
const PENDING_BUILD_MS = 15 * MINUTE_MS;

/** Where people ask for a higher limit than their plan's: a public GitHub issue form (no email needed). */
export const DEFAULT_UPGRADE_URL = "https://github.com/Siemko/easier/issues/new?template=limit-increase.yml";

export interface QuotaAccount {
  readonly userId: string;
  readonly email: string;
  readonly plan: PlanId;
  readonly limits: PlanLimits;
  readonly overrides: QuotaOverrides;
  /** The subscription's status as billing last derived it ('' none; `BillingSummary.status`). */
  readonly billingStatus: string;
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

/** The account's subscription as billing last derived it (store/billing.ts), for people. */
export interface BillingSummary {
  /** Checkout and the customer portal are available (billing is configured). */
  readonly enabled: boolean;
  /** '' never subscribed, 'active', 'past_due' (a payment failed; Pro limits until `grace_until`), 'ended'. */
  readonly status: "" | "active" | "past_due" | "ended";
  /** The paid period's end (ISO), while subscribed. */
  readonly period_end: string | null;
  /** The subscription ends at `period_end` (canceled, not renewing). */
  readonly cancel_at_period_end: boolean;
  /** Until when Pro limits stay after a failed payment or the subscription's end (ISO; null: no grace period). */
  readonly grace_until: string | null;
  readonly interval: "" | "month" | "year";
  /**
   * A Polar customer of ours: a subscription is recorded for the account (in any state, an incomplete one whose payment
   * needs fixing too) or its customer id. The customer portal is available to them.
   */
  readonly customer: boolean;
  /** The intervals checkout offers ("year" only when a yearly product is configured). */
  readonly intervals: readonly ("month" | "year")[];
  /** Pro's limits (`PLANS.pro`), for the upgrade offer; present while billing is on. */
  readonly pro?: { readonly name: string; readonly limits: PlanLimits };
}

export interface UsageReport {
  readonly plan: { readonly id: PlanId; readonly name: string };
  readonly limits: readonly LimitUsage[];
  readonly upgrade_url?: string;
  /** "pro": `upgrade_url` is the dashboard's upgrade (billing on, the account on Free). */
  readonly upgrade_plan?: "pro";
  /** Present while billing is configured, or once the account had a subscription. */
  readonly billing?: BillingSummary;
}

/**
 * Who is refused: the account itself (`self`), or someone acting on another account's app (an editor deploying, a
 * teammate sharing): then the message speaks of "this app's owner".
 */
export interface Requester {
  readonly self: boolean;
}

const SELF: Requester = { self: true };

/** `EASIER_POLAR` parsed (null when unset or malformed: the control plane refuses to start with a malformed one). */
function polarConfigOrNull(): PolarConfig | null {
  try {
    return parsePolarConfig(process.env["EASIER_POLAR"]);
  } catch {
    return null;
  }
}

/**
 * Where people raise their limits: `EASIER_UPGRADE_URL` (the control-plane stack's `UpgradeUrl`), by default the
 * "Request a higher limit" issue form; set to an empty string for none.
 */
export function upgradeUrl(): string | undefined {
  const configured = process.env["EASIER_UPGRADE_URL"];
  if (configured === undefined) return DEFAULT_UPGRADE_URL;
  return configured.trim() || undefined;
}

/**
 * Where an account on `plan` raises its limits: with billing on (`EASIER_POLAR`), on Free or on Pro whose subscription
 * ended (its grace period: subscribing again keeps Pro), the dashboard's upgrade to Pro (`checkout`); on any other
 * plan, or with billing off, `upgradeUrl()` (asking for a higher limit).
 */
export function upgradeFor(
  plan: PlanId,
  billingStatus = "",
): { readonly url: string | undefined; readonly checkout: boolean } {
  if (billingConfigured() && (plan === "free" || (plan === "pro" && billingStatus === "ended"))) {
    return { url: billingPageUrl(), checkout: true };
  }
  return { url: upgradeUrl(), checkout: false };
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
  /** Who is refused: only the account's owner can upgrade it (someone else is told to ask them). */
  readonly who?: Requester;
  /** The account's subscription status (`QuotaAccount.billingStatus`): Pro whose subscription ended is offered checkout. */
  readonly billingStatus?: string;
}): DomainError {
  const upgrade = upgradeFor(input.plan, input.billingStatus ?? "");
  // An editor deploying to someone's app can't upgrade that account: no checkout link for them.
  const owner = input.who?.self !== false;
  const checkout = upgrade.checkout && owner;
  const url = upgrade.checkout && !owner ? undefined : upgrade.url;
  const how = checkout
    ? ` Pro has higher limits: upgrade in Settings, ${url}`
    : upgrade.checkout
      ? " Pro has higher limits: ask the app's owner to upgrade."
      : url
        ? ` To raise the limit, request a higher one: ${url}`
        : " To raise the limit, ask the Easier team.";
  return new DomainError("quota_exceeded", LIMIT_INFO[input.limit].status, `${input.message}${how}`, {
    limit: input.limit,
    used: input.used,
    max: input.max,
    plan: input.plan,
    ...(url ? { upgrade_url: url } : {}),
    ...(checkout ? { upgrade_plan: "pro" } : {}),
    ...input.extra,
  });
}

export function isQuotaExceeded(err: unknown): err is DomainError {
  return err instanceof DomainError && err.code === "quota_exceeded";
}

/** The owner's database apps awake at once are at their plan's cap (container wake, deploy, always on). */
export function awakeContainersExceeded(
  used: number,
  max: number,
  plan: PlanId,
  who: Requester = SELF,
  billingStatus = "",
): DomainError {
  return quotaExceeded({
    billingStatus,
    limit: "awake_containers",
    used,
    max,
    plan,
    message: `${who.self ? "You already have" : "This app's owner already has"} ${used} of ${max} database apps awake on the ${PLANS[plan].name} plan; let one sleep or pause it first.`,
    extra: { scope: "owner" },
    who,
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
      billingStatus: row ? String(row["billing_status"] ?? "") : "",
    };
  }

  /** The account's plan and limits (an unknown user: the default plan). */
  async account(userId: string, q: DbQueries = this.db): Promise<QuotaAccount> {
    const row = await q.get<Record<string, unknown>>(
      "SELECT id, email, plan, quota_overrides_json, billing_status FROM users WHERE id = ?",
      userId,
    );
    return this.accountFrom(row, userId);
  }

  async accountByEmail(email: string, q: DbQueries = this.db): Promise<QuotaAccount | null> {
    const row = await q.get<Record<string, unknown>>(
      "SELECT id, email, plan, quota_overrides_json, billing_status FROM users WHERE email = ?",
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
   * build is being started, count at least `BUILD_RESERVATION_MINUTES` (their reservation) until they end. A static
   * build that may still be running unseen (accepted by CodeBuild, never tracked, not stopped: `may_still_run`) counts as
   * running, even if a newer deploy superseded its row, until the reconcile loop sees it end or `ORPHAN_DEADLINE_MS`.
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
      may_still_run: number | string | null;
    }>(
      `SELECT r.created_at AS release_at, b.status, b.created_at, b.built_at, b.finished_at, b.updated_at, b.may_still_run
       FROM releases r JOIN apps a ON a.id = r.app_id LEFT JOIN release_builds b ON b.release_id = r.id
       WHERE a.owner_user_id = ? AND r.created_at >= ?
         AND (r.runtime_tier IN ('serverless', 'container') OR b.output_key != '')`,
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
        // Possibly still running in CodeBuild unseen: running, whatever the row says (a newer deploy superseding it only
        // ends its row), until its deadline.
        const unseen = Number(r.may_still_run ?? 0) === 1 && now - start < ORPHAN_DEADLINE_MS;
        const running = unseen || r.status === "queued" || r.status === "building";
        const endIso = unseen ? null : r.built_at || (running ? null : r.finished_at || r.updated_at);
        end = endIso ? Date.parse(endIso) : Math.max(now, start + BUILD_RESERVATION_MS);
        if (unseen) end = Math.min(end, start + ORPHAN_DEADLINE_MS);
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
   * After a release's recorded size changed (a built static site: its output replaced its source): refuses (402
   * `storage_bytes`) when the account's stored bytes, this release's new size included, exceed its plan. Run in the
   * transaction that updated the size, under the account's lock, so the refusal undoes the change.
   */
  async assertStorageWithin(q: DbQueries, userId: string, releaseBytes: number, who: Requester = SELF): Promise<void> {
    const account = await this.account(userId, q);
    const stored = await this.storageBytes(q, userId);
    const maxBytes = account.limits.storage_bytes;
    if (stored <= maxBytes) return;
    const planName = PLANS[account.plan].name;
    throw quotaExceeded({
      limit: "storage_bytes",
      used: stored - releaseBytes,
      max: maxBytes,
      plan: account.plan,
      billingStatus: account.billingStatus,
      who,
      message: `The built site (${formatQuantity("storage_bytes", releaseBytes)}) would take ${who.self ? "your" : "this app's owner's"} storage to ${formatQuantity("storage_bytes", stored)}, over the ${formatQuantity("storage_bytes", maxBytes)} of the ${planName} plan. Each app keeps its last 10 releases; delete apps you no longer need to free space.`,
      extra: { requested: releaseBytes },
    });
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

  /**
   * The owner's apps kept always on (not deleted; paused ones too: they keep the flag), grandfathered ones included
   * (kept always on before the limit existed: they count, but a downgrade never turns them off).
   */
  async alwaysOnApps(q: DbQueries, userId: string, exceptAppId = ""): Promise<number> {
    const row = await q.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM apps WHERE owner_user_id = ? AND state != 'deleted' AND always_on = 1 AND id != ?",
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
      always_on_apps: await this.alwaysOnApps(this.db, userId),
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
      build_minutes_per_month: `Builds of server apps and of static sites with a build script. A build in progress counts at least ${BUILD_RESERVATION_MINUTES} minutes until it ends. Static files deployed without a build don't use build minutes.`,
      public_apps: "Apps anyone with the link can open. A pull request preview of a public app doesn't count.",
      awake_containers: "Apps on containers (a database, Streamlit or Gradio) that are running now; sleeping apps don't count.",
      previews: "Preview apps of open pull requests; a preview is deleted when its pull request closes.",
      always_on_apps:
        "Container apps (a database, Streamlit or Gradio) you keep awake (they never sleep). Apps kept always on before this limit existed keep it.",
      scheduled_crons: `Crons in your apps' easier.toml that run on a schedule; pull request previews don't run theirs. Each runs at most every ${plural(account.limits.cron_min_interval_minutes, "minute")}.`,
    };
    const billing = await this.billingSummary(userId);
    const { url, checkout } = upgradeFor(account.plan, billing?.status ?? "");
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
      ...(checkout ? { upgrade_plan: "pro" as const } : {}),
      ...(billing ? { billing } : {}),
    };
  }

  /** The account's subscription as last derived (store/billing.ts): while billing is on, or once it had one. */
  async billingSummary(userId: string, q: DbQueries = this.db): Promise<BillingSummary | null> {
    const row = await q.get<Record<string, unknown>>(
      `SELECT billing_status, billing_period_end, billing_grace_until, billing_cancel_at_period_end, billing_interval,
         billing_customer_id, EXISTS (SELECT 1 FROM billing_subscriptions WHERE user_id = ?) AS has_subscription
       FROM users WHERE id = ?`,
      userId,
      userId,
    );
    const enabled = billingConfigured();
    const status = String(row?.["billing_status"] ?? "");
    if (!enabled && !status) return null;
    const at = (v: unknown) => (Number(v) > 0 ? new Date(Number(v)).toISOString() : null);
    const interval = String(row?.["billing_interval"] ?? "");
    const yearly = enabled && !!polarConfigOrNull()?.products.year;
    return {
      enabled,
      status: (["active", "past_due", "ended"].includes(status) ? status : "") as BillingSummary["status"],
      period_end: at(row?.["billing_period_end"]),
      cancel_at_period_end: Number(row?.["billing_cancel_at_period_end"] ?? 0) === 1,
      grace_until: at(row?.["billing_grace_until"]),
      interval: interval === "month" || interval === "year" ? interval : "",
      customer: !!row?.["billing_customer_id"] || Number(row?.["has_subscription"] ?? 0) === 1 || row?.["has_subscription"] === true,
      intervals: enabled ? (yearly ? ["month", "year"] : ["month"]) : [],
      ...(enabled ? { pro: { name: PLANS.pro.name, limits: PLANS.pro.limits } } : {}),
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
        billingStatus: account.billingStatus,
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
      billingStatus: account.billingStatus,
      message: `You have ${used} of ${plural(max, "active app")} on the ${planName} plan. Delete an app you no longer need first.`,
    });
  }

  /**
   * Before a release of `bytes` bytes is created for an app of the account (`needsBuild`: a server release or a static site that is built, which
   * reserves `BUILD_RESERVATION_MINUTES` of the month's build minutes).
   */
  async assertCanDeploy(
    q: DbQueries,
    userId: string,
    release: { readonly bytes: number; readonly needsBuild: boolean; readonly crons?: CronDemand },
    who: Requester = SELF,
    app?: { readonly id: string; readonly created_at: string },
  ): Promise<void> {
    const now = this.clock();
    const account = await this.account(userId, q);
    const planName = PLANS[account.plan].name;
    if (app) await this.assertAppWithinPlan(q, account, app, who);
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
        billingStatus: account.billingStatus,
        who,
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
        billingStatus: account.billingStatus,
        who,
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
        billingStatus: account.billingStatus,
          who,
          message: thisMonth
            ? `${who.self ? "Your" : "This app's owner's"} builds used ${minutes} of ${maxMinutes} build minutes this month on the ${planName} plan, and a build needs ${needed} free. Deploys without a build still work; build minutes reset ${humanizeIn(to - now)} (${new Date(to).toISOString().slice(0, 10)}).`
            : `${who.self ? "Your" : "This app's owner's"} builds already have ${minutes} of ${maxMinutes} build minutes of next month (from ${new Date(from).toISOString().slice(0, 10)}) on the ${planName} plan, and a build starting now needs ${needed} of them. Deploys without a build still work.`,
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
   * After the account's limit went below its apps (a downgrade, an operator lowering it), its oldest apps up to the
   * limit stay deployable and the newer ones are refused (nothing is deleted or stopped; they keep serving their live
   * release): `active_apps`, or `previews` for a PR preview. Ordered by creation (then id), so it's always the same
   * apps, and deleting any app moves the newest refused one back within the limit.
   */
  private async assertAppWithinPlan(
    q: DbQueries,
    account: QuotaAccount,
    app: { readonly id: string; readonly created_at: string },
    who: Requester,
  ): Promise<void> {
    const preview = !!(await q.get("SELECT 1 AS x FROM pr_previews WHERE preview_app_id = ?", app.id));
    const limit: QuotaLimit = preview ? "previews" : "active_apps";
    const max = account.limits[limit];
    const kind = preview ? "id IN (SELECT preview_app_id FROM pr_previews)" : NOT_PREVIEW;
    const older = await q.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM apps WHERE owner_user_id = ? AND state != 'deleted' AND ${kind}
         AND (created_at < ? OR (created_at = ? AND id < ?))`,
      account.userId,
      app.created_at,
      app.created_at,
      app.id,
    );
    if (Number(older?.n ?? 0) < max) return;
    const used = preview ? await this.openPreviews(q, account.userId) : await this.activeApps(q, account.userId);
    const planName = PLANS[account.plan].name;
    const whose = who.self ? "You have" : "This app's owner has";
    throw quotaExceeded({
      limit,
      used,
      max,
      plan: account.plan,
      billingStatus: account.billingStatus,
      who,
      message: preview
        ? `${whose} ${used} open pull request previews and the ${planName} plan allows ${max}; only the ${max} oldest can be deployed. Close or merge older pull requests first. Nothing was deleted.`
        : `${whose} ${used} active apps and the ${planName} plan allows ${max}; only the ${max} oldest can be deployed, and this app is newer. Delete apps you no longer need first. Nothing was deleted: this app keeps serving its current release.`,
      extra: { scope: "app" },
    });
  }

  /**
   * Before `app` is kept always on: `always_on_apps` (the app itself, already on, doesn't count against itself).
   */
  async assertCanKeepAlwaysOn(
    q: DbQueries,
    app: { readonly id: string; readonly owner_user_id: string },
    who: Requester = SELF,
  ): Promise<void> {
    const account = await this.account(app.owner_user_id, q);
    const used = await this.alwaysOnApps(q, app.owner_user_id, app.id);
    const max = account.limits.always_on_apps;
    if (used < max) return;
    const planName = PLANS[account.plan].name;
    throw quotaExceeded({
      limit: "always_on_apps",
      used,
      max,
      plan: account.plan,
      billingStatus: account.billingStatus,
      who,
      message:
        max === 0
          ? `The ${planName} plan doesn't keep apps always on: they sleep when idle and wake on the next visit.`
          : `${who.self ? "You keep" : "This app's owner keeps"} ${used} of ${plural(max, "always-on app")} on the ${planName} plan; turn always on off for one of them first.`,
    });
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
        billingStatus: account.billingStatus,
        who,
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
      billingStatus: account.billingStatus,
      who,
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
      billingStatus: account.billingStatus,
      who,
      message: `${who.self ? "You have" : "This app's owner has"} ${used} of ${plural(max, "public app")} on the ${PLANS[account.plan].name} plan. Make one of them private (or share it with the organization or specific people) first.`,
    });
  }

  /** The cap on the owner's database apps awake at once (their plan's; an unknown owner: the default plan's). */
  async awakeContainerLimit(
    q: DbQueries,
    ownerEmail: string,
  ): Promise<{ readonly plan: PlanId; readonly max: number; readonly billingStatus: string }> {
    const account = await this.accountByEmail(ownerEmail, q);
    const plan = account?.plan ?? DEFAULT_PLAN;
    return {
      plan,
      max: account?.limits.awake_containers ?? PLANS[plan].limits.awake_containers,
      billingStatus: account?.billingStatus ?? "",
    };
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
