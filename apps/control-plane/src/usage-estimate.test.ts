import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PostgresAdapter } from "./db/adapter.ts";
import { openReadOnly } from "./db/read-only.ts";
import { formatUsageEstimate, parseUsageEstimateArgs } from "./ops/usage-estimate.ts";
import { ControlPlaneStore, makeId, type UserRecord } from "./store/index.ts";
import {
  estimateMonthlyUsage,
  monthWindow,
  orderEvents,
  PRICES,
  replayContainer,
  type LifecycleEvent,
} from "./usage-estimate.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

const t = (iso: string) => Date.parse(iso);
const H = 3_600_000;
const NOV = { start: t("2026-11-01T00:00:00Z"), end: t("2026-11-21T00:00:00Z") };
const at = (day: number, hour = 0) => t(`2026-11-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`);
const ev = (when: number, type: string, extra: Partial<LifecycleEvent> = {}): LifecycleEvent => ({
  at: when,
  type,
  metadata: {},
  ...extra,
});
const deploy = (when: number, tier: string, type = "app.deployed") => ev(when, type, { tier, tierInferred: false });
const state = (when: number, s: string) => ev(when, "app.state.changed", { metadata: { state: s } });

describe("replaying a container app's lifecycle", () => {
  test("deploy, sleep, failed wake, wake, hold, lifted hold, quarantine, resume, delete", () => {
    const replay = replayContainer(
      [
        deploy(at(1), "container"),
        ev(at(2), "app.slept"),
        ev(at(2, 6), "app.wake_failed"), // the wake never started it
        ev(at(2, 12), "app.woke"),
        ev(at(3), "app.maintenance_hold.on"),
        ev(at(3, 6), "app.maintenance_hold.off"), // a start no event confirms: inferred
        state(at(4, 6), "quarantined"),
        state(at(4, 12), "active"), // resume after a quarantine restarts it
        ev(at(5), "app.deleted"),
      ],
      NOV,
      "container",
    );
    expect(replay).toEqual({ ms: 72 * H, inferredMs: 24 * H, upAtEnd: false, unexplained: 0, inferred: 1 });
  });

  test("a deleted preview restored by its PR's reopening runs again from its next deploy (pr-previews claim)", () => {
    // The reopen's restore writes app.state.changed `active` (apps.setState) for the deleted app: it reactivates the
    // app without starting a task; the deploy that follows starts one.
    const replay = replayContainer(
      [
        deploy(at(1), "container"),
        ev(at(2), "app.deleted"),
        state(at(3), "active"),
        deploy(at(3, 1), "container"),
        ev(at(4, 1), "app.slept"),
      ],
      NOV,
      "container",
    );
    expect(replay).toEqual({ ms: 48 * H, inferredMs: 0, upAtEnd: false, unexplained: 0, inferred: 0 });
    // Reactivated but never deployed again: nothing runs.
    expect(
      replayContainer([deploy(at(1), "container"), ev(at(2), "app.deleted"), state(at(3), "active")], NOV, "container"),
    ).toMatchObject({ ms: 24 * H, upAtEnd: false, unexplained: 0 });
    // Without a reactivation, events after the deletion stay unexplained and start nothing.
    expect(
      replayContainer([deploy(at(1), "container"), ev(at(2), "app.deleted"), deploy(at(3), "container")], NOV, "container"),
    ).toMatchObject({ ms: 24 * H, unexplained: 1 });
  });

  test("resuming an app that wasn't quarantined (e.g. a sleeping one) doesn't wake it", () => {
    const replay = replayContainer(
      [deploy(at(1), "container"), ev(at(1, 12), "app.slept"), state(at(2), "active")],
      NOV,
      "container",
    );
    expect(replay).toMatchObject({ ms: 12 * H, upAtEnd: false, unexplained: 0 });
  });

  test("tier changes: a static or Lambda release stops the task, a container release starts it, both ways", () => {
    // Container → static after 24 h: not running to the month's end.
    expect(replayContainer([deploy(at(1), "container"), deploy(at(2), "static")], NOV, "static")).toMatchObject({
      ms: 24 * H,
      upAtEnd: false,
    });
    // Static → container on the 10th: running from then on.
    expect(replayContainer([deploy(at(1), "static"), deploy(at(10), "container")], NOV, "container")).toMatchObject({
      ms: 11 * 24 * H,
      upAtEnd: true,
    });
    // Rollbacks the same way: to a Lambda release stops it, back to a container release starts it.
    const rollbacks = replayContainer(
      [
        deploy(at(1), "container"),
        deploy(at(2), "serverless", "app.rolled_back"),
        deploy(at(3), "container", "app.rolled_back"),
        ev(at(3, 6), "app.slept"),
      ],
      NOV,
      "container",
    );
    expect(rollbacks).toMatchObject({ ms: 30 * H, upAtEnd: false, unexplained: 0 });
  });

  test("a deploy whose tier wasn't recorded counts as inferred, and so does the time it started", () => {
    const replay = replayContainer(
      [ev(at(1), "app.deployed", { tier: "container", tierInferred: true }), ev(at(2), "app.slept")],
      NOV,
      "container",
    );
    expect(replay).toEqual({ ms: 24 * H, inferredMs: 24 * H, upAtEnd: false, unexplained: 0, inferred: 1 });
    // No tier at all: the app's current tier, inferred too.
    expect(replayContainer([ev(at(1), "app.deployed", { tier: null })], NOV, "static")).toMatchObject({
      ms: 0,
      inferred: 1,
    });
  });

  test("events that contradict the replayed state are counted as unexplained", () => {
    const replay = replayContainer(
      [
        deploy(at(1), "container"),
        ev(at(1, 6), "app.woke"), // already running
        ev(at(2), "app.slept"),
        ev(at(2, 6), "app.slept"), // already asleep
        ev(at(3), "app.deleted"),
        ev(at(4), "app.woke"), // after the deletion: ignored
      ],
      NOV,
      "container",
    );
    expect(replay).toMatchObject({ ms: 24 * H, upAtEnd: false, unexplained: 3 });
    // Before the window: they shape the starting state but aren't counted.
    expect(
      replayContainer([deploy(t("2026-10-30T00:00:00Z"), "container"), ev(t("2026-10-31T00:00:00Z"), "app.woke")], NOV, "container"),
    ).toMatchObject({ ms: 20 * 24 * H, unexplained: 0 });
  });

  test("opposite transitions in the same millisecond apply in a fixed order and are flagged", () => {
    const same = at(2);
    const a = [deploy(at(1), "container"), ev(same, "app.slept", { id: "aud_a" }), ev(same, "app.woke", { id: "aud_b" })];
    const b = [a[0]!, a[2]!, a[1]!];
    // Starts before stops, whatever the input order or the audit ids.
    expect(orderEvents(a).map((e) => e.type)).toEqual(["app.deployed", "app.woke", "app.slept"]);
    expect(replayContainer(a, NOV, "container")).toEqual(replayContainer(b, NOV, "container"));
    expect(replayContainer(a, NOV, "container")).toMatchObject({ ms: 24 * H, upAtEnd: false, unexplained: 2 });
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
  const releases: Record<string, string> = {};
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
    await store.db.run(
      "UPDATE releases SET manifest_json = ?, runtime_tier = ? WHERE id = ?",
      manifest,
      tier,
      release.id,
    );
    releases[slug] = release.id;
    await store.db.run(
      "UPDATE apps SET runtime_tier = ?, active_release_id = ?, state = ?, env_id = ?, created_at = ? WHERE id = ?",
      tier,
      release.id,
      options.state ?? "active",
      options.envId ?? "hosted-dev",
      "2026-10-01T00:00:00.000Z",
      app.id,
    );
    if (tier === "container" || options.desired !== undefined) {
      await store.db.run(
        "INSERT INTO container_services (app_id, desired_count) VALUES (?, ?)",
        app.id,
        options.desired ?? 0,
      );
    }
    return app.id;
  };
  const event = (appId: string, type: string, when: string, metadata: Record<string, unknown> = {}) =>
    store.db.run(
      `INSERT INTO audit_events (id, app_id, actor_email, actor_type, event_type, message, metadata_json, created_at)
       VALUES (?, ?, 'system', 'system', ?, '', ?, ?)`,
      makeId("aud"),
      appId,
      type,
      JSON.stringify(metadata),
      when,
    );
  const container = { runtime_tier: "container" };

  const a = await app(users["alice"]!, "alice-db", "container", { memory: "1gb" });
  await event(a, "app.deployed", "2026-10-20T00:00:00.000Z", container);
  await event(a, "app.config.updated", "2026-11-02T00:00:00.000Z");
  await event(a, "app.slept", "2026-11-05T00:00:00.000Z");
  await event(a, "app.woke", "2026-11-05T06:00:00.000Z");
  await event(a, "app.slept", "2026-11-05T08:00:00.000Z");
  await app(users["alice"]!, "alice-api", "serverless");
  await app(users["alice"]!, "alice-site", "static");

  const b = await app(users["bob"]!, "bob-db", "container", { desired: 1 });
  // Recorded before activations carried their tier: looked up from the release (inferred).
  await event(b, "app.deployed", "2026-11-10T00:00:00.000Z", { release_id: releases["bob-db"] });
  await event(b, "app.deployed", "2026-11-12T00:00:00.000Z", container);
  const c = await app(users["bob"]!, "bob-old", "container", { state: "deleted" });
  await event(c, "app.deployed", "2026-11-01T12:00:00.000Z", container);
  await event(c, "app.state.changed", "2026-11-01T18:00:00.000Z", { state: "quarantined" });
  await event(c, "app.state.changed", "2026-11-02T00:00:00.000Z", { state: "active" });
  await event(c, "app.deleted", "2026-11-02T12:00:00.000Z");
  // Moved from a container to a static release after a day: the service is at 0 and nothing runs after that.
  const moved = await app(users["bob"]!, "bob-moved", "static", { desired: 0 });
  await event(moved, "app.deployed", "2026-11-01T00:00:00.000Z", container);
  await event(moved, "app.deployed", "2026-11-02T00:00:00.000Z", { runtime_tier: "static" });

  // Running now, but the log has no start: reported as a mismatch rather than guessed.
  await app(users["carol"]!, "carol-db", "container", { desired: 1 });
  // Another environment's app isn't part of hosted-dev's estimate.
  const other = await app(users["carol"]!, "carol-elsewhere", "container", { desired: 1, envId: "other" });
  await event(other, "app.deployed", "2026-11-01T00:00:00.000Z", container);
  return { users, a, b, c, moved };
}

async function checkEstimate(db: Parameters<typeof estimateMonthlyUsage>[0], seeded: Awaited<ReturnType<typeof seed>>) {
  const { users, a, b, c, moved } = seeded;
  const now = t("2026-11-21T00:00:00Z");
  const estimate = await estimateMonthlyUsage(db, { month: "2026-11", envId: "hosted-dev", now });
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
  expect(aliceDb).toMatchObject({ awakeSeconds: 98 * 3600, vcpu: 0.5, memoryGb: 1, consistent: true, unexplained: 0 });
  expect(aliceDb.usd).toBeCloseTo(98 * large, 3);
  expect(aliceDb.projectedUsd).toBeCloseTo(98 * large, 3);
  expect(alice.apps.find((x) => x.runtimeTier === "serverless")!.container).toBeNull();

  const bob = byOwner.get(users["bob"]!.id)!;
  const bobDb = bob.apps.find((x) => x.appId === b)!.container!;
  // The first deploy's tier came from its release: inferred, and so are the two days it started.
  expect(bobDb).toMatchObject({
    awakeSeconds: 264 * 3600,
    inferredSeconds: 264 * 3600,
    inferred: 1,
    vcpu: 0.25,
    consistent: true,
  });
  expect(bobDb.projectedUsd).toBeCloseTo((264 + 240) * small, 3);
  expect(bob.apps.find((x) => x.appId === c)!.container).toMatchObject({ awakeSeconds: 18 * 3600, consistent: true });
  expect(bob.apps.find((x) => x.appId === moved)!.container).toMatchObject({ awakeSeconds: 24 * 3600, consistent: true });
  expect(bob.containerAwakeSeconds).toBe((264 + 18 + 24) * 3600);

  const carol = byOwner.get(users["carol"]!.id)!;
  expect(carol.apps.map((x) => x.slug)).toEqual(["carol-db"]);
  expect(carol.apps[0]!.container).toMatchObject({ awakeSeconds: 0, consistent: false });

  expect(estimate.totals).toMatchObject({
    containerAwakeSeconds: (98 + 264 + 18 + 24) * 3600,
    inferredSeconds: 264 * 3600,
    inferredEvents: 1,
    unexplainedEvents: 0,
    mismatches: 1,
  });
  expect(estimate.accounts[0]!.ownerUserId).toBe(users["bob"]!.id);

  // A finished month: no projection beyond what ran.
  const october = await estimateMonthlyUsage(db, { month: "2026-10", envId: "hosted-dev", now });
  const aliceOct = october.accounts.find((x) => x.ownerUserId === users["alice"]!.id)!;
  expect(aliceOct.apps.find((x) => x.appId === a)!.container).toMatchObject({ awakeSeconds: 12 * 24 * 3600 });
  expect(aliceOct.containerProjectedUsd).toBe(aliceOct.containerUsd);

  // The default output (no --apps) still names every doubtful app.
  const text = formatUsageEstimate(estimate, false);
  expect(text).toContain("ESTIMATED");
  expect(text).toContain(users["bob"]!.id);
  expect(text).toContain("Needs a look");
  expect(text).toContain("carol-db");
  expect(text).toContain("MISMATCH");
  expect(text).toContain("bob-db");
  expect(text).toContain("1 inferred event(s), 264.0 h from inferred starts");
  expect(text).not.toContain("alice-db");
  expect(text).toContain("Lambda");
}

const REPO = resolve(import.meta.dir, "../../..");

describe("monthly usage estimate", () => {
  test("SQLite, through the script: correct figures, and the database file is untouched (no migrations, no writes)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-usage-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await ControlPlaneStore.open({
      dbPath: join(dir, "control-plane.db"),
      storageDir: join(dir, "storage"),
      defaultEnvId: "hosted-dev",
    });
    const seeded = await seed(store);
    // A row a migration would adopt into the environment (the store's open does that when its env isn't local).
    const { app: legacy } = await store.apps.createOrGet(seeded.users["carol"]!, "carol-legacy");
    await store.db.run("UPDATE apps SET env_id = 'local' WHERE id = ?", legacy.id);
    (store.db as unknown as { raw: { close(): void } }).raw.close();

    const files = () => readdirSync(dir).filter((f) => f.startsWith("control-plane.db")).sort();
    const before = { files: files(), bytes: readFileSync(join(dir, "control-plane.db")) };

    const ro = openReadOnly({ dbPath: join(dir, "control-plane.db") });
    await ro.read((q) => checkEstimate(q, seeded));
    await expect(ro.read((q) => q.run("UPDATE apps SET env_id = 'hosted-dev'"))).rejects.toThrow(/readonly|read-only/i);
    await ro.close();

    const proc = Bun.spawn(["bun", "scripts/ops/usage-estimate.ts", "--env", "hosted-dev", "--month", "2026-11"], {
      cwd: REPO,
      env: { ...process.env, EASIER_DEV_DIR: dir, EASIER_DEFAULT_ENV_ID: "hosted-dev", DATABASE_URL: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = [await new Response(proc.stdout).text(), await new Response(proc.stderr).text(), await proc.exited];
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain("Usage estimate for hosted-dev, 2026-11");

    expect(files()).toEqual(before.files);
    expect(Buffer.compare(readFileSync(join(dir, "control-plane.db")), before.bytes)).toBe(0);
  });

  test("a PR's close and reopen write the deletion and the reactivation the replay reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-usage-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: dir, defaultEnvId: "hosted-dev" });
    const alice = await store.users.upsert("alice@acme.com");
    const { app: parent } = await store.apps.createOrGet(alice, "tool");
    const key = { parentAppId: parent.id, repo: "github:1", prNumber: 7 };
    let at = 1_000;
    const open = await store.prPreviews.record(key, alice, { action: "opened", at: (at += 1000) });
    const created = await store.prPreviews.claim(key, alice, "pr-7-tool", open.generation);
    if (created.kind !== "ready") throw new Error(created.kind);
    await store.prPreviews.record(key, alice, { action: "closed", at: (at += 1000) });
    await Bun.sleep(5); // separate webhook deliveries: never the same millisecond
    const reopened = await store.prPreviews.record(key, alice, { action: "reopened", at: (at += 1000) });
    expect((await store.prPreviews.claim(key, alice, "pr-7-tool", reopened.generation)).kind).toBe("ready");

    const rows = await store.db.all<{ event_type: string; metadata_json: string; created_at: string; id: string }>(
      "SELECT event_type, metadata_json, created_at, id FROM audit_events WHERE app_id = ? ORDER BY created_at",
      created.app.id,
    );
    const lifecycle = rows.filter((r) => r.event_type === "app.deleted" || r.event_type === "app.state.changed");
    expect(lifecycle.map((r) => [r.event_type, JSON.parse(r.metadata_json)["state"]])).toEqual([
      ["app.deleted", undefined],
      ["app.state.changed", "active"],
    ]);
    // Replayed with a container deploy before the close and after the reopen: both intervals count.
    const t0 = Date.parse(rows[0]!.created_at);
    const events: LifecycleEvent[] = [
      deploy(t0 - H, "container"),
      ...lifecycle.map((r) => ev(Date.parse(r.created_at), r.event_type, { metadata: JSON.parse(r.metadata_json), id: r.id })),
      deploy(Date.parse(lifecycle[1]!.created_at) + H, "container"),
    ];
    const window = { start: t0 - 2 * H, end: Date.parse(lifecycle[1]!.created_at) + 3 * H };
    const replay = replayContainer(events, window, "container");
    expect(replay).toMatchObject({ upAtEnd: true, unexplained: 0 });
    expect(replay.ms).toBeGreaterThanOrEqual(3 * H);
  });

  test("a missing SQLite database is an error, not a new empty one", () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-usage-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    expect(() => openReadOnly({ dbPath: join(dir, "control-plane.db") })).toThrow("no database");
    expect(readdirSync(dir)).toEqual([]);
  });

  // Opt-in like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://… bun test
  const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];
  test.skipIf(!databaseUrl)("Postgres: the same figures, in a transaction that refuses writes", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = mkdtempSync(join(tmpdir(), "easier-usage-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await ControlPlaneStore.open({
      dbPath: ":memory:",
      databaseUrl,
      storageDir: dir,
      defaultEnvId: "hosted-dev",
    });
    cleanups.push(() => (store.db as PostgresAdapter).close());
    const seeded = await seed(store);
    const { app: legacy } = await store.apps.createOrGet(seeded.users["carol"]!, "carol-legacy");
    await store.db.run("UPDATE apps SET env_id = 'local' WHERE id = ?", legacy.id);
    const count = async () => (await store.db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM audit_events"))!.n;
    const audits = await count();

    const ro = openReadOnly({ databaseUrl, dbPath: "" });
    cleanups.push(() => ro.close());
    await ro.read((q) => checkEstimate(q, seeded));
    await expect(
      ro.read((q) => q.run("UPDATE apps SET env_id = 'hosted-dev' WHERE env_id = 'local'")),
    ).rejects.toThrow(/read-only/i);

    const proc = Bun.spawn(["bun", "scripts/ops/usage-estimate.ts", "--env", "hosted-dev", "--json"], {
      cwd: REPO,
      env: { ...process.env, DATABASE_URL: databaseUrl, EASIER_DEFAULT_ENV_ID: "hosted-dev" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(await new Response(proc.stdout).text()).envId).toBe("hosted-dev");
    // No migration ran: the legacy row wasn't adopted, nothing was added.
    expect((await store.apps.getById(legacy.id))!.env_id).toBe("local");
    expect(await count()).toBe(audits);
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
