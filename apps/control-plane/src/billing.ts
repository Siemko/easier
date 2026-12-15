import { randomBytes } from "node:crypto";
import type { BillingInterval, PolarConfig } from "./billing-config.ts";
import { DomainError } from "./errors.ts";
import { isBilledPlan } from "./plans.ts";
import { verifyPolarWebhook, type PolarApi } from "./polar.ts";
import type { AccountChange, SubscriptionSnapshot } from "./store/billing.ts";
import type { ControlPlaneStore, UserRecord } from "./store/index.ts";

/**
 * Billing with Polar (issue #7; docs/operations/billing.md): Free and Pro ($12/month, optionally yearly), Polar the
 * merchant of record. Polar's subscriptions decide each account's plan (store/billing.ts derives it):
 *
 * - **Checkout** (`POST /v1/billing/checkout`): a Polar checkout session for the Pro product, the customer's external
 *   id our user id; the dashboard sends the person there. Paying doesn't change anything by itself: the webhook does.
 * - **Webhook** (`POST /v1/billing/polar/webhook`): verified by the SDK (Standard Webhooks signatures), each delivery
 *   processed once (its `webhook-id` recorded in the transaction that applies it), each subscription's state applied
 *   only if it's newer than the recorded one (`modified_at`): replays and out-of-order deliveries change nothing.
 *   The plan changes in the same transaction, so limits follow at the next request.
 * - **Customer portal** (`POST /v1/billing/portal`): cancel, invoices, payment method, at Polar.
 * - **Sweep** (every minute, every task): accounts whose grace period ended go to Free (idempotent).
 * - **Reconcile** (hourly, one task: a `scheduled_reports` claim per hour): every active Pro subscription from Polar's
 *   API, and every one recorded as open that Polar didn't list, applied like webhooks; then every billed account is
 *   derived again. Fixes drift from missed or failed deliveries.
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

const ms = (value: unknown): number => {
  if (typeof value !== "string" || !value) return 0;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
};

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
  const modifiedAt = ms(o["modified_at"]) || ms(o["created_at"]);
  if (!modifiedAt) return null;
  return {
    id,
    userId: typeof customer["external_id"] === "string" ? customer["external_id"] : "",
    customerId: str("customer_id") || (typeof customer["id"] === "string" ? customer["id"] : ""),
    productId,
    status,
    cancelAtPeriodEnd: o["cancel_at_period_end"] === true,
    currentPeriodEnd: ms(o["current_period_end"]),
    pastDueAt: ms(o["past_due_at"]),
    endedAt: ms(o["ended_at"]),
    modifiedAt,
  };
}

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
}

export interface BillingOptions {
  readonly now?: () => number;
  /** Where Polar sends people back to (the dashboard's origin, `WEB_ORIGIN`). */
  readonly webOrigin: string;
  readonly log?: (line: string) => void;
}

export class Billing {
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(
    private readonly store: ControlPlaneStore,
    readonly config: PolarConfig,
    private readonly api: PolarApi,
    private readonly options: BillingOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.log(line));
  }

  private get products() {
    return this.config.products;
  }

  private productIds(): string[] {
    return [this.products.month, ...(this.products.year ? [this.products.year] : [])];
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
  ): Promise<{ readonly outcome: "duplicate" | "unknown_customer" | "stale" | "applied"; readonly change?: AccountChange }> {
    return this.store.db.transaction(async (tx) => {
      const now = this.now();
      if (claim && !(await this.store.billing.claimEvent(tx, claim.id, claim.type, now))) {
        return { outcome: "duplicate" as const };
      }
      const userId = await this.store.billing.resolveUser(tx, sub);
      if (!userId) {
        if (claim) await this.store.billing.setEventOutcome(tx, claim.id, "unknown_customer");
        return { outcome: "unknown_customer" as const };
      }
      await this.store.quotas.lock(tx, userId);
      const recorded = await this.store.billing.record(tx, userId, sub, now);
      // Derived either way: the plan also depends on the time (a grace period), and deriving is idempotent.
      const change = await this.store.billing.apply(tx, userId, this.products, reason, now);
      const outcome = recorded ? ("applied" as const) : ("stale" as const);
      if (claim) await this.store.billing.setEventOutcome(tx, claim.id, outcome);
      return { outcome, ...(change ? { change } : {}) };
    });
  }

  private report(change: AccountChange | undefined): void {
    if (!change) return;
    if (change.from !== change.to) {
      this.log(`[billing] account ${change.userId}: plan ${change.from} -> ${change.to} (${change.billing.status || "none"})`);
    }
    if (change.alwaysOnOff.length > 0) {
      this.log(`[billing] account ${change.userId}: always on cleared on ${change.alwaysOnOff.join(", ")} (over the plan's limit)`);
    }
  }

  /** A webhook delivery (raw body, headers): see the class comment. Never throws for what Polar sent. */
  async handleWebhook(body: string, headers: Headers): Promise<WebhookOutcome> {
    const verdict = await verifyPolarWebhook(body, headers, this.config.webhookSecret);
    if (verdict.kind === "unverified") return { status: 403, body: { error: "invalid_webhook_signature" } };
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
    if (result.outcome === "unknown_customer") {
      this.log(
        `[billing] webhook ${id} (${event.type}): subscription ${sub.id} of customer ${sub.customerId} matches no account ` +
          "(no external id of ours); recorded, nothing changed",
      );
    }
    this.report(result.change);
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
    const billing = await this.store.quotas.billingSummary(user.id);
    if (billing?.status === "active") {
      throw new DomainError(
        "already_subscribed",
        409,
        "You already have Pro. Change or cancel it in the billing portal (Settings → Plan and usage → Manage billing).",
      );
    }
    if (billing?.status === "past_due") {
      // A second subscription would charge twice; the failed one is fixed in the portal.
      throw new DomainError(
        "already_subscribed",
        409,
        "A payment of your Pro subscription failed: update your payment method in the billing portal (Settings → Plan and usage).",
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

  /** The customer portal of a person who has (or had) a subscription. */
  async portal(user: UserRecord): Promise<string> {
    const billing = await this.store.quotas.billingSummary(user.id);
    if (!billing?.status) {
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
    const seen = new Set<string>();
    const take = async (raw: unknown) => {
      const sub = snapshotFromPolar(raw);
      if (!sub) return;
      seen.add(sub.id);
      const result = await this.applySubscription(sub, `reconcile ${sub.id}`);
      if (result.outcome === "applied") updated++;
      if (result.outcome === "unknown_customer") unknownCustomers++;
      if (result.change && result.change.from !== result.change.to) planChanges++;
      this.report(result.change);
    };
    for await (const raw of this.api.listActiveSubscriptions(this.productIds())) await take(raw);
    for (const id of await this.store.billing.openSubscriptionIds()) {
      if (seen.has(id)) continue;
      const raw = await this.api.getSubscription(id);
      if (raw === null) {
        this.log(`[billing] reconcile: Polar doesn't know subscription ${id} (recorded as open); left as it is`);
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
    return { updated, planChanges, unknownCustomers };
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
