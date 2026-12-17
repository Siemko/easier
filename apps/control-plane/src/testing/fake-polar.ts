import { createHmac, randomUUID } from "node:crypto";
import type { PolarApi } from "../polar.ts";

/**
 * A fake Polar for billing's tests: subscriptions shaped like Polar's API objects (the fields billing reads), the API
 * calls billing makes, and webhook deliveries signed like Polar signs them (Standard Webhooks: base64 HMAC-SHA256 of
 * `id.timestamp.body`), so the SDK's real `validateEvent` verifies them. Each change of a subscription returns the
 * delivery Polar would send; tests decide whether, when and how often to deliver it.
 */

export interface FakeSubscription {
  id: string;
  status: string;
  product_id: string;
  customer_id: string;
  customer: { id: string; external_id: string | null; email: string };
  cancel_at_period_end: boolean;
  current_period_start: string;
  current_period_end: string;
  past_due_at: string | null;
  ended_at: string | null;
  canceled_at: string | null;
  created_at: string;
  modified_at: string | null;
  /** What each period charges, after any discount (Polar's `amount`, in the currency's smallest unit). */
  amount: number;
  currency: string;
  discount: { id: string; name: string; code: string | null; type: string; duration: string } | null;
}

export interface Delivery {
  readonly id: string;
  readonly type: string;
  readonly body: string;
  readonly headers: Headers;
}

const DAY = 24 * 60 * 60 * 1000;

export class FakePolar implements PolarApi {
  readonly subscriptions = new Map<string, FakeSubscription>();
  readonly checkouts: Array<Parameters<PolarApi["createCheckout"]>[0]> = [];
  readonly portalSessions: Array<Parameters<PolarApi["createPortalSession"]>[0]> = [];
  /** Makes the API fail (an outage): listing and getting subscriptions throw. */
  down = false;
  /** Subscriptions per page of the list (Polar's `limit`); the list is fetched page by page, like the SDK's iterator. */
  pageSize = 100;
  /** Pages of the subscription list served, and the subscriptions fetched one by one (by id), for tests to check. */
  listPages = 0;
  readonly fetched: string[] = [];
  private customers = new Map<string, string>();

  constructor(
    readonly webhookSecret: string,
    /** Polar's clock, for the subscriptions' times (billing's tests move it). */
    private readonly clock: () => number,
  ) {}

  private iso(t: number): string {
    return new Date(t).toISOString();
  }

  private customerOf(userId: string, email: string) {
    let id = this.customers.get(userId);
    if (!id) {
      id = `cus_${randomUUID()}`;
      this.customers.set(userId, id);
    }
    return { id, external_id: userId, email };
  }

  /** A signed delivery of `type` with `data` (`id` reused for a redelivery). */
  deliver(type: string, data: unknown, id = `msg_${randomUUID()}`, secret = this.webhookSecret): Delivery {
    const body = JSON.stringify({ type, timestamp: this.iso(this.clock()), api_version: "2026-10", data });
    // The signature's timestamp is the real time: the SDK allows 5 minutes of skew against the real clock.
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", Buffer.from(secret, "utf8"))
      .update(`${id}.${timestamp}.${body}`)
      .digest("base64");
    const headers = new Headers({
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
    });
    return { id, type, body, headers };
  }

  private change(sub: FakeSubscription, type: string, patch: Partial<FakeSubscription>): Delivery {
    // Polar's modified_at moves with every change (at least 1 ms, so two changes in one test tick stay ordered).
    const prev = sub.modified_at ? Date.parse(sub.modified_at) : 0;
    Object.assign(sub, patch, { modified_at: this.iso(Math.max(this.clock(), prev + 1)) });
    return this.deliver(type, structuredClone(sub));
  }

  /**
   * A delivery of the subscription's state with `patch` and an exact `modified_at` (Polar's have microseconds, e.g.
   * `2026-12-01T12:00:00.123900Z`); the subscription itself is left as it is (an old state redelivered, a race).
   */
  stateAt(id: string, type: string, patch: Partial<FakeSubscription>, modifiedAt: string): Delivery {
    return this.deliver(type, { ...structuredClone(this.get(id)), ...patch, modified_at: modifiedAt });
  }

  /** Any status change (`trialing`, `unpaid`, `incomplete`, `paused`…), as `subscription.updated`. */
  setStatus(id: string, status: string, type = "subscription.updated"): Delivery {
    return this.change(this.get(id), type, { status });
  }

  /** Polar forgets the subscription (its API answers 404). */
  forget(id: string): void {
    this.subscriptions.delete(id);
  }

  /** A paid checkout: an active subscription (`subscription.created` then `subscription.active` in Polar). */
  subscribe(
    userId: string,
    email: string,
    productId: string,
    options: {
      readonly externalId?: boolean;
      readonly status?: string;
      readonly amount?: number;
      readonly discount?: FakeSubscription["discount"];
    } = {},
  ): {
    readonly sub: FakeSubscription;
    readonly created: Delivery;
    readonly active: Delivery;
  } {
    const now = this.clock();
    const customer = this.customerOf(userId, email);
    const sub: FakeSubscription = {
      id: `sub_${randomUUID()}`,
      status: "incomplete",
      product_id: productId,
      customer_id: customer.id,
      customer: options.externalId === false ? { ...customer, external_id: null } : customer,
      cancel_at_period_end: false,
      current_period_start: this.iso(now),
      current_period_end: this.iso(now + 30 * DAY),
      past_due_at: null,
      ended_at: null,
      canceled_at: null,
      created_at: this.iso(now),
      modified_at: null,
      amount: options.amount ?? 1200,
      currency: "usd",
      discount: options.discount ?? null,
    };
    this.subscriptions.set(sub.id, sub);
    const created = this.change(sub, "subscription.created", { status: options.status ?? "active" });
    const active = this.change(sub, "subscription.active", {});
    return { sub, created, active };
  }

  /** The customer cancels in the portal: it stays active until the period's end. */
  cancel(id: string): Delivery {
    return this.change(this.get(id), "subscription.canceled", { cancel_at_period_end: true, canceled_at: this.iso(this.clock()) });
  }

  uncancel(id: string): Delivery {
    return this.change(this.get(id), "subscription.uncanceled", { cancel_at_period_end: false, canceled_at: null });
  }

  /** The period ended (after a cancel), or Polar revoked it (dunning gave up): status canceled, ended. */
  revoke(id: string): Delivery {
    const now = this.iso(this.clock());
    return this.change(this.get(id), "subscription.revoked", { status: "canceled", ended_at: now });
  }

  /** A renewal payment failed (`keepPastDueAt`: Polar's `past_due_at` stays the earlier failure's, if any). */
  pastDue(id: string, options: { readonly keepPastDueAt?: boolean } = {}): Delivery {
    const sub = this.get(id);
    const pastDueAt = options.keepPastDueAt && sub.past_due_at ? sub.past_due_at : this.iso(this.clock());
    return this.change(sub, "subscription.past_due", { status: "past_due", past_due_at: pastDueAt });
  }

  /**
   * A retried payment went through. `keepPastDueAt`: Polar leaves the failure's `past_due_at` on the recovered
   * subscription (a stale one, from before the recovery).
   */
  recover(id: string, options: { readonly keepPastDueAt?: boolean } = {}): Delivery {
    const sub = this.get(id);
    return this.change(sub, "subscription.active", {
      status: "active",
      past_due_at: options.keepPastDueAt ? sub.past_due_at : null,
    });
  }

  /** The customer's external id changes in Polar (e.g. support linked the customer to another account). */
  reassign(id: string, userId: string): Delivery {
    const sub = this.get(id);
    return this.change(sub, "subscription.updated", { customer: { ...sub.customer, external_id: userId } });
  }

  /** A renewal: the next period. */
  cycle(id: string): Delivery {
    const sub = this.get(id);
    const end = Date.parse(sub.current_period_end);
    return this.change(sub, "subscription.cycled", {
      current_period_start: this.iso(end),
      current_period_end: this.iso(end + 30 * DAY),
    });
  }

  /** The customer switches product (monthly → yearly) in the portal. */
  changeProduct(id: string, productId: string): Delivery {
    return this.change(this.get(id), "subscription.updated", { product_id: productId });
  }

  get(id: string): FakeSubscription {
    const sub = this.subscriptions.get(id);
    if (!sub) throw new Error(`no subscription ${id}`);
    return sub;
  }

  // PolarApi

  async createCheckout(input: Parameters<PolarApi["createCheckout"]>[0]) {
    this.checkouts.push(input);
    return { url: `https://sandbox.polar.test/checkout/${randomUUID()}` };
  }

  async createPortalSession(input: Parameters<PolarApi["createPortalSession"]>[0]) {
    this.portalSessions.push(input);
    return { url: `https://sandbox.polar.test/portal/${encodeURIComponent(input.externalCustomerId)}` };
  }

  /** One page (1-based) of the active subscriptions of the products, with Polar's pagination block. */
  listPage(productIds: readonly string[], page: number) {
    if (this.down) throw new Error("Polar is down");
    this.listPages++;
    // Polar's `active` filter: active and past due ones (not ended).
    const all = [...this.subscriptions.values()].filter(
      (sub) => productIds.includes(sub.product_id) && ["active", "trialing", "past_due"].includes(sub.status),
    );
    const items = all.slice((page - 1) * this.pageSize, page * this.pageSize).map((sub) => structuredClone(sub));
    return { items, pagination: { total_count: all.length, max_page: Math.max(1, Math.ceil(all.length / this.pageSize)) } };
  }

  async *listActiveSubscriptions(productIds: readonly string[]): AsyncIterable<unknown> {
    // Page by page, as the SDK's iterator does (`page` until `max_page`).
    for (let page = 1; ; page++) {
      const { items, pagination } = this.listPage(productIds, page);
      yield* items;
      if (page >= pagination.max_page) return;
    }
  }

  async getSubscription(id: string): Promise<unknown | null> {
    if (this.down) throw new Error("Polar is down");
    this.fetched.push(id);
    const sub = this.subscriptions.get(id);
    return sub ? structuredClone(sub) : null;
  }
}
