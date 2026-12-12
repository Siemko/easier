import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "./db/adapter.ts";
import { formatUsageEstimate, parseUsageEstimateArgs } from "./ops/usage-estimate.ts";
import { ControlPlaneStore, makeId, type UserRecord } from "./store/index.ts";
import { awakeMs, awakeTransition, estimateMonthlyUsage, monthWindow, PRICES } from "./usage-estimate.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const t = (iso: string) => Date.parse(iso);
const H = 3_600_000;

describe("awake time from transitions", () => {
  const window = { start: t("2026-11-01T00:00:00Z"), end: t("2026-11-21T00:00:00Z") };

  test("up before the window counts from its start; down, up, down within it", () => {
    const transitions = [
      { at: t("2026-10-20T00:00:00Z"), up: true },
      { at: t("2026-11-05T00:00:00Z"), up: false },
      { at: t("2026-11-05T06:00:00Z"), up: true },
      { at: t("2026-11-05T08:00:00Z"), up: false },
    ];
    expect(awakeMs(transitions, window)).toEqual({ ms: 98 * H, upAtEnd: false });
  });

  test("repeated ups (deploys while running) change nothing; still up at the end runs to it; later events ignored", () => {
    const transitions = [
      { at: t("2026-11-10T00:00:00Z"), up: true },
      { at: t("2026-11-12T00:00:00Z"), up: true },
      { at: t("2026-11-25T00:00:00Z"), up: false },
    ];
    expect(awakeMs(transitions, window)).toEqual({ ms: 264 * H, upAtEnd: true });
    expect(awakeMs([], window)).toEqual({ ms: 0, upAtEnd: false });
    expect(awakeMs([{ at: t("2026-10-01T00:00:00Z"), up: false }], window).ms).toBe(0);
  });

  test("which events start and stop a container app", () => {
    for (const type of ["app.deployed", "app.rolled_back", "app.woke", "app.restored", "app.maintenance_hold.off"]) {
      expect(awakeTransition(type, {})).toBe(true);
    }
    for (const type of ["app.slept", "app.wake_failed", "app.maintenance_hold.on", "app.deleted"]) {
      expect(awakeTransition(type, {})).toBe(false);
    }
    expect(awakeTransition("app.state.changed", { state: "active" })).toBe(true);
    expect(awakeTransition("app.state.changed", { state: "quarantined" })).toBe(false);
    expect(awakeTransition("app.config.updated", {})).toBeNull();
  });

  test("month windows are UTC calendar months, cut at now", () => {
    const now = t("2026-11-21T00:00:00Z");
    expect(monthWindow("2026-11", now)).toEqual({
      month: "2026-11",
      start: t("2026-11-01T00:00:00Z"),
      end: now,
      monthEnd: t("2026-12-01T00:00:00Z"),
    });
    expect(monthWindow("2026-10", now).end).toBe(t("2026-11-01T00:00:00Z"));
    expect(() => monthWindow("2026-12", now)).toThrow("hasn't started");
    expect(() => monthWindow("2026-13", now)).toThrow("YYYY-MM");
  });
});

/** Owners with container, server and static apps and their audit history (see the expectations below). */
async function seed(store: ControlPlaneStore) {
  const users: Record<string, UserRecord> = {};
  for (const name of ["alice", "bob", "carol"]) users[name] = await store.users.upsert(`${name}@acme.com`);
  const app = async (
    owner: UserRecord,
    slug: string,
    tier: "static" | "serverless" | "container",
    options: { memory?: string; desired?: number; state?: string; envId?: string } = {},
  ) => {
    const { app } = await store.apps.createOrGet(owner, slug);
    const release = await store.releases.create(app, owner, { "index.html": new TextEncoder().encode("x") }, {
      actorType: "human",
    });
    const manifest = JSON.stringify(options.memory ? { resources: { memory: options.memory } } : {});
    await store.db.run("UPDATE releases SET manifest_json = ? WHERE id = ?", manifest, release.id);
    await store.db.run(
      "UPDATE apps SET runtime_tier = ?, active_release_id = ?, state = ?, env_id = ?, created_at = ? WHERE id = ?",
      tier,
      release.id,
      options.state ?? "active",
      options.envId ?? "hosted-dev",
      "2026-10-01T00:00:00.000Z",
      app.id,
    );
    if (tier === "container") {
      await store.db.run(
        "INSERT INTO container_services (app_id, desired_count) VALUES (?, ?)",
        app.id,
        options.desired ?? 0,
      );
    }
    return app.id;
  };
  const event = (appId: string, type: string, at: string, metadata: Record<string, unknown> = {}) =>
    store.db.run(
      `INSERT INTO audit_events (id, app_id, actor_email, actor_type, event_type, message, metadata_json, created_at)
       VALUES (?, ?, 'system', 'system', ?, '', ?, ?)`,
      makeId("aud"),
      appId,
      type,
      JSON.stringify(metadata),
      at,
    );

  const a = await app(users["alice"]!, "alice-db", "container", { memory: "1gb" });
  await event(a, "app.deployed", "2026-10-20T00:00:00.000Z");
  await event(a, "app.config.updated", "2026-11-02T00:00:00.000Z");
  await event(a, "app.slept", "2026-11-05T00:00:00.000Z");
  await event(a, "app.woke", "2026-11-05T06:00:00.000Z");
  await event(a, "app.slept", "2026-11-05T08:00:00.000Z");
  await app(users["alice"]!, "alice-api", "serverless");
  await app(users["alice"]!, "alice-site", "static");

  const b = await app(users["bob"]!, "bob-db", "container", { desired: 1 });
  await event(b, "app.deployed", "2026-11-10T00:00:00.000Z");
  await event(b, "app.deployed", "2026-11-12T00:00:00.000Z");
  const c = await app(users["bob"]!, "bob-old", "container", { state: "deleted" });
  await event(c, "app.deployed", "2026-11-01T12:00:00.000Z");
  await event(c, "app.state.changed", "2026-11-01T18:00:00.000Z", { state: "quarantined" });
  await event(c, "app.state.changed", "2026-11-02T00:00:00.000Z", { state: "active" });
  await event(c, "app.deleted", "2026-11-02T12:00:00.000Z");

  // Running now, but the log has no start: reported as inconsistent rather than guessed.
  await app(users["carol"]!, "carol-db", "container", { desired: 1 });
  // Another environment's app isn't part of hosted-dev's estimate.
  const other = await app(users["carol"]!, "carol-elsewhere", "container", { desired: 1, envId: "other" });
  await event(other, "app.deployed", "2026-11-01T00:00:00.000Z");
  return { users, a, b, c };
}

async function checkEstimate(store: ControlPlaneStore) {
  const { users, a, b, c } = await seed(store);
  const now = t("2026-11-21T00:00:00Z");
  const estimate = await estimateMonthlyUsage(store.db, { month: "2026-11", envId: "hosted-dev", now });
  expect([estimate.from, estimate.to]).toEqual(["2026-11-01T00:00:00.000Z", "2026-11-21T00:00:00.000Z"]);

  const small = 0.25 * PRICES.fargateArmVcpuHour + 0.5 * PRICES.fargateArmGbHour + PRICES.publicIpv4Hour;
  const large = 0.5 * PRICES.fargateArmVcpuHour + 1 * PRICES.fargateArmGbHour + PRICES.publicIpv4Hour;
  const byOwner = new Map(estimate.accounts.map((x) => [x.ownerUserId, x]));
  // Keyed by user id (the easier:account tag's value), the email only for the operator.
  expect([...byOwner.keys()].sort()).toEqual([users["alice"]!.id, users["bob"]!.id, users["carol"]!.id].sort());

  const alice = byOwner.get(users["alice"]!.id)!;
  expect(alice.ownerEmail).toBe("alice@acme.com");
  expect([alice.serverlessApps, alice.staticApps]).toEqual([1, 1]);
  const aliceDb = alice.apps.find((x) => x.appId === a)!.container!;
  expect(aliceDb).toMatchObject({ awakeSeconds: 98 * 3600, vcpu: 0.5, memoryGb: 1, consistent: true });
  expect(aliceDb.usd).toBeCloseTo(98 * large, 3);
  expect(aliceDb.projectedUsd).toBeCloseTo(98 * large, 3);
  expect(alice.apps.find((x) => x.runtimeTier === "serverless")!.container).toBeNull();

  const bob = byOwner.get(users["bob"]!.id)!;
  const bobDb = bob.apps.find((x) => x.appId === b)!.container!;
  expect(bobDb).toMatchObject({ awakeSeconds: 264 * 3600, vcpu: 0.25, memoryGb: 0.5, consistent: true });
  // Running now: the rest of the month (10 days) at the same rate.
  expect(bobDb.projectedUsd).toBeCloseTo((264 + 240) * small, 3);
  const bobOld = bob.apps.find((x) => x.appId === c)!.container!;
  expect(bobOld).toMatchObject({ awakeSeconds: 18 * 3600, consistent: true });
  expect(bob.containerAwakeSeconds).toBe((264 + 18) * 3600);
  expect(bob.containerUsd).toBeCloseTo((264 + 18) * small, 2);

  const carol = byOwner.get(users["carol"]!.id)!;
  expect(carol.apps.map((x) => x.slug)).toEqual(["carol-db"]);
  expect(carol.apps[0]!.container).toMatchObject({ awakeSeconds: 0, consistent: false });

  expect(estimate.totals.containerAwakeSeconds).toBe((98 + 264 + 18) * 3600);
  // Bob's projected total is the largest: listed first.
  expect(estimate.accounts[0]!.ownerUserId).toBe(users["bob"]!.id);

  // A finished month: no projection beyond what ran.
  const october = await estimateMonthlyUsage(store.db, { month: "2026-10", envId: "hosted-dev", now });
  const aliceOct = october.accounts.find((x) => x.ownerUserId === users["alice"]!.id)!;
  expect(aliceOct.apps.find((x) => x.appId === a)!.container).toMatchObject({ awakeSeconds: 12 * 24 * 3600 });
  expect(aliceOct.containerProjectedUsd).toBe(aliceOct.containerUsd);

  const text = formatUsageEstimate(estimate, true);
  expect(text).toContain("ESTIMATED");
  expect(text).toContain(users["bob"]!.id);
  expect(text).toContain("MISMATCH");
  expect(text).toContain("Lambda");
}

describe("monthly usage estimate", () => {
  const open = (databaseUrl?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "easier-usage-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "hosted-dev" });
  };

  test("container apps' running time per account, from the audit log (SQLite)", async () => {
    await checkEstimate(await open());
  });

  // Opt-in like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://… bun test
  const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];
  test.skipIf(!databaseUrl)("the same on Postgres", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const store = await open(databaseUrl);
    try {
      await checkEstimate(store);
    } finally {
      await (store.db as PostgresAdapter).close();
    }
  });

  test("arguments: an environment is required; the month defaults to the current one", () => {
    const now = t("2026-12-10T12:00:00Z");
    expect(parseUsageEstimateArgs(["--env", "hosted-dev"], now)).toEqual({
      month: "2026-12",
      envId: "hosted-dev",
      json: false,
      apps: false,
    });
    expect(parseUsageEstimateArgs(["--env", "e", "--month", "2026-11", "--apps", "--json"], now)).toMatchObject({
      month: "2026-11",
      apps: true,
      json: true,
    });
    expect(parseUsageEstimateArgs([], now)).toContain("Usage:");
    expect(parseUsageEstimateArgs(["--env", "e", "--month", "nov"], now)).toContain("YYYY-MM");
  });
});
