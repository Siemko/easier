/**
 * Billing cases shared by the SQLite (billing.test.ts) and Postgres (store/quotas.pg.test.ts) suites, against a fake
 * Polar (testing/fake-polar.ts) whose deliveries are signed like Polar's and verified by the real SDK: subscribe,
 * upgrade, cancel, downgrade after the grace period, failed payments, replays, out-of-order deliveries, concurrent
 * deliveries, the reconcile fixing drift, and what a downgrade does to apps (nothing deleted).
 */
import { expect, test } from "bun:test";
import { Billing } from "./billing.ts";
import type { PolarConfig } from "./billing-config.ts";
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
  const setup = () => {
    const [a, b] = backend().stores;
    const polar = new FakePolar(TEST_POLAR.webhookSecret, () => clock.now);
    const make = (store: ControlPlaneStore) =>
      new Billing(store, TEST_POLAR, polar, { webOrigin: "https://easier.test", now: () => clock.now, log: () => {} });
    return { store: a, polar, billing: make(a), other: make(b) };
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

  test("a subscription of a customer without our external id changes nobody's plan", async () => {
    const { store, polar, billing } = setup();
    const user = await account(store);
    const { active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month, { externalId: false });
    expect((await send(billing, active)).body).toEqual({ ok: true, outcome: "unknown_customer" });
    expect((await plan(store, user)).plan).toBe("free");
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
}
