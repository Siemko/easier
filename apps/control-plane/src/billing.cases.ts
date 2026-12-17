/**
 * Billing cases shared by the SQLite (billing.test.ts) and Postgres (store/quotas.pg.test.ts) suites, against a fake
 * Polar (testing/fake-polar.ts) whose deliveries are signed like Polar's and verified by the real SDK: subscribe,
 * upgrade, cancel, downgrade after the grace period, failed payments, replays, out-of-order deliveries, concurrent
 * deliveries, the reconcile fixing drift, and what a downgrade does to apps (nothing deleted).
 */
import { expect, test } from "bun:test";
import { Billing, type BillingOptions } from "./billing.ts";
import type { PolarConfig } from "./billing-config.ts";
import type { DomainError } from "./errors.ts";
import { PLANS } from "./plans.ts";
import { GRACE_MS } from "./store/billing.ts";
import type { ControlPlaneStore, UserRecord } from "./store/index.ts";
import { isQuotaExceeded } from "./store/quotas.ts";
import { FakePolar, type Delivery } from "./testing/fake-polar.ts";

export interface BillingBackend {
  /** Two stores on one database (two control-plane tasks; the same one twice on SQLite). */
  readonly stores: readonly [ControlPlaneStore, ControlPlaneStore];
}

const DAY = 24 * 60 * 60 * 1000;
export const TEST_POLAR: PolarConfig = {
  server: "sandbox",
  accessToken: "polar_oat_test",
  webhookSecret: "whsec_test_secret_for_billing_cases",
  products: { month: "prod_pro_monthly", year: "prod_pro_yearly" },
};

export function billingCases(label: string, backend: () => BillingBackend): void {
  let n = 0;
  const clock = { now: Date.UTC(2026, 11, 1, 12) };
  const setup = (config: PolarConfig = TEST_POLAR, extra: Partial<BillingOptions> = {}) => {
    const [a, b] = backend().stores;
    const polar = new FakePolar(TEST_POLAR.webhookSecret, () => clock.now);
    const errors: string[] = [];
    const make = (store: ControlPlaneStore) =>
      new Billing(store, config, polar, {
        webOrigin: "https://easier.test",
        now: () => clock.now,
        log: () => {},
        error: (line) => errors.push(line),
        ...extra,
      });
    return { store: a, otherStore: b, polar, billing: make(a), other: make(b), errors };
  };
  const account = async (store: ControlPlaneStore): Promise<UserRecord> =>
    store.users.upsert(`billing-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}@acme.com`);
  const send = (billing: Billing, d: Delivery) => billing.handleWebhook(d.body, d.headers);
  const plan = async (store: ControlPlaneStore, user: UserRecord) => {
    const account = await store.quotas.account(user.id);
    const summary = await store.quotas.billingSummary(user.id);
    return { plan: account.plan, limits: account.limits, ...summary };
  };
  const auditTypes = async (store: ControlPlaneStore, user: UserRecord) =>
    (await store.audit.listAppLogs(`account:${user.id}`)).map((e) => `${e.event_type}:${e.actor_type}`);

  test("subscribing: the webhook moves the account to Pro at once; a replay changes nothing", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { created, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    expect(await send(billing, created)).toEqual({ status: 200, body: { ok: true, outcome: "applied" } });
    const pro = await plan(store, user);
    expect([pro.plan, pro.status, pro.interval, pro.cancel_at_period_end, pro.grace_until]).toEqual([
      "pro",
      "active",
      "month",
      false,
      null,
    ]);
    expect(pro.limits).toEqual(PLANS.pro.limits);
    expect(await auditTypes(store, user)).toEqual(["account.plan.changed:billing"]);
    expect((await send(billing, active)).body).toEqual({ ok: true, outcome: "applied" });
    // Replays (Polar's retries and redeliveries reuse the webhook-id): nothing happens again.
    for (const d of [created, active, created]) {
      expect(await send(billing, d)).toEqual({ status: 200, body: { ok: true, outcome: "duplicate" } });
    }
    expect(await auditTypes(store, user)).toEqual(["account.plan.changed:billing"]);
    expect((await plan(store, user)).plan).toBe("pro");
  });

  test("upgrading to yearly in the portal keeps Pro; the interval follows", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, active);
    clock.now += DAY;
    await send(billing, polar.changeProduct(sub.id, TEST_POLAR.products.year!));
    const yearly = await plan(store, user);
    expect([yearly.plan, yearly.status, yearly.interval]).toEqual(["pro", "active", "year"]);
    // Another product of the organization gives nothing.
    await send(billing, polar.changeProduct(sub.id, "prod_something_else"));
    expect((await plan(store, user)).plan).toBe("free");
  });

  test("canceling keeps Pro until the period ends, then 7 days of grace, then Free; nothing is deleted", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, active);
    // 12 apps (over Free's 10) and 2 always-on ones: one grandfathered (from before the limit), one turned on on Pro.
    const apps = [];
    for (let i = 0; i < 12; i++) {
      const { app } = await store.apps.createOrGet(user, `cancel-${label}-${n}-${i}-${Math.random().toString(36).slice(2, 6)}`);
      // Created in this order (the same millisecond would order them by id).
      await store.db.run("UPDATE apps SET created_at = ? WHERE id = ?", new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), app.id);
      apps.push((await store.apps.getById(app.id))!);
    }
    await store.db.run("UPDATE apps SET always_on = 1, always_on_grandfathered = 1, always_on_at = 1 WHERE id = ?", apps[0]!.id);
    await store.db.run("UPDATE apps SET always_on = 1, always_on_at = ? WHERE id = ?", clock.now, apps[1]!.id);
    await store.releases.create(apps[11]!, user, { "index.html": new TextEncoder().encode("on pro") }, { actorType: "human" });

    clock.now += DAY;
    await send(billing, polar.cancel(sub.id));
    let p = await plan(store, user);
    expect([p.plan, p.status, p.cancel_at_period_end]).toEqual(["pro", "active", true]);

    clock.now = Date.parse(polar.get(sub.id).current_period_end);
    const revoked = polar.revoke(sub.id);
    await send(billing, revoked);
    p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "ended", new Date(clock.now + GRACE_MS).toISOString()]);

    // Still in grace: the sweep changes nothing.
    clock.now += GRACE_MS - 60_000;
    expect(await billing.sweep()).toBe(0);
    expect((await plan(store, user)).plan).toBe("pro");
    // Over: Free within a minute.
    clock.now += 60_000;
    expect(await billing.sweep()).toBe(1);
    p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["free", "ended", null]);
    expect(p.limits).toEqual(PLANS.free.limits);
    expect(await billing.sweep()).toBe(0);

    // Nothing deleted; the always-on app turned on under Pro sleeps again, the grandfathered one keeps it.
    const after = await Promise.all(apps.map((a) => store.apps.getById(a.id)));
    expect(after.every((a) => a?.state === "active")).toBe(true);
    expect(after.slice(0, 2).map((a) => a!.always_on)).toEqual([1, 0]);
    expect((await store.audit.listAppLogs(apps[1]!.id)).map((e) => `${e.event_type}:${e.actor_type}`)).toContain(
      "app.always_on.off:billing",
    );
    // The 10 oldest apps stay deployable; the newer ones are refused, saying why and how to fix it.
    await store.releases.create(apps[9]!, user, { "index.html": new TextEncoder().encode("ok") }, { actorType: "human" });
    const err = await store.releases
      .create(apps[11]!, user, { "index.html": new TextEncoder().encode("refused") }, { actorType: "human" })
      .then(() => null, (e: unknown) => e);
    expect(isQuotaExceeded(err)).toBe(true);
    const refusal = err as { status: number; message: string; details: Record<string, unknown> };
    expect(refusal.status).toBe(402);
    expect(refusal.details).toMatchObject({ limit: "active_apps", used: 12, max: 10, plan: "free", scope: "app" });
    expect(refusal.message).toContain("only the 10 oldest can be deployed");
    expect(refusal.message).toContain("Nothing was deleted");
    // Its live release still serves.
    expect((await store.apps.getById(apps[11]!.id))!.state).toBe("active");
    // Deleting two apps brings it back within the limit.
    await store.apps.delete(apps[2]!.id, user);
    await store.apps.delete(apps[3]!.id, user);
    await store.releases.create(apps[11]!, user, { "index.html": new TextEncoder().encode("back") }, { actorType: "human" });
    expect(await auditTypes(store, user)).toEqual(["account.plan.changed:billing", "account.plan.changed:billing"]);
  });

  test("a failed payment: Pro for 7 days from it (a recovery ends it); then Free; the later revocation doesn't extend it", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, active);
    clock.now += 30 * DAY;
    const failedAt = clock.now;
    await send(billing, polar.pastDue(sub.id));
    let p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "past_due", new Date(failedAt + GRACE_MS).toISOString()]);
    clock.now += 2 * DAY;
    await send(billing, polar.recover(sub.id));
    p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "active", null]);

    clock.now += 30 * DAY;
    const failedAgain = clock.now;
    await send(billing, polar.pastDue(sub.id));
    clock.now += GRACE_MS + 1;
    expect(await billing.sweep()).toBe(1);
    p = await plan(store, user);
    expect([p.plan, p.status]).toEqual(["free", "ended"]);
    // Polar gives up later and revokes it: still Free (the grace ran from the failed payment).
    clock.now += 3 * DAY;
    await send(billing, polar.revoke(sub.id));
    p = await plan(store, user);
    expect([p.plan, p.status]).toEqual(["free", "ended"]);
    expect(failedAgain + GRACE_MS).toBeLessThan(clock.now);
  });

  test("out-of-order deliveries: an older state never replaces a newer one", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { sub, created, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    clock.now += DAY;
    const pastDue = polar.pastDue(sub.id);
    clock.now += DAY;
    const recovered = polar.recover(sub.id);
    clock.now += DAY;
    const canceled = polar.cancel(sub.id);
    // Delivered newest first.
    for (const d of [canceled, recovered, pastDue, active, created]) await send(billing, d);
    const p = await plan(store, user);
    expect([p.plan, p.status, p.cancel_at_period_end, p.grace_until]).toEqual(["pro", "active", true, null]);
    expect((await store.billing.subscription(sub.id))!.status).toBe("active");
    expect(await store.billing.eventOutcome(pastDue.id)).toBe("stale");
  });

  test("the same delivery at two tasks at once is applied once", async () => {
    const { store, polar, billing, other } = setup();
    const user = await account(store);
    const { active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    const outcomes = await Promise.all([send(billing, active), send(other, active)]);
    expect(outcomes.map((o) => o.body["outcome"]).sort()).toEqual(["applied", "duplicate"]);
    expect(await auditTypes(store, user)).toEqual(["account.plan.changed:billing"]);
  });

  test("a subscription of a customer without our external id changes nobody's plan; an error names the customer", async () => {
    const { store, polar, billing, errors } = setup();
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month, { externalId: false });
    expect((await send(billing, active)).body).toEqual({ ok: true, outcome: "unknown_customer" });
    expect((await plan(store, user)).plan).toBe("free");
    expect(await store.billing.subscription(sub.id)).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`Polar customer ${sub.customer_id} matches no account`);
    expect(errors[0]).not.toContain(user.email);
  });

  test("an operator's plan (internal) stays; the subscription is still recorded", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    await store.quotas.setPlan(user.id, "internal", "ops@easier.test", "operator");
    const { active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, active);
    const p = await plan(store, user);
    expect([p.plan, p.status]).toEqual(["internal", "active"]);
    expect((await auditTypes(store, user)).sort()).toEqual(["account.billing.changed:billing", "account.plan.changed:operator"]);
  });

  test("the reconcile fixes drift from deliveries that never arrived, by one task per hour", async () => {
    const { store, polar, billing, other } = setup();
    const user = await account(store);
    // Subscribed, but no delivery reached us.
    const { sub } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    clock.now = Date.UTC(2026, 11, 20, 10, 5);
    const claimants = await Promise.all([billing.reconcileIfDue("task-a"), other.reconcileIfDue("task-b")]);
    expect(claimants.sort()).toEqual(["done", "taken"]);
    expect((await plan(store, user)).plan).toBe("pro");
    // The same hour again: nobody.
    expect(await billing.reconcileIfDue("task-a")).toBe("taken");

    // Revoked without a delivery: it's no longer listed as active, so the reconcile asks Polar about it.
    clock.now += DAY;
    polar.revoke(sub.id);
    clock.now += 60 * 60 * 1000;
    expect(await billing.reconcileIfDue("task-a")).toBe("done");
    let p = await plan(store, user);
    expect([p.plan, p.status]).toEqual(["pro", "ended"]);
    // The grace period ends; a missed sweep is caught by the next reconcile.
    clock.now += GRACE_MS + 60 * 60 * 1000;
    expect(await other.reconcileIfDue("task-b")).toBe("done");
    p = await plan(store, user);
    expect([p.plan, p.status]).toEqual(["free", "ended"]);
  });

  test("a failed reconcile is retried by any task after 10 minutes", async () => {
    const { polar, billing, other } = setup();
    clock.now = Date.UTC(2026, 11, 21, 8, 1);
    polar.down = true;
    expect(await billing.reconcileIfDue("task-a")).toBe("failed");
    expect(await other.reconcileIfDue("task-b")).toBe("taken");
    polar.down = false;
    clock.now += 10 * 60 * 1000;
    expect(await other.reconcileIfDue("task-b")).toBe("done");
  });

  const iso = (t: number) => new Date(t).toISOString();

  test("checkout is refused while any subscription isn't over in Polar's terms; allowed again once it ended", async () => {
    const { store, polar, billing } = setup();
    const refusal = (user: UserRecord) => billing.checkout(user, "month").then(() => null, (e: unknown) => e as DomainError);
    for (const status of ["trialing", "past_due", "unpaid", "incomplete", "paused"]) {
      const user = await account(store);
      const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
      await send(billing, active);
      clock.now += 1000;
      await send(billing, polar.setStatus(sub.id, status));
      const err = await refusal(user);
      expect([status, err?.code, err?.status]).toEqual([status, "already_subscribed", 409]);
      expect(err!.message).toContain(
        status === "trialing" ? "You already have Pro" : status === "paused" ? "is paused: resume it" : "update your payment method",
      );
    }
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, active);
    clock.now += DAY;
    // Canceled but paid until the period's end: still open (uncancel it in the portal).
    await send(billing, polar.cancel(sub.id));
    expect((await refusal(user))?.code).toBe("already_subscribed");
    clock.now = Date.parse(polar.get(sub.id).current_period_end);
    await send(billing, polar.revoke(sub.id));
    expect(await plan(store, user)).toMatchObject({ plan: "pro", status: "ended" });
    // Ended, in its grace period: subscribing again is allowed.
    expect(await billing.checkout(user, "month")).toStartWith("https://sandbox.polar.test/checkout/");
  });

  test("trialing is Pro; unpaid is a failed payment; several subscriptions at once add up", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month, { status: "trialing" });
    await send(billing, active);
    let p = await plan(store, user);
    expect([p.plan, p.status, p.interval]).toEqual(["pro", "active", "month"]);
    clock.now += DAY;
    const unpaidAt = clock.now;
    await send(billing, polar.setStatus(sub.id, "unpaid"));
    p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "past_due", iso(unpaidAt + GRACE_MS)]);
    // A second one, active (bought in Polar directly): Pro, active, its interval.
    const second = polar.subscribe(user.id, user.email, TEST_POLAR.products.year!);
    await send(billing, second.active);
    p = await plan(store, user);
    expect([p.plan, p.status, p.interval, p.grace_until]).toEqual(["pro", "active", "year", null]);
    // It ends: the grace running longest of the two (the end's, a day after the failure's) applies.
    clock.now += DAY;
    const endedAt = clock.now;
    await send(billing, polar.revoke(second.sub.id));
    p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "ended", iso(endedAt + GRACE_MS)]);
    clock.now = endedAt + GRACE_MS;
    expect(await billing.sweep()).toBeGreaterThanOrEqual(1);
    p = await plan(store, user);
    expect([p.plan, p.status]).toEqual(["free", "ended"]);
  });

  test("a stale past_due_at Polar keeps after a recovery doesn't backdate the next failure's grace", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, active);
    clock.now += 30 * DAY;
    const firstFailure = clock.now;
    await send(billing, polar.pastDue(sub.id));
    clock.now += DAY;
    await send(billing, polar.recover(sub.id, { keepPastDueAt: true }));
    expect(polar.get(sub.id).past_due_at).toBe(iso(firstFailure));
    let p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "active", null]);
    // A month later another failure, Polar's past_due_at still the first one's: the grace starts now.
    clock.now += 30 * DAY;
    const secondFailure = clock.now;
    await send(billing, polar.pastDue(sub.id, { keepPastDueAt: true }));
    expect(polar.get(sub.id).past_due_at).toBe(iso(firstFailure));
    p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "past_due", iso(secondFailure + GRACE_MS)]);
  });

  test("an ended subscription that failed to pay first: the grace runs from the failure, unless a recovery came after", async () => {
    const { store, polar, billing } = setup();
    // The past-due delivery never arrived; Polar revokes it 3 days after the failure.
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, active);
    clock.now += 30 * DAY;
    const failedAt = clock.now;
    polar.pastDue(sub.id);
    clock.now += 3 * DAY;
    await send(billing, polar.revoke(sub.id));
    let p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "ended", iso(failedAt + GRACE_MS)]);

    // A failure, a recorded recovery (Polar keeps the stale past_due_at), then the end: 7 days from the end.
    const other = await account(store);
    const second = polar.subscribe(other.id, other.email, TEST_POLAR.products.month);
    await send(billing, second.active);
    clock.now += 30 * DAY;
    await send(billing, polar.pastDue(second.sub.id));
    clock.now += DAY;
    await send(billing, polar.recover(second.sub.id, { keepPastDueAt: true }));
    clock.now += 10 * DAY;
    const endedAt = clock.now;
    await send(billing, polar.revoke(second.sub.id));
    expect(polar.get(second.sub.id).past_due_at).not.toBeNull();
    p = await plan(store, other);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "ended", iso(endedAt + GRACE_MS)]);
  });

  test("versions keep Polar's microseconds: an older state in the same millisecond, or the same version, changes nothing", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, active);
    clock.now += DAY;
    const second = iso(clock.now).slice(0, 19);
    const newer = polar.stateAt(sub.id, "subscription.past_due", { status: "past_due", past_due_at: `${second}.123900Z` }, `${second}.123900Z`);
    const older = polar.stateAt(sub.id, "subscription.updated", { status: "active" }, `${second}.123100Z`);
    const same = polar.stateAt(sub.id, "subscription.revoked", { status: "canceled", ended_at: `${second}.123900Z` }, `${second}.123900Z`);
    expect((await send(billing, newer)).body).toEqual({ ok: true, outcome: "applied" });
    expect((await send(billing, older)).body).toEqual({ ok: true, outcome: "stale" });
    expect((await send(billing, same)).body).toEqual({ ok: true, outcome: "stale" });
    const recorded = (await store.billing.subscription(sub.id))!;
    expect([recorded.status, recorded.modifiedUs]).toEqual(["past_due", Date.parse(`${second}Z`) * 1000 + 123_900]);
    expect((await plan(store, user)).status).toBe("past_due");
  });

  test("a subscription moved to another account (its external id changed) derives the account it left again", async () => {
    const { store, polar, billing } = setup();
    const from = await account(store);
    const to = await account(store);
    const { sub, active } = polar.subscribe(from.id, from.email, TEST_POLAR.products.month);
    await send(billing, active);
    expect((await plan(store, from)).plan).toBe("pro");
    clock.now += DAY;
    expect((await send(billing, polar.reassign(sub.id, to.id))).body).toEqual({ ok: true, outcome: "applied" });
    const left = await plan(store, from);
    // No subscription left: Free, as if never subscribed (no billing block while billing is off).
    expect([left.plan, left.status ?? ""]).toEqual(["free", ""]);
    expect((await plan(store, to)).plan).toBe("pro");
    expect((await store.billing.subscription(sub.id))!.userId).toBe(to.id);
  });

  test("legacy_product_ids: subscriptions on a former Pro product keep Pro", async () => {
    const { store, polar, billing } = setup({
      ...TEST_POLAR,
      products: { month: "prod_pro_monthly_v2", legacy: [TEST_POLAR.products.month] },
    });
    const user = await account(store);
    await send(billing, polar.subscribe(user.id, user.email, TEST_POLAR.products.month).active);
    const p = await plan(store, user);
    expect([p.plan, p.status, p.interval]).toEqual(["pro", "active", ""]);
  });

  test("the reconcile pages through Polar's list and stops asking about 404s and long-over unpaid subscriptions", async () => {
    const { store, polar, billing } = setup();
    clock.now = Date.UTC(2027, 1, 1, 9, 5);
    polar.pageSize = 2;
    const users: UserRecord[] = [];
    for (let i = 0; i < 5; i++) {
      const user = await account(store);
      users.push(user);
      polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    }
    // No delivery arrived: the reconcile finds all five, over three pages.
    await billing.reconcile();
    expect(polar.listPages).toBe(3);
    for (const user of users) expect((await plan(store, user)).plan).toBe("pro");

    // Polar forgets one recorded as active: asked once (404), then no more.
    const forgotten = await account(store);
    const lost = polar.subscribe(forgotten.id, forgotten.email, TEST_POLAR.products.month);
    await send(billing, lost.active);
    polar.forget(lost.sub.id);
    expect((await billing.reconcile()).gone).toBeGreaterThanOrEqual(1);
    await billing.reconcile();
    expect(polar.fetched.filter((id) => id === lost.sub.id)).toHaveLength(1);

    // Unpaid (not in Polar's active list): asked about during its grace, not once that ended long ago.
    const unpaid = await account(store);
    const late = polar.subscribe(unpaid.id, unpaid.email, TEST_POLAR.products.month);
    await send(billing, late.active);
    clock.now += DAY;
    await send(billing, polar.setStatus(late.sub.id, "unpaid"));
    await billing.reconcile();
    expect(polar.fetched).toContain(late.sub.id);
    clock.now += GRACE_MS + 31 * DAY;
    polar.fetched.length = 0;
    await billing.reconcile();
    expect(polar.fetched).not.toContain(late.sub.id);
    expect((await plan(store, unpaid)).plan).toBe("free");
  });
  test("a recovery's stale past_due_at can't end a later failure's grace early: an unpaid update a second later, repeated ends", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, active);
    clock.now += 30 * DAY;
    const firstFailure = clock.now;
    await send(billing, polar.pastDue(sub.id));
    clock.now += DAY;
    await send(billing, polar.recover(sub.id, { keepPastDueAt: true }));
    // A month later another failure (Polar's past_due_at still the first one's), then unpaid a second later.
    clock.now += 30 * DAY;
    const secondFailure = clock.now;
    await send(billing, polar.pastDue(sub.id, { keepPastDueAt: true }));
    clock.now += 1000;
    await send(billing, polar.setStatus(sub.id, "unpaid"));
    expect(polar.get(sub.id).past_due_at).toBe(iso(firstFailure));
    let p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "past_due", iso(secondFailure + GRACE_MS)]);
    // It ends, and Polar updates the ended subscription again: the grace still runs from the second failure.
    clock.now += 2 * DAY;
    await send(billing, polar.revoke(sub.id));
    clock.now += DAY;
    await send(billing, polar.setStatus(sub.id, "canceled"));
    p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "ended", iso(secondFailure + GRACE_MS)]);

    // A failure, a recorded recovery, then the end and a second ended update: 7 days from the end, both times.
    const other = await account(store);
    const second = polar.subscribe(other.id, other.email, TEST_POLAR.products.month);
    await send(billing, second.active);
    clock.now += 30 * DAY;
    await send(billing, polar.pastDue(second.sub.id));
    clock.now += DAY;
    await send(billing, polar.recover(second.sub.id, { keepPastDueAt: true }));
    clock.now += 10 * DAY;
    const endedAt = clock.now;
    await send(billing, polar.revoke(second.sub.id));
    clock.now += 1000;
    await send(billing, polar.setStatus(second.sub.id, "canceled"));
    p = await plan(store, other);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "ended", iso(endedAt + GRACE_MS)]);
  });

  test("first seen ended: Polar's past_due_at counts only within one billing period before the end", async () => {
    const { store, polar, billing } = setup();
    // Nothing delivered before the end. A failure that recovered, a renewal, then the end over a period later.
    const user = await account(store);
    const { sub } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    clock.now += 30 * DAY;
    polar.pastDue(sub.id);
    clock.now += DAY;
    polar.recover(sub.id, { keepPastDueAt: true });
    polar.cycle(sub.id);
    clock.now = Date.parse(polar.get(sub.id).current_period_end) + DAY;
    const endedAt = clock.now;
    await send(billing, polar.revoke(sub.id));
    let p = await plan(store, user);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "ended", iso(endedAt + GRACE_MS)]);

    // A failure 3 days before the end, nothing delivered before it: the grace runs from the failure.
    const late = await account(store);
    const second = polar.subscribe(late.id, late.email, TEST_POLAR.products.month);
    clock.now += 30 * DAY;
    const failedAt = clock.now;
    polar.pastDue(second.sub.id);
    clock.now += 3 * DAY;
    await send(billing, polar.revoke(second.sub.id));
    p = await plan(store, late);
    expect([p.plan, p.status, p.grace_until]).toEqual(["pro", "ended", iso(failedAt + GRACE_MS)]);
  });

  test("two first deliveries of one subscription naming different accounts: the newer is stored, only its account has Pro", async () => {
    const { store, polar, billing, other } = setup();
    for (let i = 0; i < 5; i++) {
      const from = await account(store);
      const to = await account(store);
      // Neither delivery has arrived yet: no row to lock. The newer one names another account.
      const { sub, active } = polar.subscribe(from.id, from.email, TEST_POLAR.products.month);
      clock.now += 1000;
      const moved = polar.reassign(sub.id, to.id);
      const outcomes = await Promise.all([send(billing, active), send(other, moved)]);
      expect(outcomes.every((o) => o.status === 200)).toBe(true);
      const recorded = (await store.billing.subscription(sub.id))!;
      expect([recorded.userId, recorded.modifiedAt]).toEqual([to.id, Date.parse(polar.get(sub.id).modified_at!)]);
      expect([(await plan(store, from)).plan, (await plan(store, to)).plan]).toEqual(["free", "pro"]);
    }
  });

  test("the owner changing while the accounts are locked: rolled back and locked again, a few times at most", async () => {
    const attempts: number[] = [];
    let move: (id: string, attempt: number) => Promise<void> = async () => {};
    const { store, otherStore, polar, billing } = setup(TEST_POLAR, {
      beforeAccountLocks: async (id, attempt) => {
        attempts.push(attempt);
        await move(id, attempt);
      },
    });
    // Only Postgres runs transactions side by side (SQLite runs one write transaction at a time).
    if (store.db.kind !== "postgres") return;
    const [from, to, elsewhere] = [await account(store), await account(store), await account(store)];
    const { sub, active } = polar.subscribe(from.id, from.email, TEST_POLAR.products.month);
    await send(billing, active);
    // A writer that doesn't take the subscription's lock moves it (and left that account on Pro) once, in between.
    move = async (id, attempt) => {
      if (attempt > 0) return;
      await otherStore.db.run("UPDATE billing_subscriptions SET user_id = ? WHERE id = ?", elsewhere.id, id);
      await otherStore.db.run("UPDATE users SET plan = 'pro' WHERE id = ?", elsewhere.id);
    };
    attempts.length = 0;
    clock.now += DAY;
    expect((await send(billing, polar.reassign(sub.id, to.id))).body).toEqual({ ok: true, outcome: "applied" });
    expect(attempts).toEqual([0, 1]);
    expect((await store.billing.subscription(sub.id))!.userId).toBe(to.id);
    // The account it was found on under the locks is derived again: no subscription, Free.
    expect([(await plan(store, to)).plan, (await plan(store, elsewhere)).plan]).toEqual(["pro", "free"]);

    // Moving every time: given up after 3 attempts, nothing recorded (Polar retries the delivery).
    move = async (id, attempt) => {
      await otherStore.db.run("UPDATE billing_subscriptions SET user_id = ? WHERE id = ?", attempt % 2 ? to.id : elsewhere.id, id);
    };
    attempts.length = 0;
    clock.now += DAY;
    const restless = polar.reassign(sub.id, from.id);
    await expect(send(billing, restless)).rejects.toThrow("moved while locking");
    expect(attempts).toEqual([0, 1, 2]);
    expect(await store.billing.eventOutcome(restless.id)).toBeNull();
  });

  test("an incomplete subscription (its payment to fix): checkout points to the portal, and the portal opens", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month, { status: "incomplete" });
    await send(billing, active);
    expect(await plan(store, user)).toMatchObject({ plan: "free" });
    const err = await billing.checkout(user, "month").then(() => null, (e: unknown) => e as DomainError);
    expect([err?.code, err?.message]).toEqual(["already_subscribed", expect.stringContaining("update your payment method")]);
    expect(await billing.portal(user)).toBe(`https://sandbox.polar.test/portal/${user.id}`);
    // Never a customer: no portal.
    const stranger = await account(store);
    const none = await billing.portal(stranger).then(() => null, (e: unknown) => e as DomainError);
    expect(none?.code).toBe("no_subscription");
  });

  test("two paid Pro subscriptions on one account (two checkouts went through): an error for an operator to refund one", async () => {
    const { store, polar, billing, errors } = setup();
    const user = await account(store);
    const first = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, first.active);
    expect(errors).toEqual([]);
    const second = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await send(billing, second.active);
    expect((await plan(store, user)).plan).toBe("pro");
    const line = errors.find((e) => e.includes("2 paid Pro subscriptions"));
    expect(line).toContain(first.sub.id);
    expect(line).toContain(second.sub.id);
    expect(line).toContain("refund");
  });

  test("Pro that pays nothing, or with a forever discount: still Pro, and an error once per new state", async () => {
    const { store, polar, billing, errors } = setup();
    const alerts = () => errors.filter((e) => e.includes("check its price"));
    // A product with a 0 price in some currency, or a 100% code: Polar charges nothing.
    const free = await account(store);
    const zero = polar.subscribe(free.id, free.email, TEST_POLAR.products.month, { amount: 0 });
    expect((await send(billing, zero.created)).body).toEqual({ ok: true, outcome: "applied" });
    expect((await plan(store, free)).plan).toBe("pro");
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain(`subscription ${zero.sub.id}`);
    expect(alerts()[0]).toContain("pays 0 USD");
    // A replay: no new line. A newer state of it: one more. The reconcile finding that same state: none.
    await send(billing, zero.created);
    expect(alerts()).toHaveLength(1);
    await send(billing, zero.active);
    expect(alerts()).toHaveLength(2);
    await billing.reconcile();
    expect(alerts()).toHaveLength(2);

    // A discount for as long as it lasts: named by its code.
    const comped = await account(store);
    const discount = { id: "dis_1", name: "Friends", code: "FRIENDS", type: "percentage", duration: "forever" };
    const forever = polar.subscribe(comped.id, comped.email, TEST_POLAR.products.month, { amount: 600, discount });
    await send(billing, forever.created);
    expect((await plan(store, comped)).plan).toBe("pro");
    expect(alerts()).toHaveLength(3);
    expect(alerts()[2]).toContain("forever discount FRIENDS");
    expect(alerts()[2]).not.toContain("pays 0");

    // Full price, or a first-month discount (`once`): nothing to say. Neither for a subscription that gives no Pro.
    const paying = await account(store);
    const once = { ...discount, code: "FIRSTMONTH", duration: "once" };
    await send(billing, polar.subscribe(paying.id, paying.email, TEST_POLAR.products.month, { amount: 100, discount: once }).created);
    const other = await account(store);
    await send(billing, polar.subscribe(other.id, other.email, "prod_something_else", { amount: 0 }).created);
    const unpaid = await account(store);
    await send(billing, polar.subscribe(unpaid.id, unpaid.email, TEST_POLAR.products.month, { amount: 0, status: "incomplete" }).created);
    expect(alerts()).toHaveLength(3);
  });
}
