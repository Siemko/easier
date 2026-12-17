import { randomBytes } from "node:crypto";
import type { BillingInterval, PolarConfig } from "./billing-config.ts";
import { DomainError } from "./errors.ts";
import { isBilledPlan } from "./plans.ts";
import { verifyPolarWebhook, type PolarApi } from "./polar.ts";
import {
  isPaidSubscription,
  proProductIds,
  type AccountChange,
  type SubscriptionSnapshot,
} from "./store/billing.ts";
import type { ControlPlaneStore, UserRecord } from "./store/index.ts";

/**
 * Billing with Polar (issue #7; docs/operations/billing.md): Free and Pro ($12/month, optionally yearly), Polar the
 * merchant of record. Polar's subscriptions decide each account's plan (store/billing.ts derives it):
 *
 * - **Checkout** (`POST /v1/billing/checkout`): a Polar checkout session for the Pro product, the customer's external
 *   id our user id; the dashboard sends the person there. Paying doesn't change anything by itself: the webhook does.
 * - **Webhook** (`POST /v1/billing/polar/webhook`): verified by the SDK (Standard Webhooks signatures), each delivery
 *   processed once (its `webhook-id` recorded in the transaction that applies it), each subscription's state applied
 *   only if it's strictly newer than the recorded one (`modified_at`, to the microsecond): replays and out-of-order
 *   deliveries change nothing.
 *   The plan changes in the same transaction, so limits follow at the next request.
 * - **Customer portal** (`POST /v1/billing/portal`): cancel, invoices, payment method, at Polar.
 * - **Sweep** (every minute, every task): accounts whose grace period ended go to Free (idempotent).
 * - **Reconcile** (hourly, one task: a `scheduled_reports` claim per hour): every active Pro subscription from Polar's
 *   API, and every one recorded as open that Polar didn't list, applied like webhooks (except ones Polar answered 404
 *   for, and unpaid ones whose grace ended long ago); then every billed account is derived again. Fixes drift from
 *   missed or failed deliveries.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RECONCILE_KIND = "billing_reconcile";
/** A reconcile that failed is retried by any task after this long. */
const RECONCILE_RETRY_MS = 10 * MINUTE;
/** How long a task may hold the hour's reconcile claim. */
const RECONCILE_CLAIM_MS = 15 * MINUTE;
/** Processed webhook ids are kept this long (Polar retries a delivery for well under a day). */
const EVENT_RETENTION_MS = 30 * 24 * HOUR;
/** The reconcile stops asking Polar about an unpaid subscription this long after its grace period ended. */
const RECHECK_AFTER_GRACE_MS = 30 * 24 * HOUR;

const ms = (value: unknown): number => {
  if (typeof value !== "string" || !value) return 0;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
};

/**
 * An ISO time in microseconds since the epoch, keeping Polar's full precision (`Date.parse` drops everything after
 * the millisecond): `2026-12-01T12:00:00.123900Z` and `…123100Z` stay apart. 0 when it isn't a time.
 */
export function isoMicros(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i.exec(value.trim());
  if (!m) {
    const t = ms(value);
    return t * 1000;
  }
  const whole = Date.parse(`${m[1]}${m[3] ?? "Z"}`);
  if (!Number.isFinite(whole)) return 0;
  return whole * 1000 + Number(`${m[2] ?? ""}000000`.slice(0, 6));
}

/** A subscription from Polar (webhook `data`, or the API), checked field by field: null when it isn't one. */
export function snapshotFromPolar(raw: unknown): SubscriptionSnapshot | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
  const id = str("id");
  const status = str("status");
  const productId = str("product_id");
  if (!id || !status || !productId) return null;
  const customer = (typeof o["customer"] === "object" && o["customer"] !== null ? o["customer"] : {}) as Record<
    string,
    unknown
  >;
  const modifiedUs = isoMicros(o["modified_at"]) || isoMicros(o["created_at"]);
  if (!modifiedUs) return null;
  return {
    id,
    userId: typeof customer["external_id"] === "string" ? customer["external_id"] : "",
    customerId: str("customer_id") || (typeof customer["id"] === "string" ? customer["id"] : ""),
    productId,
    status,
    cancelAtPeriodEnd: o["cancel_at_period_end"] === true,
    currentPeriodEnd: ms(o["current_period_end"]),
    currentPeriodStart: ms(o["current_period_start"]),
    pastDueAt: ms(o["past_due_at"]),
    endedAt: ms(o["ended_at"]),
    modifiedAt: Math.floor(modifiedUs / 1000),
    modifiedUs,
  };
}

/**
 * What's off about the price of a subscription (Polar's raw object), or null: it charges nothing (a product with a 0
 * price in some currency, a 100% discount), or carries a discount that never ends. Billing grants Pro either way (a
 * comp may be meant); this only makes a wrong price or code visible the first time it's used.
 */
export function pricingConcern(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const concerns: string[] = [];
  if (typeof o["amount"] === "number" && o["amount"] <= 0) {
    concerns.push(`pays 0 ${typeof o["currency"] === "string" ? o["currency"].toUpperCase() : ""}`.trim());
  }
  const discount = o["discount"];
  if (typeof discount === "object" && discount !== null) {
    const d = discount as Record<string, unknown>;
    if (d["duration"] === "forever") {
      const name = [d["code"], d["name"], d["id"]].find((v): v is string => typeof v === "string" && v.length > 0);
      concerns.push(`has a forever discount ${(name ?? "(unnamed)").slice(0, 60)}`);
    }
  }
  return concerns.length > 0 ? concerns.join(" and ") : null;
}

/** Statuses in which a subscription gives Pro without a grace period (the ones a price matters for). */
const IN_EFFECT = new Set(["active", "trialing"]);

export interface WebhookOutcome {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export interface ReconcileReport {
  /** Subscriptions recorded (newer than what we had). */
  readonly updated: number;
  /** Accounts whose plan changed. */
  readonly planChanges: number;
  readonly unknownCustomers: number;
  /** Recorded subscriptions Polar answered 404 for (no longer asked about). */
  readonly gone: number;
}

export interface BillingOptions {
  readonly now?: () => number;
  /** Where Polar sends people back to (the dashboard's origin, `WEB_ORIGIN`). */
  readonly webOrigin: string;
  readonly log?: (line: string) => void;
  /** Error-level lines (default `console.error`). */
  readonly error?: (line: string) => void;
  /**
   * Tests only: runs in the transaction applying a subscription's state after its owner was read, before the account
   * locks are taken (`attempt` counts from 0), to model the owner changing in between.
   */
  readonly beforeAccountLocks?: (subscriptionId: string, attempt: number) => Promise<void>;
}

/** How many times a subscription's state is applied again when its owner changed while its accounts were locked. */
const OWNER_ATTEMPTS = 3;

/** The subscription's recorded owner changed between reading it and locking the accounts: rolled back, retried. */
class OwnerMoved extends Error {}

export class Billing {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly error: (line: string) => void;

  constructor(
    private readonly store: ControlPlaneStore,
    readonly config: PolarConfig,
    private readonly api: PolarApi,
    private readonly options: BillingOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.log(line));
    this.error = options.error ?? ((line) => console.error(line));
  }

  private get products() {
    return this.config.products;
  }

  private productIds(): string[] {
    return proProductIds(this.products);
  }

  private settingsUrl(query = ""): string {
    return `${this.options.webOrigin.replace(/\/+$/, "")}/settings${query}#plan`;
  }

  /**
   * Records `sub` and derives its account's plan, in one transaction under the account's lock. `claim` (a webhook
   * delivery) is recorded in it too: false when that delivery was processed already.
   */
  private async applySubscription(
    sub: SubscriptionSnapshot,
    reason: string,
    claim?: { readonly id: string; readonly type: string },
  ): Promise<{
    readonly outcome: "duplicate" | "unknown_customer" | "stale" | "applied";
    readonly change?: AccountChange;
    /** The account the subscription was recorded for before, when it moved to another one. */
    readonly previousChange?: AccountChange;
  }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.applySubscriptionOnce(sub, reason, claim, attempt);
      } catch (err) {
        if (!(err instanceof OwnerMoved) || attempt + 1 >= OWNER_ATTEMPTS) throw err;
      }
    }
  }

  private async applySubscriptionOnce(
    sub: SubscriptionSnapshot,
    reason: string,
    claim: { readonly id: string; readonly type: string } | undefined,
    attempt: number,
  ): Promise<{
    readonly outcome: "duplicate" | "unknown_customer" | "stale" | "applied";
    readonly change?: AccountChange;
    readonly previousChange?: AccountChange;
  }> {
    return this.store.db.transaction(async (tx) => {
      const now = this.now();
      if (claim && !(await this.store.billing.claimEvent(tx, claim.id, claim.type, now))) {
        return { outcome: "duplicate" as const };
      }
      // Every state of this subscription is applied one at a time, its first deliveries too (no row yet): two of them
      // can't each find no recorded owner, lock different accounts and both write.
      await this.store.billing.lockSubscription(tx, sub.id);
      const userId = await this.store.billing.resolveUser(tx, sub);
      if (!userId) {
        if (claim) await this.store.billing.setEventOutcome(tx, claim.id, "unknown_customer");
        return { outcome: "unknown_customer" as const };
      }
      // The user it was recorded for, if another (the customer's external id changed in Polar): its account is derived
      // again in this transaction too. The owner is read first (stable under the subscription's lock), then every
      // account is locked at once, in id order, so two such moves can't deadlock. Should the owner still differ under
      // the locks (a writer not taking the subscription's lock), the transaction is rolled back and the locking retried.
      const recordedFor = async () =>
        (await tx.get<{ user_id: string }>("SELECT user_id FROM billing_subscriptions WHERE id = ?", sub.id))?.user_id;
      const previous = await recordedFor();
      await this.options.beforeAccountLocks?.(sub.id, attempt);
      for (const id of [...new Set([userId, previous])].filter((x): x is string => !!x).sort()) {
        await this.store.quotas.lock(tx, id);
      }
      if ((await recordedFor()) !== previous) throw new OwnerMoved(`subscription ${sub.id} moved while locking`);
      const recorded = await this.store.billing.record(tx, userId, sub, now);
      // Derived either way: the plan also depends on the time (a grace period), and deriving is idempotent.
      const change = await this.store.billing.apply(tx, userId, this.products, reason, now);
      let previousChange: AccountChange | undefined;
      if (recorded && previous && previous !== userId) {
        const moved = `${reason} (moved to another account)`;
        previousChange = (await this.store.billing.apply(tx, previous, this.products, moved, now)) ?? undefined;
      }
      const outcome = recorded ? ("applied" as const) : ("stale" as const);
      if (claim) await this.store.billing.setEventOutcome(tx, claim.id, outcome);
      return { outcome, ...(change ? { change } : {}), ...(previousChange ? { previousChange } : {}) };
    });
  }

  private report(change: AccountChange | undefined): void {
    if (!change) return;
    if (change.paidProSubscriptions.length > 1) {
      // Two checkouts that both went through (two tabs): Polar charges for each. An operator refunds and revokes one.
      this.error(
        `[billing] account ${change.userId} has ${change.paidProSubscriptions.length} paid Pro subscriptions ` +
          `(${change.paidProSubscriptions.join(", ")}): refund and revoke all but one in Polar (billing.md)`,
      );
    }
    if (change.from !== change.to) {
      this.log(`[billing] account ${change.userId}: plan ${change.from} -> ${change.to} (${change.billing.status || "none"})`);
    }
    if (change.alwaysOnOff.length > 0) {
      this.log(`[billing] account ${change.userId}: always on cleared on ${change.alwaysOnOff.join(", ")} (over the plan's limit)`);
    }
  }

  /**
   * A subscription whose customer is none of ours (no external id of ours, and a customer id no account has): only the
   * delivery's outcome is kept (`unknown_customer`), the subscription isn't. An error: someone paid and has no Pro. The
   * line names Polar's ids only (no email: billing.md's support steps look the customer up in Polar).
   */
  private unknownCustomer(where: string, sub: SubscriptionSnapshot): void {
    this.error(
      `[billing] ${where}: subscription ${sub.id} of Polar customer ${sub.customerId || "(none)"} matches no account ` +
        "(no external id of ours); not recorded, no plan changed",
    );
  }

  /**
   * An error when a newer state of a Pro subscription in effect was just recorded and its price looks wrong
   * (`pricingConcern`): once per state, so replays and the hourly reconcile don't repeat it.
   */
  private checkPrice(where: string, sub: SubscriptionSnapshot, raw: unknown, outcome: string): void {
    if (outcome !== "applied" || !IN_EFFECT.has(sub.status) || !this.productIds().includes(sub.productId)) return;
    const concern = pricingConcern(raw);
    if (!concern) return;
    this.error(
      `[billing] ${where}: Pro subscription ${sub.id} (account ${sub.userId || "?"}, Polar customer ` +
        `${sub.customerId || "?"}) ${concern}: check its price and discount codes in Polar (docs/operations/billing.md)`,
    );
  }

  /** A webhook delivery (raw body, headers): see the class comment. Never throws for what Polar sent. */
  async handleWebhook(body: string, headers: Headers): Promise<WebhookOutcome> {
    const verdict = await verifyPolarWebhook(body, headers, this.config.webhookSecret);
    if (verdict.kind === "unverified") {
      // Polar's dashboard is otherwise the only place a wrong webhook_secret shows. Only for what looks like a delivery
      // (all three Standard Webhooks headers): the endpoint is public, and bare requests to it aren't worth an error.
      if (["webhook-id", "webhook-timestamp", "webhook-signature"].every((h) => headers.get(h))) {
        this.error(
          `[billing] webhook ${headers.get("webhook-id")!.slice(0, 80)}: refused (403), ${verdict.reason.slice(0, 120)}; ` +
            "if Polar sent it, webhook_secret isn't this endpoint's secret (docs/operations/billing.md)",
        );
      }
      return { status: 403, body: { error: "invalid_webhook_signature" } };
    }
    if (verdict.kind === "malformed") return { status: 400, body: { error: "invalid_webhook_payload" } };
    if (verdict.kind === "unknown_type") return { status: 202, body: { ok: true, ignored: "unknown_type" } };
    const { event } = verdict;
    const id = headers.get("webhook-id") ?? "";
    if (!event.type.startsWith("subscription.")) {
      // Checkout, order and customer events: the subscription events carry everything the plan depends on.
      return { status: 202, body: { ok: true, ignored: event.type } };
    }
    const sub = snapshotFromPolar(event.data);
    if (!sub) {
      this.log(`[billing] webhook ${id} (${event.type}): not a subscription; ignored`);
      return { status: 202, body: { ok: true, ignored: "malformed_subscription" } };
    }
    const result = await this.applySubscription(sub, `${event.type} ${sub.id}`, { id, type: event.type });
    if (result.outcome === "unknown_customer") this.unknownCustomer(`webhook ${id} (${event.type})`, sub);
    this.checkPrice(`webhook ${id} (${event.type})`, sub, event.data, result.outcome);
    this.report(result.change);
    this.report(result.previousChange);
    return { status: 200, body: { ok: true, outcome: result.outcome } };
  }

  /** A checkout session for Pro (monthly, or yearly when configured), for a person on a billed plan without Pro. */
  async checkout(user: UserRecord, interval: BillingInterval): Promise<string> {
    const productId = interval === "year" ? this.products.year : this.products.month;
    if (!productId) throw new DomainError("interval_unavailable", 400, "Only the monthly price is available.");
    const account = await this.store.quotas.account(user.id);
    if (!isBilledPlan(account.plan)) {
      throw new DomainError("plan_not_billed", 409, `Your account is on the ${account.plan} plan, set by the Easier team.`);
    }
    // A second subscription would charge twice: while any recorded one isn't over in Polar's terms (active, trialing,
    // past due, unpaid, incomplete, paused…), it's changed or fixed in the customer portal instead.
    const open = await this.store.billing.openSubscriptions(user.id);
    if (open.some(isPaidSubscription)) {
      throw new DomainError(
        "already_subscribed",
        409,
        "You already have Pro. Change or cancel it in the billing portal (Settings → Plan and usage → Manage billing).",
      );
    }
    if (open.some((sub) => sub.status === "paused")) {
      throw new DomainError(
        "already_subscribed",
        409,
        "Your Pro subscription is paused: resume it in the billing portal (Settings → Plan and usage → Manage billing) instead of subscribing again.",
      );
    }
    if (open.length > 0) {
      throw new DomainError(
        "already_subscribed",
        409,
        "Your subscription's payment isn't complete: update your payment method in the billing portal (Settings → Plan and usage) instead of subscribing again.",
      );
    }
    const { url } = await this.api.createCheckout({
      productId,
      externalCustomerId: user.id,
      email: user.email,
      successUrl: this.settingsUrl("?checkout=success"),
      returnUrl: this.settingsUrl(),
    });
    return url;
  }

  /**
   * The customer portal of a Polar customer of ours: a subscription recorded in any state (an incomplete one, whose
   * payment the checkout refusal says to fix there, too) or a customer id; not only one that gives Pro.
   */
  async portal(user: UserRecord): Promise<string> {
    if (!(await this.store.billing.hasCustomer(user.id))) {
      throw new DomainError("no_subscription", 409, "You don't have a subscription yet: upgrade to Pro first.");
    }
    const { url } = await this.api.createPortalSession({ externalCustomerId: user.id, returnUrl: this.settingsUrl() });
    return url;
  }

  /** Accounts whose grace period ended get the plan their subscriptions give now (Free). Returns how many changed. */
  async sweep(): Promise<number> {
    let changed = 0;
    for (const userId of await this.store.billing.graceExpired(this.now())) {
      const change = await this.store.db.transaction(async (tx) => {
        await this.store.quotas.lock(tx, userId);
        return this.store.billing.apply(tx, userId, this.products, "grace period over", this.now());
      });
      this.report(change ?? undefined);
      if (change && change.from !== change.to) changed++;
    }
    return changed;
  }

  /** Brings the recorded subscriptions in line with Polar's API (see the class comment). */
  async reconcile(): Promise<ReconcileReport> {
    let updated = 0;
    let planChanges = 0;
    let unknownCustomers = 0;
    let gone = 0;
    const seen = new Set<string>();
    const take = async (raw: unknown) => {
      const sub = snapshotFromPolar(raw);
      if (!sub) return;
      seen.add(sub.id);
      const result = await this.applySubscription(sub, `reconcile ${sub.id}`);
      if (result.outcome === "applied") updated++;
      if (result.outcome === "unknown_customer") {
        unknownCustomers++;
        this.unknownCustomer("reconcile", sub);
      }
      this.checkPrice("reconcile", sub, raw, result.outcome);
      for (const change of [result.change, result.previousChange]) {
        if (change && change.from !== change.to) planChanges++;
        this.report(change);
      }
    };
    for await (const raw of this.api.listActiveSubscriptions(this.productIds())) await take(raw);
    for (const id of await this.store.billing.subscriptionsToRecheck(this.now(), RECHECK_AFTER_GRACE_MS)) {
      if (seen.has(id)) continue;
      const raw = await this.api.getSubscription(id);
      if (raw === null) {
        // A tombstone: not asked about again (a webhook of it would bring it back).
        await this.store.billing.markGone(id, this.now());
        gone++;
        this.error(
          `[billing] reconcile: Polar answers 404 for subscription ${id} (recorded as open); left as it is, not asked again`,
        );
        continue;
      }
      await take(raw);
    }
    // Everything recorded is derived again: catches a grace period a sweep missed.
    for (const userId of await this.store.billing.billedUsers()) {
      const change = await this.store.db.transaction(async (tx) => {
        await this.store.quotas.lock(tx, userId);
        return this.store.billing.apply(tx, userId, this.products, "reconcile", this.now());
      });
      if (change && change.from !== change.to) planChanges++;
      this.report(change ?? undefined);
    }
    await this.store.billing.pruneEvents(this.now() - EVENT_RETENTION_MS);
    return { updated, planChanges, unknownCustomers, gone };
  }

  /**
   * The hour's reconcile, by whichever task claims it first (`scheduled_reports`, kind `billing_reconcile`, the hour
   * as period, like the weekly funnel email): 'running' while claimed, 'done' after, 'retry' after a failure (any task
   * claims it again after `RECONCILE_RETRY_MS`; a task that died holding it frees it after `RECONCILE_CLAIM_MS`).
   */
  async reconcileIfDue(claimant: string): Promise<"taken" | "done" | "failed"> {
    const now = this.now();
    const period = new Date(now).toISOString().slice(0, 13);
    await this.store.db.run(
      "INSERT INTO scheduled_reports (kind, period) VALUES (?, ?) ON CONFLICT (kind, period) DO NOTHING",
      RECONCILE_KIND,
      period,
    );
    const { changes } = await this.store.db.run(
      `UPDATE scheduled_reports SET state = 'running', claimed_by = ?, claimed_until = ?, attempts = attempts + 1
       WHERE kind = ? AND period = ? AND state IN ('', 'retry', 'running') AND claimed_until <= ?`,
      claimant,
      now + RECONCILE_CLAIM_MS,
      RECONCILE_KIND,
      period,
      now,
    );
    if (changes !== 1) return "taken";
    const where = "WHERE kind = ? AND period = ? AND claimed_by = ?";
    try {
      const r = await this.reconcile();
      this.log(
        `[billing] reconcile ${period}: ${r.updated} subscription(s) updated, ${r.planChanges} plan change(s)` +
          (r.unknownCustomers ? `, ${r.unknownCustomers} subscription(s) of unknown customers` : ""),
      );
      await this.store.db.run(
        `UPDATE scheduled_reports SET state = 'done', sent_at = ?, claimed_until = 0, last_error = '' ${where}`,
        this.now(),
        RECONCILE_KIND,
        period,
        claimant,
      );
      // One row per hour: the last 30 days' are kept (periods compare as text: YYYY-MM-DDTHH).
      await this.store.db.run(
        "DELETE FROM scheduled_reports WHERE kind = ? AND period < ?",
        RECONCILE_KIND,
        new Date(now - EVENT_RETENTION_MS).toISOString().slice(0, 13),
      );
      return "done";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[billing] reconcile ${period} failed (retried in ${RECONCILE_RETRY_MS / MINUTE} min): ${message}`);
      await this.store.db
        .run(
          `UPDATE scheduled_reports SET state = 'retry', claimed_until = ?, last_error = ? ${where}`,
          this.now() + RECONCILE_RETRY_MS,
          message.slice(0, 500),
          RECONCILE_KIND,
          period,
          claimant,
        )
        .catch(() => {});
      return "failed";
    }
  }
}

/** Every task: the sweep each minute, and an attempt at the hour's reconcile (one task gets it). */
export class BillingLoop {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;
  private readonly claimant = `task:${process.pid}:${randomBytes(4).toString("hex")}`;

  constructor(
    private readonly billing: Billing,
    private readonly intervalMs = MINUTE,
  ) {}

  start(): void {
    const schedule = (delay: number) => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        this.running = this.tick().finally(() => schedule(this.intervalMs));
      }, delay);
      this.timer.unref?.();
    };
    schedule(10_000);
  }

  async tick(): Promise<void> {
    await this.billing.sweep().catch((err) => console.error("[billing] sweep failed:", err));
    await this.billing.reconcileIfDue(this.claimant).catch((err) => console.error("[billing] reconcile failed:", err));
  }

  async stop(timeoutMs: number): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.running) await Promise.race([this.running, Bun.sleep(timeoutMs)]);
  }
}
