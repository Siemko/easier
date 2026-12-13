/**
 * Quota cases shared by the SQLite (quotas.test.ts) and Postgres (quotas.pg.test.ts) suites: each limit at its
 * boundary, concurrent requests at the boundary (on Postgres through two stores, i.e. two connection pools), the
 * structured refusal, the usage report and the audited operator changes.
 */
import { expect, test } from "bun:test";
import type { DomainError } from "../errors.ts";
import { PLANS, type QuotaLimit, type QuotaOverrides } from "../plans.ts";
import type { ControlPlaneStore, UserRecord } from "./index.ts";
import { isQuotaExceeded } from "./quotas.ts";

export interface QuotaBackend {
  /** Two stores on one database (the same one twice on SQLite, whose connection serializes transactions). */
  readonly stores: readonly [ControlPlaneStore, ControlPlaneStore];
}

const bytes = (n: number) => new Uint8Array(n).fill(65);
const staticFiles = (n = 10) => ({ "index.html": bytes(n) });
const serverFiles = () => ({ "server.ts": new TextEncoder().encode("Bun.serve({ fetch: () => new Response('hi') })") });

async function refusal(promise: Promise<unknown>): Promise<DomainError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!isQuotaExceeded(err)) throw new Error(`expected quota_exceeded, got ${err instanceof Error ? err.message : String(err)}`);
  return err;
}

function expectRefusal(err: DomainError, limit: QuotaLimit, status: number, used: number, max: number): void {
  expect(err.code).toBe("quota_exceeded");
  expect(err.status).toBe(status);
  expect(err.details).toMatchObject({ limit, used, max, plan: "free" });
  expect(err.message.length).toBeGreaterThan(20);
}

export function quotaCases(label: string, backend: () => QuotaBackend): void {
  let n = 0;
  const account = async (overrides: QuotaOverrides = {}): Promise<UserRecord> => {
    const [store] = backend().stores;
    const user = await store.users.upsert(`${label}-${++n}-${Math.random().toString(36).slice(2, 6)}@acme.com`);
    if (Object.keys(overrides).length > 0) await store.quotas.setOverrides(user.id, overrides, "ops@easier.test", "test");
    return user;
  };
  const slug = (name: string) => `${name}-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}`;

  test("new accounts are on the free plan; overrides replace single limits", async () => {
    const [store] = backend().stores;
    const user = await account();
    const free = await store.quotas.account(user.id);
    expect(free.plan).toBe("free");
    expect(free.limits).toEqual(PLANS.free.limits);
    await store.quotas.setOverrides(user.id, { active_apps: 25 }, "ops@easier.test", "workshop");
    const raised = await store.quotas.account(user.id);
    expect(raised.limits.active_apps).toBe(25);
    expect(raised.limits.deploys_per_day).toBe(PLANS.free.limits.deploys_per_day);
    await store.quotas.setPlan(user.id, "internal", "ops@easier.test", "service account");
    expect((await store.quotas.account(user.id)).limits.deploys_per_day).toBe(PLANS.internal.limits.deploys_per_day);
    const audit = await store.audit.listAppLogs(`account:${user.id}`);
    expect(audit.map((e) => e.event_type).sort()).toEqual(["account.plan.changed", "account.quota_overrides.changed"]);
    expect(audit.every((e) => e.actor_email === "ops@easier.test" && e.actor_type === "operator")).toBe(true);
  });

  test("active apps: refused at the limit with 402; deleted apps don't count", async () => {
    const [store] = backend().stores;
    const user = await account({ active_apps: 2 });
    const a = (await store.apps.createOrGet(user, slug("a"))).app;
    await store.apps.createOrGet(user, slug("b"));
    expectRefusal(await refusal(store.apps.createOrGet(user, slug("c"))), "active_apps", 402, 2, 2);
    // An existing slug is no new app.
    expect((await store.apps.createOrGet(user, a.slug)).created).toBe(false);
    await store.apps.delete(a.id, user);
    expect((await store.apps.createOrGet(user, slug("c"))).created).toBe(true);
  });

  test("active apps: concurrent creates at the boundary never exceed the limit", async () => {
    const { stores } = backend();
    const user = await account({ active_apps: 3 });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => stores[i % 2]!.apps.createOrGet(user, slug(`race${i}`))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    for (const r of results) if (r.status === "rejected") expect(isQuotaExceeded(r.reason)).toBe(true);
    expect(await stores[0].quotas.activeApps(stores[0].db, user.id)).toBe(3);
  });

  test("deploys per day: 429 with retry_after_s at the limit; releases older than 24 hours don't count", async () => {
    const [store] = backend().stores;
    const user = await account({ deploys_per_day: 2 });
    const { app } = await store.apps.createOrGet(user, slug("deploys"));
    const first = await store.releases.create(app, user, staticFiles(), { actorType: "human" });
    await store.releases.create(app, user, staticFiles(), { actorType: "agent" });
    const err = await refusal(store.releases.create(app, user, staticFiles(), { actorType: "git" }));
    expectRefusal(err, "deploys_per_day", 429, 2, 2);
    expect(Number(err.details?.["retry_after_s"])).toBeGreaterThan(23 * 3600);
    // The refused release left nothing behind.
    expect(await store.releases.list(app.id)).toHaveLength(2);
    await store.db.run(
      "UPDATE releases SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 25 * 3600_000).toISOString(),
      first.id,
    );
    await store.releases.create(app, user, staticFiles(), { actorType: "human" });
  });

  test("deploys per day: concurrent deploys of one account (several apps) never exceed the limit", async () => {
    const { stores } = backend();
    const user = await account({ deploys_per_day: 4 });
    const apps = [
      (await stores[0].apps.createOrGet(user, slug("d1"))).app,
      (await stores[0].apps.createOrGet(user, slug("d2"))).app,
    ];
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        stores[i % 2]!.releases.create(apps[i % 2]!, user, staticFiles(), { actorType: "human" }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);
    for (const r of results) if (r.status === "rejected") expect(isQuotaExceeded(r.reason)).toBe(true);
  });

  test("storage: a release that would go over is refused; deleting an app frees its releases", async () => {
    const [store] = backend().stores;
    const user = await account({ storage_bytes: 250 });
    const { app } = await store.apps.createOrGet(user, slug("storage"));
    const release = await store.releases.create(app, user, staticFiles(100), { actorType: "human" });
    expect(Number(release.bytes)).toBe(100);
    await store.releases.create(app, user, staticFiles(100), { actorType: "human" });
    const err = await refusal(store.releases.create(app, user, staticFiles(100), { actorType: "human" }));
    expectRefusal(err, "storage_bytes", 402, 200, 250);
    expect(err.details?.["requested"]).toBe(100);
    await store.apps.delete(app.id, user);
    const other = (await store.apps.createOrGet(user, slug("storage2"))).app;
    await store.releases.create(other, user, staticFiles(200), { actorType: "human" });
  });

  test("storage: concurrent releases at the boundary never exceed the limit", async () => {
    const { stores } = backend();
    const user = await account({ storage_bytes: 250 });
    const { app } = await stores[0].apps.createOrGet(user, slug("storage-race"));
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => stores[i % 2]!.releases.create(app, user, staticFiles(100), { actorType: "human" })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(await stores[0].quotas.storageBytes(stores[0].db, user.id)).toBe(200);
  });

  test("build minutes: server releases are refused once the month's minutes are used; static deploys still work", async () => {
    const [store] = backend().stores;
    const user = await account({ build_minutes_per_month: 5 });
    const { app } = await store.apps.createOrGet(user, slug("builds"));
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    // A finished build of 3 minutes (image ready, then deployed), and one still building for 2 minutes.
    const done = await store.releases.create(app, user, serverFiles(), { actorType: "human" });
    await store.builds.create(app.id, done.id);
    await store.db.run(
      "UPDATE release_builds SET status = 'succeeded', created_at = ?, built_at = ?, finished_at = ? WHERE release_id = ?",
      iso(10 * 60_000),
      iso(7 * 60_000),
      iso(2 * 60_000),
      done.id,
    );
    expect(await store.quotas.buildMinutes(store.db, user.id, now)).toBe(3);
    const running = await store.releases.create(app, user, serverFiles(), { actorType: "human" });
    await store.builds.create(app.id, running.id);
    await store.db.run("UPDATE release_builds SET status = 'building', created_at = ? WHERE release_id = ?", iso(2 * 60_000), running.id);
    expect(await store.quotas.buildMinutes(store.db, user.id, now)).toBeGreaterThanOrEqual(5);

    const err = await refusal(store.releases.create(app, user, serverFiles(), { actorType: "human" }));
    expect(err.details).toMatchObject({ limit: "build_minutes_per_month", max: 5, plan: "free" });
    expect(err.status).toBe(402);
    expect(typeof err.details?.["resets_at"]).toBe("string");
    await store.releases.create(app, user, staticFiles(), { actorType: "human" });
    // Builds of earlier months don't count.
    await store.db.run(
      "UPDATE release_builds SET created_at = ?, built_at = NULL, finished_at = ?, status = 'failed' WHERE app_id = ?",
      "2000-01-01T00:00:00.000Z",
      "2000-01-01T00:10:00.000Z",
      app.id,
    );
    expect(await store.quotas.buildMinutes(store.db, user.id, now)).toBe(0);
  });

  test("public apps: making one more public is refused; PR previews and other visibilities don't count", async () => {
    const [store] = backend().stores;
    const user = await account({ public_apps: 1 });
    const a = (await store.apps.createOrGet(user, slug("pub-a"))).app;
    const b = (await store.apps.createOrGet(user, slug("pub-b"))).app;
    await store.apps.updateSharing(a.id, user, { visibility: "public" });
    // Already public: setting it again is no new public app.
    await store.apps.updateSharing(a.id, user, { visibility: "public" });
    await store.apps.updateSharing(b.id, user, { visibility: "org" });
    expectRefusal(await refusal(store.apps.updateSharing(b.id, user, { visibility: "public" })), "public_apps", 402, 1, 1);
    expect((await store.apps.getById(b.id))!.visibility).toBe("org");

    // A preview of the public parent mirrors it without counting.
    const key = { parentAppId: a.id, repo: "github:1", prNumber: 7 };
    const { generation } = await store.prPreviews.record(key, user, { action: "opened", at: 1_000 });
    const claim = await store.prPreviews.claim(key, user, slug("pr-7"), generation);
    if (claim.kind !== "ready") throw new Error(claim.kind);
    await store.apps.copyAclToPreview(a.id, claim.app.id);
    await store.apps.updateSharing(claim.app.id, user, { visibility: "public" });
    expect(await store.quotas.publicApps(store.db, user.id)).toBe(1);

    await store.apps.updateSharing(a.id, user, { visibility: "restricted" });
    await store.apps.updateSharing(b.id, user, { visibility: "public" });
  });

  test("public apps: concurrent changes at the boundary never exceed the limit", async () => {
    const { stores } = backend();
    const user = await account({ public_apps: 2 });
    const apps = [];
    for (let i = 0; i < 5; i++) apps.push((await stores[0].apps.createOrGet(user, slug(`pub-race${i}`))).app);
    const results = await Promise.allSettled(
      apps.map((app, i) => stores[i % 2]!.apps.updateSharing(app.id, user, { visibility: "public" })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(await stores[0].quotas.publicApps(stores[0].db, user.id)).toBe(2);
  });

  test("public apps: an agent's approved widening over the limit is refused and stays pending", async () => {
    const [store] = backend().stores;
    const user = await account({ public_apps: 0 });
    const { app } = await store.apps.createOrGet(user, slug("approval"));
    const approval = await store.approvals.createShareWiden(app, user, "public");
    await refusal(store.approvals.decide(approval.id, user, "approved"));
    const row = await store.db.get<{ status: string }>("SELECT status FROM approval_requests WHERE id = ?", approval.id);
    expect(row?.status).toBe("pending");
  });

  test("awake containers: the owner's cap comes from their plan, under the deployment's optional ceiling", async () => {
    const { stores } = backend();
    const [store] = stores;
    const user = await account({ awake_containers: 2 });
    const apps = [];
    for (let i = 0; i < 5; i++) apps.push((await store.apps.createOrGet(user, slug(`ctr${i}`))).app);
    const limits = { perEnvironment: 25 };
    const results = await Promise.all(
      apps.map((app, i) => stores[i % 2]!.containerServices.reserveCapacity(app.id, app.env_id, app.owner_email, limits, Date.now())),
    );
    expect(results.filter((r) => r.reserved)).toHaveLength(2);
    expect(results.find((r) => !r.reserved)).toEqual({ reserved: false, reason: "owner", used: 2, max: 2, plan: "free" });
    expect(await store.quotas.awakeContainers(store.db, user.email)).toBe(2);
    // The deployment-wide ceiling (EASIER_CONTAINER_CAP_PER_OWNER) applies on top of a larger plan cap.
    const ceiling = await account({ awake_containers: 10 });
    const capped = (await store.apps.createOrGet(ceiling, slug("ceil"))).app;
    const second = (await store.apps.createOrGet(ceiling, slug("ceil2"))).app;
    expect((await store.containerServices.reserveCapacity(capped.id, capped.env_id, ceiling.email, { perEnvironment: 25, perOwner: 1 }, Date.now())).reserved).toBe(true);
    expect(await store.containerServices.reserveCapacity(second.id, second.env_id, ceiling.email, { perEnvironment: 25, perOwner: 1 }, Date.now())).toMatchObject({ reserved: false, reason: "owner", max: 1 });
  });

  test("a closed PR's preview restored by a reopen counts as an app again", async () => {
    const [store] = backend().stores;
    const user = await account({ active_apps: 2 });
    const parent = (await store.apps.createOrGet(user, slug("parent"))).app;
    const key = { parentAppId: parent.id, repo: "github:2", prNumber: 1 };
    let at = 1_000;
    const opened = await store.prPreviews.record(key, user, { action: "opened", at: (at += 1000) });
    expect((await store.prPreviews.claim(key, user, slug("pr-1"), opened.generation)).kind).toBe("ready");
    await store.prPreviews.record(key, user, { action: "closed", at: (at += 1000) });
    await store.apps.createOrGet(user, slug("filler"));
    const reopened = await store.prPreviews.record(key, user, { action: "reopened", at: (at += 1000) });
    expectRefusal(await refusal(store.prPreviews.claim(key, user, "unused", reopened.generation)), "active_apps", 402, 2, 2);
  });

  test("the usage report has every limit's used and max", async () => {
    const [store] = backend().stores;
    const user = await account({ deploys_per_day: 7 });
    const { app } = await store.apps.createOrGet(user, slug("usage"));
    await store.releases.create(app, user, staticFiles(1234), { actorType: "human" });
    await store.apps.updateSharing(app.id, user, { visibility: "public" });
    const usage = await store.quotas.usage(user.id);
    expect(usage.plan).toEqual({ id: "free", name: "Free" });
    const by = Object.fromEntries(usage.limits.map((l) => [l.name, l]));
    expect(Object.keys(by)).toEqual([
      "active_apps",
      "deploys_per_day",
      "build_minutes_per_month",
      "storage_bytes",
      "public_apps",
      "awake_containers",
    ]);
    expect(by["active_apps"]).toMatchObject({ used: 1, max: 10, overridden: false });
    expect(by["deploys_per_day"]).toMatchObject({ used: 1, max: 7, overridden: true, window: "rolling_24h" });
    expect(typeof by["deploys_per_day"]!.resets_at).toBe("string");
    expect(by["storage_bytes"]).toMatchObject({ used: 1234, unit: "bytes" });
    expect(by["public_apps"]).toMatchObject({ used: 1, max: 3 });
    expect(by["build_minutes_per_month"]).toMatchObject({ used: 0, window: "calendar_month" });
    expect(by["awake_containers"]).toMatchObject({ used: 0, max: 3 });
  });
}
