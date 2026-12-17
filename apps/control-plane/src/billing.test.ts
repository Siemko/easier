import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Billing, isoMicros, snapshotFromPolar } from "./billing.ts";
import { billingCases, TEST_POLAR } from "./billing.cases.ts";
import { parsePolarConfig } from "./billing-config.ts";
import { migrate } from "./db/migrate.ts";
import { createControlPlaneHandler } from "./server.ts";
import { IapSseHub } from "./sse.ts";
import { PLANS } from "./plans.ts";
import { deriveBilling, GRACE_MS, type SubscriptionSnapshot } from "./store/billing.ts";
import { ControlPlaneStore } from "./store/index.ts";
import { awakeContainersExceeded } from "./store/quotas.ts";
import { FakePolar } from "./testing/fake-polar.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 15);
const products = { month: "prod_m", year: "prod_y" };
const sub = (patch: Partial<SubscriptionSnapshot>): SubscriptionSnapshot => ({
  modifiedUs: (patch.modifiedAt ?? NOW - DAY) * 1000,
  id: "sub_1",
  userId: "usr_1",
  customerId: "cus_1",
  productId: "prod_m",
  status: "active",
  cancelAtPeriodEnd: false,
  currentPeriodEnd: NOW + 10 * DAY,
  pastDueAt: 0,
  endedAt: 0,
  modifiedAt: NOW - DAY,
  ...patch,
});

describe("deriveBilling", () => {
  test("no subscription, or one never paid: Free with no status", () => {
    expect(deriveBilling([], products, NOW)).toMatchObject({ plan: "free", status: "" });
    expect(deriveBilling([sub({ status: "incomplete" })], products, NOW)).toMatchObject({ plan: "free", status: "" });
    expect(deriveBilling([sub({ status: "active", productId: "prod_other" })], products, NOW).plan).toBe("free");
  });

  test("active: Pro, with the period's end, the interval and whether it cancels", () => {
    expect(deriveBilling([sub({ productId: "prod_y", cancelAtPeriodEnd: true })], products, NOW)).toEqual({
      plan: "pro",
      status: "active",
      periodEnd: NOW + 10 * DAY,
      cancelAtPeriodEnd: true,
      graceUntil: 0,
      interval: "year",
    });
  });

  test("past due: Pro for 7 days from the failed payment, then Free", () => {
    const failed = sub({ status: "past_due", pastDueAt: NOW - 2 * DAY });
    expect(deriveBilling([failed], products, NOW)).toMatchObject({
      plan: "pro",
      status: "past_due",
      graceUntil: NOW - 2 * DAY + GRACE_MS,
    });
    expect(deriveBilling([failed], products, NOW + 5 * DAY)).toMatchObject({ plan: "free", status: "ended", graceUntil: 0 });
  });

  test("ended: 7 days from its end, or from the failed payment before it", () => {
    expect(deriveBilling([sub({ status: "canceled", endedAt: NOW - DAY })], products, NOW)).toMatchObject({
      plan: "pro",
      status: "ended",
      graceUntil: NOW - DAY + GRACE_MS,
    });
    expect(
      deriveBilling([sub({ status: "canceled", endedAt: NOW - DAY, pastDueAt: NOW - 8 * DAY })], products, NOW),
    ).toMatchObject({ plan: "free", status: "ended" });
  });

  test("legacy products give Pro (interval unknown); other products nothing", () => {
    const withLegacy = { ...products, legacy: ["prod_old"] };
    expect(deriveBilling([sub({ productId: "prod_old" })], withLegacy, NOW)).toMatchObject({ plan: "pro", interval: "" });
    expect(deriveBilling([sub({ productId: "prod_old" })], products, NOW).plan).toBe("free");
  });

  test("an active subscription wins over an ended one", () => {
    const subs = [sub({ id: "a", status: "canceled", endedAt: NOW - DAY }), sub({ id: "b", productId: "prod_y" })];
    expect(deriveBilling(subs, products, NOW)).toMatchObject({ plan: "pro", status: "active", interval: "year" });
  });
});

describe("snapshotFromPolar", () => {
  test("reads Polar's fields; refuses what isn't a subscription", () => {
    const polar = new FakePolar("s", () => NOW);
    const { sub: raw } = polar.subscribe("usr_9", "a@b.c", "prod_m");
    expect(snapshotFromPolar(raw)).toMatchObject({
      id: raw.id,
      userId: "usr_9",
      customerId: raw.customer_id,
      productId: "prod_m",
      status: "active",
      currentPeriodEnd: NOW + 30 * DAY,
    });
    expect(snapshotFromPolar({ id: "x" })).toBeNull();
    expect(snapshotFromPolar(null)).toBeNull();
    expect(snapshotFromPolar({ id: "x", status: "active", product_id: "p" })).toBeNull();
  });

  test("keeps Polar's microseconds as the version", () => {
    expect(isoMicros("2026-12-01T12:00:00.123900Z")).toBe(Date.UTC(2026, 11, 1, 12) * 1000 + 123_900);
    expect(isoMicros("2026-12-01T12:00:00.123100Z")).toBe(Date.UTC(2026, 11, 1, 12) * 1000 + 123_100);
    expect(isoMicros("2026-12-01T12:00:00Z")).toBe(Date.UTC(2026, 11, 1, 12) * 1000);
    expect(isoMicros("2026-12-01T13:00:00.5+01:00")).toBe(Date.UTC(2026, 11, 1, 12) * 1000 + 500_000);
    expect(isoMicros("nope")).toBe(0);
    const snap = snapshotFromPolar({ id: "s", status: "active", product_id: "p", modified_at: "2026-12-01T12:00:00.123900Z" })!;
    expect([snap.modifiedUs, snap.modifiedAt]).toEqual([Date.UTC(2026, 11, 1, 12) * 1000 + 123_900, Date.UTC(2026, 11, 1, 12) + 123]);
  });
});

describe("EASIER_POLAR", () => {
  test("parsed: required fields, server, the optional yearly product; never echoes a secret", () => {
    expect(parsePolarConfig(undefined)).toBeNull();
    expect(parsePolarConfig(" ")).toBeNull();
    expect(
      parsePolarConfig(
        JSON.stringify({ server: "sandbox", access_token: "t", webhook_secret: "w", pro_monthly_product_id: "m" }),
      ),
    ).toEqual({ server: "sandbox", accessToken: "t", webhookSecret: "w", products: { month: "m" } });
    expect(() => parsePolarConfig("polar_oat_secret")).toThrow("must be a JSON object");
    expect(() => parsePolarConfig(JSON.stringify({ access_token: "t", webhook_secret: "w" }))).toThrow(
      "pro_monthly_product_id is required",
    );
    expect(() =>
      parsePolarConfig(
        JSON.stringify({ server: "live", access_token: "t", webhook_secret: "w", pro_monthly_product_id: "m" }),
      ),
    ).toThrow('server must be "sandbox" or "production"');
    const base = { access_token: "t", webhook_secret: "w", pro_monthly_product_id: "m2" };
    expect(parsePolarConfig(JSON.stringify({ ...base, legacy_product_ids: ["m1", " m0 ", "m2", "m1"] }))!.products).toEqual({
      month: "m2",
      legacy: ["m1", "m0"],
    });
    expect(() => parsePolarConfig(JSON.stringify({ ...base, legacy_product_ids: "m1" }))).toThrow(
      "legacy_product_ids must be a list",
    );
  });
});

describe("billing on SQLite", () => {
  let dir: string;
  let store: ControlPlaneStore;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "easier-billing-"));
    store = await ControlPlaneStore.open({ dbPath: join(dir, "cp.db"), storageDir: join(dir, "storage") });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  billingCases("sqlite", () => ({ stores: [store, store] }));

  test("migration: apps kept always on before the limit are grandfathered, once", async () => {
    const owner = await store.users.upsert("grandfather@acme.com");
    const { app } = await store.apps.createOrGet(owner, "grandfathered-app");
    const { app: later } = await store.apps.createOrGet(owner, "later-app");
    // A database from before the column: dropped, the app always on.
    await store.db.exec("ALTER TABLE apps DROP COLUMN always_on_grandfathered");
    await store.db.run("UPDATE apps SET always_on = 1 WHERE id = ?", app.id);
    await migrate(store.db, { defaultEnvId: "local" });
    const flag = async (id: string) =>
      Number((await store.db.get<{ g: number }>("SELECT always_on_grandfathered AS g FROM apps WHERE id = ?", id))!.g);
    expect(await flag(app.id)).toBe(1);
    // Later runs grandfather nothing more.
    await store.db.run("UPDATE apps SET always_on = 1 WHERE id = ?", later.id);
    await migrate(store.db, { defaultEnvId: "local" });
    expect(await flag(later.id)).toBe(0);
  });
});

describe("billing over the API", () => {
  const BASE = "http://localhost:4000";
  let dir: string;
  let store: ControlPlaneStore;
  let polar: FakePolar;
  let handle: (req: Request) => Promise<Response>;
  let off: (req: Request) => Promise<Response>;
  let n = 0;
  const errors: string[] = [];

  beforeAll(async () => {
    process.env["EASIER_DEV_AUTH"] = "true";
    process.env["EASIER_DEV_MODE"] = "true";
    dir = mkdtempSync(join(tmpdir(), "easier-billing-routes-"));
    store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
    polar = new FakePolar(TEST_POLAR.webhookSecret, Date.now);
    const billing = new Billing(store, TEST_POLAR, polar, {
      webOrigin: "http://localhost:3000",
      log: () => {},
      error: (line) => errors.push(line),
    });
    const sse = new IapSseHub(store.db);
    handle = createControlPlaneHandler(store, sse, { iapPort: 8080, webOrigin: "http://localhost:3000", billing });
    off = createControlPlaneHandler(store, sse, { iapPort: 8080, webOrigin: "http://localhost:3000" });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    delete process.env["EASIER_POLAR"];
    delete process.env["WEB_ORIGIN"];
  });

  const configure = (config = TEST_POLAR) => {
    process.env["EASIER_POLAR"] = JSON.stringify({
      server: config.server,
      access_token: config.accessToken,
      webhook_secret: config.webhookSecret,
      pro_monthly_product_id: config.products.month,
      ...(config.products.year ? { pro_yearly_product_id: config.products.year } : {}),
    });
    process.env["WEB_ORIGIN"] = "https://easier.test";
  };

  async function signIn(actorType: "human" | "agent" = "human") {
    const email = `billing-api-${++n}@acme.com`;
    const login = await handle(
      new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email, actor_type: actorType }) }),
    );
    const { token, user } = (await login.json()) as { token: string; user: { id: string; email: string } };
    const call = async (method: string, path: string, body?: unknown, h = handle) => {
      const res = await h(
        new Request(`${BASE}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      return { res, body: (await res.json()) as Record<string, any> };
    };
    return { user, call };
  }

  const post = (d: { body: string; headers: Headers }, h = handle) =>
    h(new Request(`${BASE}/v1/billing/polar/webhook`, { method: "POST", body: d.body, headers: d.headers }));

  test("the webhook: verified by the SDK (403 for a bad signature or another secret), unknown types acknowledged", async () => {
    const { user } = await signIn();
    const { active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    const tampered = new Headers(active.headers);
    expect((await post({ body: active.body.replace("active", "actives"), headers: tampered })).status).toBe(403);
    const unsigned = new Headers(active.headers);
    unsigned.delete("webhook-signature");
    expect((await post({ body: active.body, headers: unsigned })).status).toBe(403);
    const forged = polar.deliver("subscription.active", JSON.parse(active.body).data, undefined, "whsec_someone_else");
    expect((await post(forged)).status).toBe(403);
    expect((await store.quotas.account(user.id)).plan).toBe("free");
    // Signed deliveries that fail verification are logged (a wrong webhook_secret shows up here, not only in Polar's
    // dashboard), naming the delivery and never a secret; the unsigned request isn't.
    expect(errors).toHaveLength(2);
    errors.forEach((line, i) => {
      const id = (i === 0 ? active : forged).headers.get("webhook-id");
      expect(line).toContain(`[billing] webhook ${id}: refused (403), No matching signature found`);
      expect(line).toContain("webhook_secret isn't this endpoint's secret");
      expect(line).not.toContain("whsec_");
    });

    expect((await post(polar.deliver("subscription.unheard_of", {}))).status).toBe(202);
    expect((await post(polar.deliver("order.paid", { id: "ord_1" }))).status).toBe(202);
    const res = await post(active);
    expect([res.status, await res.json()]).toEqual([200, { ok: true, outcome: "applied" }]);
    expect((await store.quotas.account(user.id)).plan).toBe("pro");
    // Billing off: 404.
    expect((await post(active, off)).status).toBe(404);
  });

  test("checkout: a session for the person's own customer; yearly only when configured; agents refused", async () => {
    configure();
    const { user, call } = await signIn();
    const { res, body } = await call("POST", "/v1/billing/checkout", { interval: "year" });
    expect(res.status).toBe(200);
    expect(body["url"]).toStartWith("https://sandbox.polar.test/checkout/");
    expect(polar.checkouts.at(-1)).toEqual({
      productId: TEST_POLAR.products.year!,
      externalCustomerId: user.id,
      email: user.email,
      successUrl: "http://localhost:3000/settings?checkout=success#plan",
      returnUrl: "http://localhost:3000/settings#plan",
    });
    expect((await call("POST", "/v1/billing/checkout", { interval: "week" })).res.status).toBe(400);
    expect((await call("POST", "/v1/billing/checkout", {}, off)).res.status).toBe(404);
    const agent = await signIn("agent");
    expect((await agent.call("POST", "/v1/billing/checkout", {})).body["error"]).toBe("agents_cannot_manage_billing");

    // The portal needs a subscription; once subscribed, checkout refers to the portal instead.
    expect((await call("POST", "/v1/billing/portal")).body["error"]).toBe("no_subscription");
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await post(active);
    expect((await call("POST", "/v1/billing/checkout", {})).body["error"]).toBe("already_subscribed");
    const portal = await call("POST", "/v1/billing/portal");
    expect(portal.body["url"]).toBe(`https://sandbox.polar.test/portal/${user.id}`);
    // A failed payment is fixed in the portal, not with a second subscription.
    await post(polar.pastDue(sub.id));
    const again = await call("POST", "/v1/billing/checkout", {});
    expect([again.res.status, again.body["error"]]).toEqual([409, "already_subscribed"]);
    expect(again.body["message"]).toContain("update your payment method");
  });

  test("usage shows the plan and subscription; refusals on Free point at the upgrade, on Pro at the request form", async () => {
    configure();
    const { user, call } = await signIn();
    let usage = (await call("GET", "/v1/me/usage")).body;
    expect(usage["plan"]).toEqual({ id: "free", name: "Free" });
    expect(usage["upgrade_url"]).toBe("https://easier.test/settings#plan");
    expect(usage["upgrade_plan"]).toBe("pro");
    expect(usage["billing"]).toMatchObject({ enabled: true, status: "", intervals: ["month", "year"] });
    expect(usage["limits"].find((l: any) => l.name === "always_on_apps")).toMatchObject({ used: 0, max: 0 });

    await store.quotas.setOverrides(user.id, { active_apps: 0 }, "ops@easier.test", "test");
    let refusal = (await call("POST", "/v1/apps", { name: `refused-${n}` })).body;
    expect(refusal).toMatchObject({ limit: "active_apps", upgrade_url: "https://easier.test/settings#plan", upgrade_plan: "pro" });
    expect(refusal["message"]).toEndWith("Pro has higher limits: upgrade in Settings, https://easier.test/settings#plan");

    await post(polar.subscribe(user.id, user.email, TEST_POLAR.products.month).active);
    usage = (await call("GET", "/v1/me/usage")).body;
    expect(usage["plan"]).toEqual({ id: "pro", name: "Pro" });
    expect(usage["upgrade_plan"]).toBeUndefined();
    expect(usage["upgrade_url"]).toBe("https://github.com/Siemko/easier/issues/new?template=limit-increase.yml");
    expect(usage["billing"]).toMatchObject({ status: "active", interval: "month", cancel_at_period_end: false });
    refusal = (await call("POST", "/v1/apps", { name: `refused-again-${n}` })).body;
    expect(refusal["upgrade_plan"]).toBeUndefined();
    expect(refusal["message"]).toContain("request a higher one");

    // Monthly only: the yearly interval isn't offered, and checkout refuses it.
    configure({ ...TEST_POLAR, products: { month: TEST_POLAR.products.month } });
    expect((await call("GET", "/v1/me/usage")).body["billing"]["intervals"]).toEqual(["month"]);
  });

  test("after a cancel, in the grace period: the upgrade is offered again and checkout allowed", async () => {
    configure();
    const { user, call } = await signIn();
    const { sub, active } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
    await post(active);
    await post(polar.cancel(sub.id));
    await post(polar.revoke(sub.id));
    const usage = (await call("GET", "/v1/me/usage")).body;
    expect(usage["plan"]).toEqual({ id: "pro", name: "Pro" });
    expect(usage["billing"]).toMatchObject({ status: "ended" });
    expect([usage["upgrade_plan"], usage["upgrade_url"]]).toEqual(["pro", "https://easier.test/settings#plan"]);
    expect(usage["billing"]["pro"]).toEqual({ name: "Pro", limits: PLANS.pro.limits });
    // A refusal in the grace period offers the checkout too, like Settings (the owner's own and the capacity one).
    await store.quotas.setOverrides(user.id, { active_apps: 0 }, "ops@easier.test", "test");
    const refusal = (await call("POST", "/v1/apps", { name: `grace-refused-${n}` })).body;
    expect(refusal).toMatchObject({ plan: "pro", upgrade_plan: "pro", upgrade_url: "https://easier.test/settings#plan" });
    expect(refusal["message"]).toEndWith("Pro has higher limits: upgrade in Settings, https://easier.test/settings#plan");
    expect(awakeContainersExceeded(10, 10, "pro", { self: true }, "ended").details).toMatchObject({ upgrade_plan: "pro" });
    expect(awakeContainersExceeded(10, 10, "pro", { self: true }, "active").details?.["upgrade_plan"]).toBeUndefined();
    expect((await call("POST", "/v1/billing/checkout", { interval: "month" })).res.status).toBe(200);
  });

  test("an incomplete subscription: usage says the person is a customer (the portal is offered), and the portal opens", async () => {
    configure();
    const { user, call } = await signIn();
    expect((await call("GET", "/v1/me/usage")).body["billing"]).toMatchObject({ status: "", customer: false });
    await post(polar.subscribe(user.id, user.email, TEST_POLAR.products.month, { status: "incomplete" }).active);
    const usage = (await call("GET", "/v1/me/usage")).body;
    expect(usage["plan"]).toEqual({ id: "free", name: "Free" });
    expect(usage["billing"]).toMatchObject({ status: "", customer: true });
    const checkout = await call("POST", "/v1/billing/checkout", { interval: "month" });
    expect([checkout.res.status, checkout.body["error"]]).toEqual([409, "already_subscribed"]);
    const portal = await call("POST", "/v1/billing/portal");
    expect([portal.res.status, portal.body["url"]]).toEqual([200, `https://sandbox.polar.test/portal/${user.id}`]);
  });

  test("a refusal on someone else's app doesn't offer them the upgrade: they're told to ask the owner", async () => {
    configure();
    const { user } = await signIn();
    await store.quotas.setOverrides(user.id, { deploys_per_day: 0 }, "ops@easier.test", "test");
    const refused = (self: boolean) =>
      store.quotas
        .assertCanDeploy(store.db, user.id, { bytes: 0, needsBuild: false }, { self })
        .then(() => null, (e: unknown) => e as { message: string; details: Record<string, unknown> });
    const editor = (await refused(false))!;
    expect(editor.details["upgrade_plan"]).toBeUndefined();
    expect(editor.details["upgrade_url"]).toBeUndefined();
    expect(editor.message).toEndWith("Pro has higher limits: ask the app's owner to upgrade.");
    const owner = (await refused(true))!;
    expect(owner.details).toMatchObject({ upgrade_plan: "pro", upgrade_url: "https://easier.test/settings#plan" });
  });

  test("billing off: no billing block until an account had a subscription", async () => {
    const { call } = await signIn();
    const usage = (await call("GET", "/v1/me/usage")).body;
    expect(usage["billing"]).toBeUndefined();
    expect(usage["upgrade_plan"]).toBeUndefined();
  });

  test("processed deliveries are forgotten after 30 days (Polar retries for far less)", async () => {
    const before = Date.now() - 31 * DAY;
    await store.db.run("INSERT INTO billing_events (id, type, received_at) VALUES ('msg_old', 'subscription.active', ?)", before);
    expect(await store.billing.pruneEvents(Date.now() - 30 * DAY)).toBeGreaterThanOrEqual(1);
    expect(await store.billing.eventOutcome("msg_old")).toBeNull();
  });
});
