import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { isBilledPlan, type PlanId } from "../plans.ts";
import type { AuditLog } from "./audit.ts";
import { compareAppIds } from "./deploy-fence.ts";
import type { Quotas } from "./quotas.ts";

/**
 * Billing's records (docs/operations/billing.md): the latest state of each Polar subscription, the webhook deliveries
 * already processed, and what an account's subscriptions add up to (its plan, on the user row).
 *
 * Every change to an account runs in one transaction under the account's lock (`Quotas.lock`, the row lock quota
 * checks take): the subscription's new state, the derived plan and status, the audit, and the always-on apps a
 * downgrade turns off commit together, so a quota check sees either the old plan or the new one with its effects.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long Pro limits stay after a failed payment, or after the subscription ended (the owner's decision: 7 days). */
export const GRACE_MS = 7 * DAY_MS;

/** A Polar subscription as billing keeps it: times in ms (0: none). */
export interface SubscriptionSnapshot {
  readonly id: string;
  /** Our user id: the Polar customer's `external_id` ('' when the customer has none; then found by `customerId`). */
  readonly userId: string;
  readonly customerId: string;
  readonly productId: string;
  /** Polar's status: incomplete, incomplete_expired, trialing, active, past_due, canceled, unpaid, paused, trial_ended. */
  readonly status: string;
  readonly cancelAtPeriodEnd: boolean;
  readonly currentPeriodEnd: number;
  /** The current period's start (Polar's `current_period_start`; 0 when unknown, and on recorded states). */
  readonly currentPeriodStart?: number;
  /** When it went past due (Polar's `past_due_at`; else when we first saw it past due). */
  readonly pastDueAt: number;
  readonly endedAt: number;
  /** Polar's `modified_at` (else `created_at`) in ms, for time arithmetic (a grace period's start). */
  readonly modifiedAt: number;
  /**
   * The same in microseconds, Polar's full precision: the version. A state replaces the recorded one only if it's
   * strictly newer (an older or equal one changes nothing).
   */
  readonly modifiedUs: number;
  /**
   * Recorded states only: when the subscription was last recorded paid (active or trialing; this state's modification
   * time), kept through later states. A `past_due_at` not after it is from a failure that recovered: stale.
   */
  readonly recoveredAt?: number;
}

/** Without a known period (no `current_period_start`): a month, the shortest interval Pro is sold by. */
const DEFAULT_PERIOD_MS = 31 * DAY_MS;

/** The products that give Pro (EASIER_POLAR), and which interval each is; `legacy`: former Pro products (no interval). */
export interface ProProducts {
  readonly month: string;
  readonly year?: string;
  readonly legacy?: readonly string[];
}

/** Every product that gives Pro. */
export function proProductIds(products: ProProducts): string[] {
  return [products.month, ...(products.year ? [products.year] : []), ...(products.legacy ?? [])];
}

export type BillingStatus = "" | "active" | "past_due" | "ended";

/** What an account's subscriptions add up to. */
export interface DerivedBilling {
  readonly plan: "free" | "pro";
  readonly status: BillingStatus;
  readonly periodEnd: number;
  readonly cancelAtPeriodEnd: boolean;
  /** Pro limits stay until then though nothing is paid for now (a failed payment, an ended subscription); 0: none. */
  readonly graceUntil: number;
  readonly interval: "" | "month" | "year";
}

const GOOD = new Set(["active", "trialing"]);
const UNPAID = new Set(["past_due", "unpaid"]);
const OVER = new Set(["canceled", "paused"]);
/** Polar's statuses after which a subscription can't charge again (Polar reports a revoked one as `canceled`). */
const TERMINAL = new Set(["canceled", "revoked", "incomplete_expired"]);

/** A subscription that isn't over in Polar's terms: it may still charge (or charge again once its payment is fixed). */
export function isOpenSubscription(sub: Pick<SubscriptionSnapshot, "status">): boolean {
  return !TERMINAL.has(sub.status);
}

/** Whether a subscription is paid for now (active or trialing). */
export function isPaidSubscription(sub: Pick<SubscriptionSnapshot, "status">): boolean {
  return GOOD.has(sub.status);
}

/**
 * The account's plan from its subscriptions at `now`. Pro while a Pro subscription is active; for `GRACE_MS` after one
 * stopped being paid (from when its payment failed, else from its end), Pro still, with status `past_due` or `ended`;
 * then Free (`ended`). Subscriptions that were never paid (incomplete) and other products count for nothing.
 */
export function deriveBilling(subs: readonly SubscriptionSnapshot[], products: ProProducts, now: number): DerivedBilling {
  // null: not a Pro product; '': a legacy one (it gives Pro; its interval isn't known).
  const intervalOf = (productId: string): "month" | "year" | "" | null =>
    productId === products.month
      ? "month"
      : products.year && productId === products.year
        ? "year"
        : products.legacy?.includes(productId)
          ? ""
          : null;
  const pro = subs.filter((s) => intervalOf(s.productId) !== null);
  const active = pro.filter((s) => GOOD.has(s.status));
  if (active.length > 0) {
    // Several at once (a second checkout): the one paid furthest ahead; it cancels only if every one does.
    const latest = active.reduce((a, b) => (b.currentPeriodEnd > a.currentPeriodEnd ? b : a));
    return {
      plan: "pro",
      status: "active",
      periodEnd: latest.currentPeriodEnd,
      cancelAtPeriodEnd: active.every((s) => s.cancelAtPeriodEnd),
      graceUntil: 0,
      interval: intervalOf(latest.productId) ?? "",
    };
  }
  let best: { sub: SubscriptionSnapshot; until: number; unpaid: boolean } | null = null;
  for (const s of pro) {
    const unpaid = UNPAID.has(s.status);
    if (!unpaid && !OVER.has(s.status)) continue;
    // A payment that failed before the end starts the grace period: the end doesn't extend it (`record` keeps the
    // failure's time on the ended state unless a recovery was recorded after it).
    const from = s.pastDueAt || (unpaid ? s.modifiedAt : s.endedAt || s.modifiedAt);
    const until = from + GRACE_MS;
    if (!best || until > best.until) best = { sub: s, until, unpaid };
  }
  if (best && best.until > now) {
    return {
      plan: "pro",
      status: best.unpaid ? "past_due" : "ended",
      periodEnd: best.sub.currentPeriodEnd,
      cancelAtPeriodEnd: best.sub.cancelAtPeriodEnd,
      graceUntil: best.until,
      interval: intervalOf(best.sub.productId) ?? "",
    };
  }
  const hadPro = pro.some((s) => GOOD.has(s.status) || UNPAID.has(s.status) || OVER.has(s.status));
  return { plan: "free", status: hadPro ? "ended" : "", periodEnd: 0, cancelAtPeriodEnd: false, graceUntil: 0, interval: "" };
}

/** What `apply` did to the account. */
export interface AccountChange {
  readonly userId: string;
  /** The stored plan before and after (unchanged for an operator's plan, e.g. `internal`). */
  readonly from: PlanId | string;
  readonly to: PlanId | string;
  readonly billing: DerivedBilling;
  /** Always-on apps turned back to sleeping when idle (over the new plan's `always_on_apps`). */
  readonly alwaysOnOff: readonly string[];
  /**
   * The account's Pro subscriptions paid for now (active or trialing). More than one (two checkouts that both went
   * through, e.g. two tabs): it pays twice, and an operator refunds and revokes one (billing.md).
   */
  readonly paidProSubscriptions: readonly string[];
}

function snapshotFrom(row: Record<string, unknown>): SubscriptionSnapshot {
  return {
    id: String(row["id"]),
    userId: String(row["user_id"]),
    customerId: String(row["customer_id"] ?? ""),
    productId: String(row["product_id"]),
    status: String(row["status"]),
    cancelAtPeriodEnd: Number(row["cancel_at_period_end"]) === 1,
    currentPeriodEnd: Number(row["current_period_end"] ?? 0),
    pastDueAt: Number(row["past_due_at"] ?? 0),
    endedAt: Number(row["ended_at"] ?? 0),
    modifiedAt: Math.floor(Number(row["modified_us"] ?? 0) / 1000),
    modifiedUs: Number(row["modified_us"] ?? 0),
    recoveredAt: Number(row["recovered_at"] ?? 0),
  };
}

export class BillingStore {
  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
    private readonly quotas: Quotas,
  ) {}

  /** The user a Polar customer is: by its external id (our user id), else the customer id recorded earlier. */
  async resolveUser(q: DbQueries, sub: Pick<SubscriptionSnapshot, "userId" | "customerId">): Promise<string | null> {
    if (sub.userId) {
      const row = await q.get<{ id: string }>("SELECT id FROM users WHERE id = ?", sub.userId);
      if (row) return row.id;
    }
    if (sub.customerId) {
      const row = await q.get<{ id: string }>("SELECT id FROM users WHERE billing_customer_id = ?", sub.customerId);
      if (row) return row.id;
    }
    return null;
  }

  /**
   * Inside the transaction processing a webhook delivery: records its id (Polar's `webhook-id`, the same on every
   * retry and redelivery). False when it was processed already (then nothing else happens). On Postgres a concurrent
   * delivery of the same id waits for this one's commit, then sees it.
   */
  async claimEvent(tx: DbQueries, id: string, type: string, now: number): Promise<boolean> {
    const { changes } = await tx.run(
      "INSERT INTO billing_events (id, type, received_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
      id,
      type,
      now,
    );
    return changes === 1;
  }

  async setEventOutcome(tx: DbQueries, id: string, outcome: string): Promise<void> {
    await tx.run("UPDATE billing_events SET outcome = ? WHERE id = ?", outcome.slice(0, 200), id);
  }

  async eventOutcome(id: string): Promise<string | null> {
    const row = await this.db.get<{ outcome: string }>("SELECT outcome FROM billing_events WHERE id = ?", id);
    return row ? row.outcome : null;
  }

  /** Processed deliveries older than `before` (ms) are forgotten: Polar retries a delivery for about a day at most. */
  async pruneEvents(before: number): Promise<number> {
    return (await this.db.run("DELETE FROM billing_events WHERE received_at < ?", before)).changes;
  }

  async subscriptions(userId: string, q: DbQueries = this.db): Promise<SubscriptionSnapshot[]> {
    const rows = await q.all<Record<string, unknown>>(
      "SELECT * FROM billing_subscriptions WHERE user_id = ? ORDER BY id",
      userId,
    );
    return rows.map(snapshotFrom);
  }

  async subscription(id: string, q: DbQueries = this.db): Promise<SubscriptionSnapshot | null> {
    const row = await q.get<Record<string, unknown>>("SELECT * FROM billing_subscriptions WHERE id = ?", id);
    return row ? snapshotFrom(row) : null;
  }

  /** The user's subscriptions that aren't over in Polar's terms (checkout refuses a second one while there is any). */
  async openSubscriptions(userId: string, q: DbQueries = this.db): Promise<SubscriptionSnapshot[]> {
    return (await this.subscriptions(userId, q)).filter(isOpenSubscription);
  }

  /**
   * Subscriptions recorded as not over yet that the reconcile asks Polar about when its active list doesn't have them.
   * Not: ones Polar answered 404 for (`polar_gone_at`, until a webhook brings them back), and unpaid ones whose grace
   * period ended more than `staleAfterMs` before `now` (a paid one is always asked about: a missed end matters).
   */
  async subscriptionsToRecheck(now: number, staleAfterMs: number): Promise<string[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM billing_subscriptions WHERE status NOT IN ('canceled', 'revoked', 'incomplete_expired')
         AND polar_gone_at = 0 ORDER BY id`,
    );
    return rows
      .map(snapshotFrom)
      .filter((s) => GOOD.has(s.status) || (s.pastDueAt || s.modifiedAt) + GRACE_MS + staleAfterMs > now)
      .map((s) => s.id);
  }

  /** Polar answered 404 for the subscription: the reconcile stops asking (a later webhook of it clears this). */
  async markGone(id: string, now: number): Promise<void> {
    await this.db.run("UPDATE billing_subscriptions SET polar_gone_at = ? WHERE id = ?", now, id);
  }

  /**
   * Inside the transaction processing a state of subscription `id`, before anything else of it is read: serializes
   * every transaction recording that subscription until commit, including its first deliveries (no row to lock yet).
   * Postgres: a transaction advisory lock on the id's hash (a collision only serializes two subscriptions); SQLite
   * already runs one write transaction at a time.
   */
  async lockSubscription(tx: DbQueries, id: string): Promise<void> {
    if (this.db.kind !== "postgres") return;
    await tx.get("SELECT pg_advisory_xact_lock(hashtext(CAST(? AS TEXT))) AS locked", `easier.billing.subscription:${id}`);
  }

  /**
   * Records `sub` for `userId` (inside the caller's transaction, after `lockSubscription` and `Quotas.lock` of that
   * user and of the user it was recorded for before, if another) unless it isn't strictly newer than the recorded
   * state (`modified_us`, full precision): Polar's deliveries can arrive out of order, a retry can bring an old state
   * back, and the same version again changes nothing. The version check is part of the write itself (an upsert only
   * replacing an older version). Returns whether it was recorded.
   *
   * When it stopped being paid (`past_due_at`), while that matters:
   * - The recovery watermark (`recovered_at`) is the time of the last recorded paid state, kept through every later
   *   state. Polar keeps a `past_due_at` after a recovered payment: one not after the watermark is stale.
   * - The failure time established while unpaid (after the watermark) is kept through the unrecovered failure and the
   *   end that may follow it (Polar's, if earlier and not stale, wins).
   * - Unpaid: that failure time, else this state's time (first seen unpaid). Ended: that failure time, so the grace
   *   runs from it and the end doesn't extend it; Polar's `past_due_at` counts for an end only within one billing
   *   period before it (an older one is from a failure that recovered, even if the recovery was never recorded).
   *   Paid: none.
   */
  async record(tx: DbQueries, userId: string, sub: SubscriptionSnapshot, now: number): Promise<boolean> {
    const existing = await this.subscription(sub.id, tx);
    if (existing && existing.modifiedUs >= sub.modifiedUs) return false;
    const paid = GOOD.has(sub.status);
    const watermark = Math.max(
      existing?.recoveredAt ?? 0,
      existing && GOOD.has(existing.status) ? existing.modifiedAt : 0,
    );
    const recoveredAt = paid ? Math.max(watermark, sub.modifiedAt) : watermark;
    const established = existing && existing.pastDueAt > watermark ? existing.pastDueAt : 0;
    let reported = sub.pastDueAt > watermark ? sub.pastDueAt : 0;
    if (reported && OVER.has(sub.status)) {
      const period =
        sub.currentPeriodStart && sub.currentPeriodEnd > sub.currentPeriodStart
          ? sub.currentPeriodEnd - sub.currentPeriodStart
          : DEFAULT_PERIOD_MS;
      const end = sub.endedAt || sub.modifiedAt;
      if (end - reported > period) reported = 0;
    }
    const failedAt = established && reported ? Math.min(established, reported) : established || reported;
    const pastDueAt = UNPAID.has(sub.status) ? failedAt || sub.modifiedAt : OVER.has(sub.status) ? failedAt : 0;
    const { changes } = await tx.run(
      `INSERT INTO billing_subscriptions (id, user_id, customer_id, product_id, status, cancel_at_period_end,
         current_period_end, past_due_at, ended_at, modified_us, received_at, polar_gone_at, recovered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (id) DO UPDATE SET user_id = excluded.user_id, customer_id = excluded.customer_id,
         product_id = excluded.product_id, status = excluded.status, cancel_at_period_end = excluded.cancel_at_period_end,
         current_period_end = excluded.current_period_end, past_due_at = excluded.past_due_at,
         ended_at = excluded.ended_at, modified_us = excluded.modified_us, received_at = excluded.received_at,
         polar_gone_at = 0, recovered_at = excluded.recovered_at
       WHERE billing_subscriptions.modified_us < excluded.modified_us`,
      sub.id,
      userId,
      sub.customerId,
      sub.productId,
      sub.status,
      sub.cancelAtPeriodEnd ? 1 : 0,
      sub.currentPeriodEnd,
      pastDueAt,
      sub.endedAt,
      sub.modifiedUs,
      now,
      recoveredAt,
    );
    if (changes !== 1) return false;
    if (sub.customerId) {
      await tx.run(
        "UPDATE users SET billing_customer_id = ? WHERE id = ? AND billing_customer_id != ?",
        sub.customerId,
        userId,
        sub.customerId,
      );
    }
    return true;
  }

  /**
   * Derives the account's plan from its recorded subscriptions (inside the caller's transaction, after
   * `Quotas.lock`) and stores it: the billing columns always; `users.plan` only while it's a billed plan (an operator's
   * `internal` stays). A plan change is audited (`account.plan.changed`, actor `billing`). Then the always-on apps over
   * the plan's `always_on_apps` go back to sleeping when idle, the most recently turned on first; grandfathered ones
   * (from before the limit) are never turned off.
   */
  async apply(
    tx: DbQueries,
    userId: string,
    products: ProProducts,
    reason: string,
    now: number,
  ): Promise<AccountChange | null> {
    const user = await tx.get<{ plan: string; billing_status: string }>(
      "SELECT plan, billing_status FROM users WHERE id = ?",
      userId,
    );
    if (!user) return null;
    const subs = await this.subscriptions(userId, tx);
    const billing = deriveBilling(subs, products, now);
    const pro = new Set(proProductIds(products));
    const paidProSubscriptions = subs.filter((s) => GOOD.has(s.status) && pro.has(s.productId)).map((s) => s.id);
    const from = user.plan;
    const to = isBilledPlan(from) ? billing.plan : from;
    await tx.run(
      `UPDATE users SET plan = ?, billing_status = ?, billing_period_end = ?, billing_grace_until = ?,
         billing_cancel_at_period_end = ?, billing_interval = ?, billing_updated_at = ? WHERE id = ?`,
      to,
      billing.status,
      billing.periodEnd,
      billing.graceUntil,
      billing.cancelAtPeriodEnd ? 1 : 0,
      billing.interval,
      now,
      userId,
    );
    if (from !== to) {
      await this.audit.record(
        `account:${userId}`,
        "billing@polar",
        "billing",
        "account.plan.changed",
        `Plan ${from} -> ${to}: ${reason}`,
        { from, to, reason, status: billing.status, grace_until: billing.graceUntil },
        tx,
      );
    } else if (!isBilledPlan(from) && billing.status !== user.billing_status) {
      // An operator's plan (internal) with a subscription: recorded, the plan left alone.
      await this.audit.record(
        `account:${userId}`,
        "billing@polar",
        "billing",
        "account.billing.changed",
        `Subscription ${user.billing_status || "none"} -> ${billing.status || "none"} (plan ${from} kept: an operator's plan): ${reason}`,
        { from: user.billing_status, to: billing.status, plan: from, reason },
        tx,
      );
    }
    const alwaysOnOff = await this.enforceAlwaysOn(tx, userId);
    return { userId, from, to, billing, alwaysOnOff, paidProSubscriptions };
  }

  /** Turns off always on beyond the account's `always_on_apps` (not grandfathered ones), newest first; audited. */
  private async enforceAlwaysOn(tx: DbQueries, userId: string): Promise<string[]> {
    const { limits } = await this.quotas.account(userId, tx);
    const rows = await tx.all<{ id: string; always_on_grandfathered: number | string }>(
      `SELECT id, always_on_grandfathered FROM apps WHERE owner_user_id = ? AND state != 'deleted' AND always_on = 1
       ORDER BY always_on_at DESC, id DESC`,
      userId,
    );
    let excess = rows.length - limits.always_on_apps;
    const chosen: string[] = [];
    for (const row of rows) {
      if (excess <= 0) break;
      if (Number(row.always_on_grandfathered) === 1) continue;
      chosen.push(row.id);
      excess--;
    }
    // Written in app-id order, whichever were chosen: this holds only the owner's row, and an app-domain move writes
    // the environment's apps in id order (the lock order in store/deploy-fence.ts).
    for (const id of [...chosen].sort(compareAppIds)) {
      await tx.run("UPDATE apps SET always_on = 0 WHERE id = ?", id);
      await this.audit.record(
        id,
        "billing@polar",
        "billing",
        "app.always_on.off",
        `Always on cleared: the plan allows ${limits.always_on_apps} always-on app(s); the app sleeps when idle`,
        { max: limits.always_on_apps },
        tx,
      );
    }
    return chosen;
  }

  /**
   * Whether the user is a Polar customer of ours: a subscription is recorded for them (in any state: an incomplete one
   * whose payment needs fixing too), or a customer id. The customer portal is for them.
   */
  async hasCustomer(userId: string, q: DbQueries = this.db): Promise<boolean> {
    const row = await q.get(
      `SELECT 1 AS x FROM users WHERE id = ? AND (billing_customer_id != ''
         OR EXISTS (SELECT 1 FROM billing_subscriptions WHERE user_id = ?))`,
      userId,
      userId,
    );
    return !!row;
  }

  /** Accounts whose grace period is over but still have Pro (the minutely sweep moves them to Free). */
  async graceExpired(now: number): Promise<string[]> {
    const rows = await this.db.all<{ id: string }>(
      "SELECT id FROM users WHERE billing_grace_until > 0 AND billing_grace_until <= ? ORDER BY id",
      now,
    );
    return rows.map((r) => r.id);
  }

  /** Accounts with a recorded subscription (the reconcile re-derives each, which also catches a missed sweep). */
  async billedUsers(): Promise<string[]> {
    const rows = await this.db.all<{ user_id: string }>(
      "SELECT DISTINCT user_id FROM billing_subscriptions ORDER BY user_id",
    );
    return rows.map((r) => r.user_id);
  }
}
