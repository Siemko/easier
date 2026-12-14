import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DbAdapter, DbQueries, PostgresAdapter } from "./db/adapter.ts";
import { openReadOnly } from "./db/read-only.ts";
import { EmailRejectedError, type Email } from "./mailer.ts";
import { computeFunnel, durationStats, formatFunnel, percentile, weekStart, type FunnelReport, type Tally } from "./funnel.ts";
import { sendWeeklyFunnelEmailNow, WeeklyFunnelEmail, weeklyFunnelEmail } from "./funnel-email.ts";
import { parseFunnelArgs } from "./ops/funnel.ts";
import { createControlPlaneHandler } from "./server.ts";
import { SMOKE_EMAIL } from "./smoke-account.ts";
import { IapSseHub } from "./sse.ts";
import {
  MAX_DATE_MS,
  MAX_VISIT_AGE_MS,
  VIEWER_FIRST_VISIT,
  VISIT_FUTURE_SKEW_MS,
  VISIT_PAST_MARGIN_MS,
  VISIT_REPORT_INTERVAL_MS,
} from "./store/activation.ts";
import { ControlPlaneStore, makeId, type UserRecord } from "./store/index.ts";

const REPO = resolve(import.meta.dir, "../../..");
const t = (iso: string) => Date.parse(iso);
const S = 1000;
const MIN = 60 * S;
const H = 60 * MIN;
const D = 24 * H;
const OPERATOR = "op@easier.sh";
const OPERATORS: ReadonlySet<string> = new Set([OPERATOR]);
/** A Monday morning: the 4 complete weeks before it start 2026-11-09. */
const AS_OF = t("2026-12-07T08:00:00Z");

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A seeded history (see the expectations in checkReport):
 * - alice (cohort 11-09, dashboard): deploy, public share 30 s after it went live, a viewer, active at day 7's first ms
 * - bob (cohort 11-09, cli): shares before deploying (the URL is shared when it goes live), active only just outside
 *   the day-7 window on both ends
 * - carol (cohort 11-16, agent by actor type): sharing changes that don't widen; a deploy start inside her window
 * - dave (cohort 11-16): never deploys
 * - erin (cohort 11-30, unrecorded human channel): her day-7 window is still open
 * - frank (signed up before the range, git): his first deploy and his day-7 window's close fall in the range
 * - excluded: the smoke account, an operator, a service account (all with deploys and shares)
 */
async function seed(store: ControlPlaneStore): Promise<void> {
  const db = store.db;
  const user = async (email: string, createdAt: string, activeD7At = 0): Promise<UserRecord> => {
    const id = makeId("usr");
    await db.run(
      `INSERT INTO users (id, email, display_name, org_domain, session_ver, created_at, active_d7_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
      id,
      email,
      email.split("@")[0],
      email.split("@")[1],
      new Date(t(createdAt)).toISOString(),
      activeD7At,
    );
    return (await store.users.getById(id))!;
  };
  let seq = 0;
  const release = async (
    appId: string,
    by: UserRecord,
    createdAt: string,
    activatedAt: string | null,
    channel: string,
    actorType = "human",
  ) => {
    await db.run(
      `INSERT INTO releases (id, app_id, seq_num, created_by, actor_type, source_hash, file_count, created_at, activated_at, channel)
       VALUES (?, ?, ?, ?, ?, 'h', 1, ?, ?, ?)`,
      makeId("rel"),
      appId,
      ++seq,
      by.id,
      actorType,
      new Date(t(createdAt)).toISOString(),
      activatedAt === null ? null : new Date(t(activatedAt)).toISOString(),
      channel,
    );
  };
  const audit = async (appId: string, actor: string, type: string, at: string, metadata: object = {}) => {
    await db.run(
      `INSERT INTO audit_events (id, app_id, actor_email, actor_type, event_type, message, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?)`,
      makeId("aud"),
      appId,
      actor,
      actor === "system" ? "system" : "human",
      type,
      JSON.stringify(metadata),
      new Date(t(at)).toISOString(),
    );
  };
  const app = async (owner: UserRecord, slug: string) => (await store.apps.createOrGet(owner, slug)).app.id;
  const visit = async (appId: string, at: string) => {
    await db.run("INSERT INTO app_first_visits (app_id, at, kind) VALUES (?, ?, 'viewer')", appId, t(at));
  };
  const SHARE = "app.share.updated";

  const alice = await user("alice@acme.com", "2026-11-09T10:00:00Z", t("2026-11-16T10:00:00Z"));
  const a1 = await app(alice, "alice-one");
  await release(a1, alice, "2026-11-09T10:10:00Z", "2026-11-09T10:10:20Z", "dashboard");
  await release(a1, alice, "2026-11-12T10:00:00Z", "2026-11-12T10:00:10Z", "cli"); // not the first: no effect
  await audit(a1, alice.email, SHARE, "2026-11-09T10:10:50Z", { visibility: "public" });
  await visit(a1, "2026-11-10T09:00:00Z");

  const bob = await user("bob@acme.com", "2026-11-09T12:00:00Z");
  const b1 = await app(bob, "bob-one");
  await audit(b1, bob.email, SHARE, "2026-11-10T11:59:00Z", { grant: { email: "carol@acme.com", role: "user" } });
  await release(b1, bob, "2026-11-10T12:00:00Z", "2026-11-10T12:00:05Z", "cli");
  await audit(b1, bob.email, "app.config.updated", "2026-11-16T11:59:59.999Z"); // 1 ms before his window
  await release(b1, bob, "2026-11-23T12:00:00Z", null, "cli"); // the window's end: excluded

  const carol = await user("carol@acme.com", "2026-11-16T09:00:00Z");
  const c1 = await app(carol, "carol-one");
  await release(c1, carol, "2026-11-17T09:00:00Z", "2026-11-17T09:00:30Z", "", "agent");
  await audit(c1, carol.email, SHARE, "2026-11-17T10:00:00Z", { visibility: "restricted" });
  await audit(c1, carol.email, SHARE, "2026-11-17T10:01:00Z", { grant: { email: "Carol@acme.com", role: "user" } });
  await audit(c1, carol.email, SHARE, "2026-11-17T10:02:00Z", { removed: "x@acme.com" });
  await release(c1, carol, "2026-11-29T09:00:00Z", null, "agent"); // a deploy start in her window

  await user("dave@acme.com", "2026-11-16T10:00:00Z");

  const erin = await user("erin@acme.com", "2026-11-30T10:00:00Z");
  const e1 = await app(erin, "erin-one");
  await release(e1, erin, "2026-11-30T11:00:00Z", "2026-11-30T11:01:00Z", "");
  await audit(e1, erin.email, SHARE, "2026-12-01T11:01:00Z", { visibility: "org" });
  await audit(e1, erin.email, SHARE, "2026-12-08T11:00:00Z", { visibility: "public" }); // after as-of

  const frank = await user("frank@acme.com", "2026-11-02T10:00:00Z");
  const f1 = await app(frank, "frank-one");
  await release(f1, frank, "2026-11-24T10:00:00Z", "2026-11-24T10:00:40Z", "", "git");

  for (const email of [SMOKE_EMAIL, OPERATOR, "svc@svc.invalid"]) {
    const u = await user(email, "2026-11-09T10:00:00Z", t("2026-11-17T10:00:00Z"));
    const id = await app(u, `x-${email.split("@")[0]}`);
    await release(id, u, "2026-11-09T11:00:00Z", "2026-11-09T11:00:01Z", "agent");
    await audit(id, u.email, SHARE, "2026-11-09T11:00:02Z", { visibility: "public" });
    await visit(id, "2026-11-09T12:00:00Z");
  }
  await db.run(
    "INSERT INTO service_accounts (email, generation, enabled, updated_at) VALUES ('svc@svc.invalid', 1, 1, ?)",
    new Date().toISOString(),
  );
  // Creating the apps recorded `app.created` now: not part of the seeded history.
  await db.run("DELETE FROM audit_events WHERE event_type = 'app.created'");
}

const steps = (x: Tally) => [x.signups, x.deployed, x.shared, x.viewerVisited, x.day7.eligible, x.day7.active];

function checkReport(report: FunnelReport): void {
  expect(report.from).toBe("2026-11-09T00:00:00.000Z");
  expect(report.to).toBe("2026-12-07T00:00:00.000Z");
  expect(report.excludedAccounts).toBe(3);

  // Each user's first, in the week it happened: [sign-ups, deploys, shares, viewer visits, day-7 eligible, active].
  expect(report.weekly.map((w) => [w.week, ...steps(w)])).toEqual([
    ["2026-11-09", 2, 2, 2, 1, 0, 0],
    ["2026-11-16", 2, 1, 0, 0, 1, 0], // frank's window closed (inactive)
    ["2026-11-23", 0, 1, 0, 0, 2, 1], // frank's first deploy; alice's and bob's windows closed
    ["2026-11-30", 1, 1, 1, 0, 2, 1], // carol's and dave's windows closed
  ]);
  const w1 = report.weekly[0]!.sharedUrl;
  // alice: live 10:10:20, shared 10:10:50 (50 s after her deploy started); bob: shared first, live 5 s after its start.
  expect(w1.fromDeployStart).toEqual({ n: 2, p50Ms: 5 * S, p90Ms: 50 * S });
  expect(w1.fromSignup).toEqual({ n: 2, p50Ms: 10 * MIN + 50 * S, p90Ms: D + 5 * S });
  expect(report.weekly[3]!.sharedUrl.fromDeployStart).toEqual({ n: 1, p50Ms: D + MIN, p90Ms: D + MIN });
  expect(report.weekly[1]!.sharedUrl.fromSignup.n).toBe(0);
  expect(report.weekly[2]!.byChannel.git).toMatchObject({ deployed: 1 });
  expect(report.weekly[0]!.byChannel).toMatchObject({ dashboard: { deployed: 1, shared: 1 }, cli: { deployed: 1, shared: 1 } });

  // Step conversions: of the cohort's users who deployed, how many shared; of those who shared, how many got a viewer.
  expect(report.cohorts.map((c) => [c.conversions.deployToShare, c.conversions.shareToView])).toEqual([
    [{ n: 2, of: 2 }, { n: 1, of: 2 }],
    [{ n: 0, of: 1 }, { n: 0, of: 0 }],
    [{ n: 0, of: 0 }, { n: 0, of: 0 }],
    [{ n: 1, of: 1 }, { n: 0, of: 1 }],
  ]);
  expect(report.cohorts.map((c) => [c.week, ...steps(c), c.day7Pending])).toEqual([
    ["2026-11-09", 2, 2, 2, 1, 2, 1, 0],
    ["2026-11-16", 2, 1, 0, 0, 2, 1, 0],
    ["2026-11-23", 0, 0, 0, 0, 0, 0, 0],
    ["2026-11-30", 1, 1, 1, 0, 0, 0, 1],
  ]);
  const byChannel = (c: FunnelReport["totals"]) =>
    Object.fromEntries(Object.entries(c.byChannel).map(([ch, x]) => [ch, steps(x)]));
  expect(byChannel(report.totals)).toEqual({
    dashboard: [1, 1, 1, 1, 1, 1],
    cli: [1, 1, 1, 0, 1, 0],
    agent: [1, 1, 0, 0, 1, 1],
    unknown: [1, 1, 1, 0, 0, 0],
    none: [1, 0, 0, 0, 1, 0],
  });
  expect(report.totals.byChannel.cli!.sharedUrl.fromDeployStart).toEqual({ n: 1, p50Ms: 5 * S, p90Ms: 5 * S });
  expect(report.drilldown).toBeUndefined();
  expect(JSON.stringify(report)).not.toContain("@");
}

describe("activation funnel", () => {
  test("definitions on a seeded history: steps, exclusions, channels, day-7 window edges, time to a shared URL", async () => {
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: tmp("easier-funnel-test-") });
    await seed(store);
    const report = await computeFunnel(store.db, { asOf: AS_OF, weeks: 4, operators: OPERATORS });
    checkReport(report);

    // The operator is excluded only when configured: without it, it is an ordinary user.
    const withOperator = await computeFunnel(store.db, { asOf: AS_OF, weeks: 4, operators: new Set() });
    expect(withOperator.excludedAccounts).toBe(2);
    expect(withOperator.cohorts[0]!.signups).toBe(3);

    // The drill-down names users (operators only).
    const drill = await computeFunnel(store.db, { asOf: AS_OF, weeks: 4, operators: OPERATORS, drilldown: true });
    expect(drill.drilldown!.map((d) => [d.email, d.channel, d.day7])).toEqual([
      ["alice@acme.com", "dashboard", "active"],
      ["bob@acme.com", "cli", "inactive"],
      ["carol@acme.com", "agent", "active"],
      ["dave@acme.com", "none", "inactive"],
      ["erin@acme.com", "unknown", "pending"],
    ]);
    expect(formatFunnel(drill)).toContain("Drill-down (operators only)");
    const text = formatFunnel(report);
    expect(text).toMatch(
      /2026-11-09\s+2\s+2 \(100%\)\s+2 \(100%\)\s+1 \(50%\)\s+2\/2 \(100%\)\s+1\/2 \(50%\)\s+1\/2 \(50%\)/,
    );
    expect(text).not.toContain("@acme.com");

    // An earlier as-of: later events don't count (erin hasn't signed up; alice's day-7 window is still open).
    const early = await computeFunnel(store.db, { asOf: t("2026-11-20T00:00:00Z"), weeks: 1, operators: OPERATORS });
    expect(early.cohorts.map((c) => [c.week, c.signups, c.day7Pending])).toEqual([["2026-11-09", 2, 2]]);
  });

  test("the numbers match a manual SQL count (docs/operations/funnel.md)", async () => {
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: tmp("easier-funnel-test-") });
    await seed(store);
    const report = await computeFunnel(store.db, { asOf: AS_OF, weeks: 4, operators: OPERATORS });
    const excluded = `('${SMOKE_EMAIL}', '${OPERATOR}')`;
    const count = async (sql: string, from: string | number, to: string | number) =>
      Number((await store.db.get<{ n: number }>(sql, from, to))!.n);
    for (const w of report.weekly) {
      const from = `${w.week}T00:00:00.000Z`;
      const to = new Date(t(from) + 7 * D).toISOString();
      expect(
        await count(
          `SELECT COUNT(*) AS n FROM users
           WHERE created_at >= ? AND created_at < ?
             AND email NOT IN ${excluded} AND email NOT IN (SELECT email FROM service_accounts)`,
          from,
          to,
        ),
      ).toBe(w.signups);
      expect(
        await count(
          `SELECT COUNT(*) AS n FROM (
             SELECT a.owner_user_id, MIN(r.activated_at) AS first_deploy
             FROM releases r JOIN apps a ON a.id = r.app_id JOIN users u ON u.id = a.owner_user_id
             WHERE r.activated_at IS NOT NULL
               AND u.email NOT IN ${excluded} AND u.email NOT IN (SELECT email FROM service_accounts)
             GROUP BY a.owner_user_id
           ) f WHERE first_deploy >= ? AND first_deploy < ?`,
          from,
          to,
        ),
      ).toBe(w.deployed);
      expect(
        await count(
          `SELECT COUNT(*) AS n FROM (
             SELECT a.owner_user_id, MIN(v.at) AS first_visit
             FROM app_first_visits v JOIN apps a ON a.id = v.app_id JOIN users u ON u.id = a.owner_user_id
             WHERE u.email NOT IN ${excluded} AND u.email NOT IN (SELECT email FROM service_accounts)
             GROUP BY a.owner_user_id
           ) f WHERE first_visit >= ? AND first_visit < ?`,
          t(from),
          t(to),
        ),
      ).toBe(w.viewerVisited);
    }
  });

  test("a shared URL needs the app live and shared at the same moment; git deploys aren't the owner's day-7 activity", async () => {
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: tmp("easier-funnel-test-") });
    const db = store.db;
    let seq = 0;
    const user = async (email: string, createdAt: string) => {
      const u = await store.users.upsert(email);
      await db.run("UPDATE users SET created_at = ? WHERE id = ?", new Date(t(createdAt)).toISOString(), u.id);
      return u;
    };
    const release = async (appId: string, by: UserRecord, createdAt: string, activatedAt: string | null, actorType = "human") =>
      db.run(
        `INSERT INTO releases (id, app_id, seq_num, created_by, actor_type, source_hash, file_count, created_at, activated_at, channel)
         VALUES (?, ?, ?, ?, ?, 'h', 1, ?, ?, '')`,
        makeId("rel"),
        appId,
        ++seq,
        by.id,
        actorType,
        new Date(t(createdAt)).toISOString(),
        activatedAt === null ? null : new Date(t(activatedAt)).toISOString(),
      );
    const audit = (appId: string, actor: string, type: string, at: string, metadata: object = {}) =>
      db.run(
        `INSERT INTO audit_events (id, app_id, actor_email, actor_type, event_type, message, metadata_json, created_at)
         VALUES (?, ?, ?, 'human', ?, '', ?, ?)`,
        makeId("aud"),
        appId,
        actor,
        type,
        JSON.stringify(metadata),
        new Date(t(at)).toISOString(),
      );
    const SHARE = "app.share.updated";

    // Shared, unshared, then deployed: no shared URL until access is widened again.
    const hana = await user("hana@acme.com", "2026-11-09T00:00:00Z");
    const h1 = (await store.apps.createOrGet(hana, "hana-one")).app.id;
    await audit(h1, hana.email, SHARE, "2026-11-10T00:00:00Z", { visibility: "public" });
    await audit(h1, hana.email, SHARE, "2026-11-11T00:00:00Z", { visibility: "restricted" });
    await release(h1, hana, "2026-11-12T00:00:00Z", "2026-11-12T00:00:10Z");
    await audit(h1, hana.email, SHARE, "2026-11-13T00:00:00Z", { grant: { email: "x@acme.com", role: "user" } });
    // A grant removed again ends sharing too.
    const h2 = (await store.apps.createOrGet(hana, "hana-two")).app.id;
    await audit(h2, hana.email, SHARE, "2026-11-10T00:00:00Z", { grant: { email: "y@acme.com", role: "user" } });
    await audit(h2, hana.email, SHARE, "2026-11-10T01:00:00Z", { removed: "Y@acme.com" });
    await release(h2, hana, "2026-11-11T00:00:00Z", "2026-11-11T00:00:05Z");

    // Live, quarantined, shared while quarantined, active again: the URL is shared once it serves again. The deploy
    // start is the live release's.
    const ivan = await user("ivan@acme.com", "2026-11-09T00:00:00Z");
    const i1 = (await store.apps.createOrGet(ivan, "ivan-one")).app.id;
    await release(i1, ivan, "2026-11-10T00:00:00Z", "2026-11-10T00:00:05Z");
    await audit(i1, ivan.email, "app.state.changed", "2026-11-11T00:00:00Z", { state: "quarantined" });
    await audit(i1, ivan.email, SHARE, "2026-11-12T00:00:00Z", { visibility: "org" });
    await audit(i1, ivan.email, "app.state.changed", "2026-11-14T00:00:00Z", { state: "active" });

    // Deployed, deleted, then shared: never a shared URL.
    const jane = await user("jane@acme.com", "2026-11-09T00:00:00Z");
    const j1 = (await store.apps.createOrGet(jane, "jane-one")).app.id;
    await release(j1, jane, "2026-11-10T00:00:00Z", "2026-11-10T00:00:05Z");
    await audit(j1, jane.email, "app.deleted", "2026-11-11T00:00:00Z");
    await audit(j1, jane.email, SHARE, "2026-11-12T00:00:00Z", { visibility: "public" });

    // kim's only "activity" in her day-7 window [11-16, 11-23): a GitHub push's release and its activation's event.
    const kim = await user("kim@acme.com", "2026-11-09T00:00:00Z");
    const k1 = (await store.apps.createOrGet(kim, "kim-one")).app.id;
    await release(k1, kim, "2026-11-17T00:00:00Z", "2026-11-17T00:01:00Z", "git");
    await audit(k1, kim.email, "app.deployed", "2026-11-17T00:01:00Z");
    await db.run("DELETE FROM audit_events WHERE event_type = 'app.created'");

    const report = await computeFunnel(db, { asOf: AS_OF, weeks: 4, operators: new Set(), drilldown: true });
    const facts = Object.fromEntries(report.drilldown!.map((d) => [d.email.split("@")[0], d]));
    expect(facts["hana"]).toMatchObject({ firstShareAt: "2026-11-10T00:00:00.000Z", firstSharedUrlAt: "2026-11-13T00:00:00.000Z" });
    expect(facts["ivan"]).toMatchObject({ firstShareAt: "2026-11-12T00:00:00.000Z", firstSharedUrlAt: "2026-11-14T00:00:00.000Z" });
    expect(facts["jane"]).toMatchObject({ firstShareAt: "2026-11-12T00:00:00.000Z", firstSharedUrlAt: null });
    expect(facts["kim"]).toMatchObject({ firstDeployAt: "2026-11-17T00:01:00.000Z", day7: "inactive" });
    // hana: 1 d from her live release's start (11-12) to the grant; ivan: 4 d from his (11-10) to serving again.
    expect(report.weekly[0]!.sharedUrl.fromDeployStart).toEqual({ n: 2, p50Ms: D, p90Ms: 4 * D });
  });

  test("a rollback is replayed: the URL's deploy start is the release the app was serving then", async () => {
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: tmp("easier-funnel-test-") });
    const db = store.db;
    const lena = await store.users.upsert("lena@acme.com");
    await db.run("UPDATE users SET created_at = ? WHERE id = ?", "2026-11-09T09:00:00.000Z", lena.id);
    const { app } = await store.apps.createOrGet(lena, "lena-one");
    const release = async (seq: number, createdAt: string, activatedAt: string) => {
      const id = makeId("rel");
      await db.run(
        `INSERT INTO releases (id, app_id, seq_num, created_by, actor_type, source_hash, file_count, created_at, activated_at, channel)
         VALUES (?, ?, ?, ?, 'human', 'h', 1, ?, ?, 'cli')`,
        id,
        app.id,
        seq,
        lena.id,
        createdAt,
        activatedAt,
      );
      return id;
    };
    const audit = (type: string, at: string, metadata: object) =>
      db.run(
        `INSERT INTO audit_events (id, app_id, actor_email, actor_type, event_type, message, metadata_json, created_at)
         VALUES (?, ?, ?, 'human', ?, '', ?, ?)`,
        makeId("aud"),
        app.id,
        lena.email,
        type,
        JSON.stringify(metadata),
        at,
      );
    // #1 starts 10:00 and goes live; #2 starts 10:20 and goes live; a rollback to #1 at 10:30; shared at 10:36.
    const r1 = await release(1, "2026-11-10T10:00:00.000Z", "2026-11-10T10:00:10.000Z");
    await release(2, "2026-11-10T10:20:00.000Z", "2026-11-10T10:20:10.000Z");
    await audit("app.rolled_back", "2026-11-10T10:30:00.000Z", { release_id: r1, seq_num: 1 });
    await audit("app.share.updated", "2026-11-10T10:36:00.000Z", { visibility: "public" });
    const report = await computeFunnel(db, { asOf: AS_OF, weeks: 4, operators: new Set() });
    // 36 min from #1's start (the release it served), not 16 from #2's.
    expect(report.weekly[0]!.sharedUrl.fromDeployStart).toEqual({ n: 1, p50Ms: 36 * MIN, p90Ms: 36 * MIN });
  });

  test("percentiles are nearest-rank; weeks start on Monday (UTC)", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([7], 90)).toBe(7);
    const ten = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5].sort((a, b) => a - b);
    expect([percentile(ten, 50), percentile(ten, 90), percentile(ten, 100)]).toEqual([5, 9, 10]);
    expect(durationStats([30, 10, 20])).toEqual({ n: 3, p50Ms: 20, p90Ms: 30 });
    expect(new Date(weekStart(t("2026-12-13T23:59:59Z"))).toISOString()).toBe("2026-12-07T00:00:00.000Z");
    expect(new Date(weekStart(t("2026-12-07T00:00:00Z"))).toISOString()).toBe("2026-12-07T00:00:00.000Z");
  });
});

describe("what the control plane records for the funnel", () => {
  async function harness() {
    process.env["EASIER_DEV_AUTH"] = "true";
    process.env["EASIER_DEV_MODE"] = "true";
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: tmp("easier-funnel-test-") });
    const handle = createControlPlaneHandler(store, new IapSseHub(store.db), {
      iapPort: 8080,
      webOrigin: "http://localhost:3000",
    });
    const login = async (email: string, extra: object = {}) => {
      const res = await handle(
        new Request("http://localhost:4000/v1/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, ...extra }),
        }),
      );
      const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
      return { token: ((await res.json()) as { token: string }).token, cookie };
    };
    return { store, handle, login };
  }

  test("each deploy's channel: the dashboard's cookie session, a CLI token, an agent token", async () => {
    const { store, handle, login } = await harness();
    const deploy = async (name: string, headers: Record<string, string>) => {
      const h = { ...headers, "Content-Type": "application/json" };
      const created = await handle(
        new Request("http://localhost:4000/v1/apps", { method: "POST", headers: h, body: JSON.stringify({ name }) }),
      );
      expect(created.status).toBe(201);
      const { app } = (await created.json()) as { app: { id: string } };
      const res = await handle(
        new Request(`http://localhost:4000/v1/apps/${app.id}/deploy-static`, {
          method: "POST",
          headers: h,
          body: JSON.stringify({ files: { "index.html": "<h1>hi</h1>" } }),
        }),
      );
      expect(res.status).toBe(200);
      return (await store.db.get<{ channel: string }>("SELECT channel FROM releases WHERE app_id = ?", app.id))!.channel;
    };
    const dashboard = await login("alice@acme.com");
    const cli = await login("bob@acme.com", { client: "cli" });
    const agent = await login("carol@acme.com", { actor_type: "agent" });
    expect(await deploy("from-dashboard", { Cookie: dashboard.cookie, Origin: "http://localhost:3000" })).toBe("dashboard");
    expect(await deploy("from-cli", { Authorization: `Bearer ${cli.token}` })).toBe("cli");
    expect(await deploy("from-agent", { Authorization: `Bearer ${agent.token}` })).toBe("agent");
    // Outside a request (webhooks, background work): unrecorded.
    const dave = await store.users.upsert("dave@acme.com");
    const { app } = await store.apps.createOrGet(dave, "background");
    const release = await store.releases.create(app, dave, { "index.html": new TextEncoder().encode("x") }, { actorType: "git" });
    expect((await store.db.get<{ channel: string }>("SELECT channel FROM releases WHERE id = ?", release.id))!.channel).toBe("");
  });

  const TASK_ARN = "arn:aws:ecs:eu-west-1:123456789012:task/easier-local/0123456789abcdef";

  test("an app's first viewer visit comes from the IAP's activity reports: once per app, without who it was", async () => {
    const { store, handle } = await harness();
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "visited");
    const { app: elsewhere } = await store.apps.createOrGet(alice, "elsewhere");
    await store.db.run("UPDATE apps SET env_id = 'other' WHERE id = ?", elsewhere.id);
    let seq = 0;
    const report = (visits: unknown) =>
      handle(
        new Request("http://localhost:4000/v1/dataplane/environments/local/activity", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ task_arn: TASK_ARN, seq: ++seq, apps: {}, visits }),
        }),
      );
    const rows = () => store.db.all<{ app_id: string; at: number; kind: string }>("SELECT app_id, at, kind FROM app_first_visits");
    const events = () =>
      store.db.all<{ app_id: string; actor_email: string; metadata_json: string }>(
        "SELECT app_id, actor_email, metadata_json FROM audit_events WHERE event_type = ?",
        VIEWER_FIRST_VISIT,
      );

    expect((await report({ [app.id]: { viewer: 0, anonymous: 0 } })).status).toBe(204);
    expect(await rows()).toEqual([]);
    const before = Date.now();
    // Anonymous visitors of a public app count; apps that don't exist or are in another environment don't.
    const res = await report({
      [app.id]: { anonymous: 3, first_ms_since: 30_000 },
      app_doesnotexist: { viewer: 1 },
      [elsewhere.id]: { viewer: 1 },
    });
    expect(res.status).toBe(204);
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ app_id: app.id, kind: "anonymous" });
    expect(Number(row!.at)).toBeGreaterThanOrEqual(before - 30_000);
    expect(Number(row!.at)).toBeLessThanOrEqual(Date.now() - 30_000);
    // Again, at once, and by a signed-in viewer: still the one visit.
    await Promise.all([report({ [app.id]: { viewer: 2 } }), report({ [app.id]: { viewer: 1, anonymous: 1 } })]);
    expect((await rows()).map((r) => r.kind)).toEqual(["anonymous"]);
    expect(await events()).toEqual([{ app_id: app.id, actor_email: "system", metadata_json: '{"kind":"anonymous"}' }]);
    // Malformed visits refuse the report.
    expect((await report({ [app.id]: { viewer: -1 } })).status).toBe(400);
    expect((await report({ [app.id]: { viewer: 1, first_ms_since: "soon" } })).status).toBe(400);
    expect((await report({ [app.id]: { viewer: 1, first_at_ms: -1 } })).status).toBe(400);
    expect((await report({ [app.id]: { viewer: 1, first_at_ms: 1.5 } })).status).toBe(400);
    expect((await report([app.id])).status).toBe(400);
    // A current IAP's report: its first_at_ms is the visit's time, whatever the age it also sends (for older control
    // planes) says about the transit.
    const { app: absolute } = await store.apps.createOrGet(alice, "absolute");
    const visitedAt = Date.now() - 45_000;
    expect((await report({ [absolute.id]: { viewer: 1, first_ms_since: 1_000, first_at_ms: visitedAt } })).status).toBe(204);
    expect((await rows()).find((r) => r.app_id === absolute.id)).toMatchObject({ at: visitedAt, kind: "viewer" });
    // A time no Date can hold refuses the whole report before any of it is recorded.
    const { app: before1 } = await store.apps.createOrGet(alice, "batched-before");
    const { app: after1 } = await store.apps.createOrGet(alice, "batched-after");
    for (const bad of [MAX_DATE_MS + 1, Number.MAX_SAFE_INTEGER]) {
      const res = await report({
        [before1.id]: { viewer: 1, first_at_ms: visitedAt },
        [absolute.id]: { viewer: 1, first_at_ms: bad },
        [after1.id]: { viewer: 1, first_at_ms: visitedAt },
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_report" });
    }
    expect((await rows()).filter((r) => r.app_id === before1.id || r.app_id === after1.id)).toEqual([]);
    // The latest a Date can hold is clamped (to the receipt), with the rest of the batch recorded.
    const warn = console.warn;
    console.warn = () => {};
    cleanups.push(() => (console.warn = warn));
    const { app: farFuture } = await store.apps.createOrGet(alice, "far-future");
    const clamped = await report({ [farFuture.id]: { viewer: 1, first_at_ms: MAX_DATE_MS }, [after1.id]: { viewer: 1, first_at_ms: visitedAt } });
    expect(clamped.status).toBe(204);
    expect(Number((await rows()).find((r) => r.app_id === farFuture.id)!.at)).toBeLessThanOrEqual(Date.now());
    expect((await rows()).find((r) => r.app_id === after1.id)).toMatchObject({ at: visitedAt });
  });

  test("recording one app's first visit failing doesn't abort the others in the report", async () => {
    const dir = tmp("easier-funnel-test-");
    const store = await ControlPlaneStore.open({ dbPath: join(dir, "control-plane.db"), storageDir: join(dir, "storage") });
    const alice = await store.users.upsert("alice@acme.com");
    const { app: broken } = await store.apps.createOrGet(alice, "broken");
    const { app: fine } = await store.apps.createOrGet(alice, "fine");
    const get = store.db.get.bind(store.db);
    store.db.get = ((sql: string, ...params: unknown[]) => {
      if (params[0] === broken.id) return Promise.reject(new Error("connection reset"));
      return get(sql, ...params);
    }) as typeof store.db.get;
    const errors: unknown[][] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    cleanups.push(() => (console.error = error));
    const now = Date.now();
    const recorded = await store.activation.noteVisits(
      fine.env_id,
      { [broken.id]: { viewer: 1, anonymous: 0, firstAt: now }, [fine.id]: { viewer: 1, anonymous: 0, firstAt: now } },
      now,
    );
    expect(recorded).toBe(1);
    expect(await store.db.all("SELECT app_id FROM app_first_visits")).toEqual([{ app_id: fine.id }]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0]![0])).toContain(broken.id);
    // Not cached as recorded: its next report records it.
    store.db.get = get;
    expect(await store.activation.noteVisits(fine.env_id, { [broken.id]: { viewer: 1, anonymous: 0 } }, now)).toBe(1);
  });

  test("a first visit's time is the IAP's absolute one, bounded; an older IAP's age still works", async () => {
    const dir = tmp("easier-funnel-test-");
    await checkVisitTimes(await ControlPlaneStore.open({ dbPath: join(dir, "control-plane.db"), storageDir: join(dir, "storage") }));
  });

  test("two control-plane tasks record a first visit once; an app already recorded costs no query", async () => {
    const dir = tmp("easier-funnel-test-");
    const open = () => ControlPlaneStore.open({ dbPath: join(dir, "control-plane.db"), storageDir: join(dir, "storage") });
    const [a, b] = [await open(), await open()];
    await checkVisitsOnce(a, b);
  });

  test("an IAP sign-in is day-7 activity, checked without a write outside the window; it isn't a viewer visit", async () => {
    const { store, handle } = await harness();
    const alice = await store.users.upsert("alice@acme.com");
    await store.abuse.approvePublicSharing(alice.id, "ops@easier.test", "test");
    const { app } = await store.apps.createOrGet(alice, "signed-in");
    await store.apps.updateSharing(app.id, alice, { visibility: "public" });
    const now = Date.now();
    const user = async (email: string, signedUpAgo: number) => {
      const u = await store.users.upsert(email);
      await store.db.run("UPDATE users SET created_at = ? WHERE id = ?", new Date(now - signedUpAgo).toISOString(), u.id);
      return u;
    };
    const writes: string[] = [];
    const run = store.db.run.bind(store.db);
    store.db.run = (sql: string, ...params: unknown[]) => {
      if (/UPDATE users SET active_d7_at/i.test(sql)) writes.push(sql);
      return run(sql, ...params);
    };
    const signIn = async (u: UserRecord) => {
      const code = await store.sessions.createAuthCode(app.id, u.id, u.session_ver);
      const res = await handle(
        new Request("http://localhost:4000/v1/auth/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, app_id: app.id }),
        }),
      );
      expect(res.status).toBe(200);
    };
    await signIn(await user("new@acme.com", D));
    await signIn(await user("old@acme.com", 20 * D));
    expect(writes).toEqual([]);
    const inside = await user("inside@acme.com", 8 * D);
    await signIn(inside);
    expect(writes).toHaveLength(1);
    await signIn(inside); // already recorded: no write
    expect(writes).toHaveLength(1);
    expect(Number((await store.db.get<{ a: number }>("SELECT active_d7_at AS a FROM users WHERE id = ?", inside.id))!.a)).toBeGreaterThan(0);
    expect(await store.db.all("SELECT * FROM app_first_visits")).toEqual([]);
  });

  test("day-7 activity: an authenticated request inside [sign-up + 7 d, sign-up + 14 d) only", async () => {
    const { store, handle } = await harness();
    const now = Date.now();
    const user = async (email: string, signedUpAgo: number) => {
      const u = await store.users.upsert(email);
      await store.db.run("UPDATE users SET created_at = ? WHERE id = ?", new Date(now - signedUpAgo).toISOString(), u.id);
      return u;
    };
    const activeAt = async (u: UserRecord) =>
      Number((await store.db.get<{ a: number }>("SELECT active_d7_at AS a FROM users WHERE id = ?", u.id))!.a);
    const cases = [
      [await user("early@acme.com", 7 * D - MIN), false],
      [await user("inside@acme.com", 7 * D + MIN), true],
      [await user("late@acme.com", 14 * D + MIN), false],
    ] as const;
    for (const [u] of cases) {
      const { token } = await store.sessions.createToken(u.id, "cli");
      const res = await handle(new Request("http://localhost:4000/v1/me", { headers: { Authorization: `Bearer ${token}` } }));
      expect(res.status).toBe(200);
    }
    for (const [u, active] of cases) expect((await activeAt(u)) > 0).toBe(active);
  });

  test("a later report carrying an earlier first visit moves it earlier; a later one changes nothing", async () => {
    const dir = tmp("easier-funnel-test-");
    const open = () => ControlPlaneStore.open({ dbPath: join(dir, "control-plane.db"), storageDir: join(dir, "storage") });
    await checkEarliestVisit(await open(), await open());
  });

  test("GET /v1/me says whether the user is an operator", async () => {
    const { store, handle } = await harness();
    process.env["EASIER_OPERATOR_EMAILS"] = OPERATOR;
    cleanups.push(() => delete process.env["EASIER_OPERATOR_EMAILS"]);
    const me = async (email: string) => {
      const { token } = await store.sessions.createToken((await store.users.upsert(email)).id, "session");
      const res = await handle(new Request("http://localhost:4000/v1/me", { headers: { Authorization: `Bearer ${token}` } }));
      return ((await res.json()) as { is_operator: boolean }).is_operator;
    };
    expect(await me(OPERATOR)).toBe(true);
    expect(await me("alice@acme.com")).toBe(false);
  });
});

/**
 * Task `a` records a Monday visit first; then `b`, and `a` again (past its cache), get reports of a Sunday visit (an
 * IAP's report delayed past Monday): the earliest wins. The audit event stays the first one.
 */
async function checkEarliestVisit(a: ControlPlaneStore, b: ControlPlaneStore): Promise<void> {
  const alice = await a.users.upsert("alice@acme.com");
  const { app } = await a.apps.createOrGet(alice, "late-report");
  const monday = t("2026-12-07T00:05:00Z");
  const at = async () => Number((await a.db.get<{ at: number }>("SELECT at FROM app_first_visits WHERE app_id = ?", app.id))!.at);
  expect(await a.activation.noteVisits(app.env_id, { [app.id]: { viewer: 1, anonymous: 0 } }, monday)).toBe(1);
  expect(await at()).toBe(monday);
  // Another task: a report received a minute later whose first visit was 20 minutes before (Sunday 23:46).
  await b.activation.noteVisits(app.env_id, { [app.id]: { viewer: 0, anonymous: 2, firstMsSince: 20 * MIN } }, monday + MIN);
  expect(await at()).toBe(monday - 19 * MIN);
  // The same task that cached Monday: an even earlier one still gets through.
  await a.activation.noteVisits(app.env_id, { [app.id]: { viewer: 1, anonymous: 0, firstMsSince: 30 * MIN } }, monday + MIN);
  expect(await at()).toBe(monday - 29 * MIN);
  expect(await a.db.get("SELECT kind FROM app_first_visits WHERE app_id = ?", app.id)).toEqual({ kind: "viewer" });
  // A later visit changes nothing (and, cached, costs no query).
  let queries = 0;
  const db = b.db as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["get", "all", "run"]) {
    const original = db[name]!.bind(b.db);
    db[name] = (...args: unknown[]) => {
      queries++;
      return original(...args);
    };
  }
  await b.activation.noteVisits(app.env_id, { [app.id]: { viewer: 3, anonymous: 0 } }, monday + H);
  expect(queries).toBe(0);
  expect(await at()).toBe(monday - 29 * MIN);
  const events = await a.db.get<{ n: number | string }>(
    "SELECT COUNT(*) AS n FROM audit_events WHERE event_type = ?",
    VIEWER_FIRST_VISIT,
  );
  expect(Number(events!.n)).toBe(1);
}

/**
 * The IAP's absolute first visit time is recorded, not the receipt minus its age (so a report's transit can't move a
 * visit into the next week), within bounds: later than the receipt or older than the report interval (or the reported
 * age) plus a margin is clamped, logged once per environment. An older IAP's age-only line works as before.
 */
async function checkVisitTimes(store: ControlPlaneStore): Promise<void> {
  // An owner each (the free plan's app limit).
  const app = async (name: string) => (await store.apps.createOrGet(await store.users.upsert(`${name}@acme.com`), name)).app;
  const at = async (id: string) =>
    Number((await store.db.get<{ at: number }>("SELECT at FROM app_first_visits WHERE app_id = ?", id))!.at);
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args);
  try {
    const monday = t("2026-12-07T00:00:00Z");
    // Visited 1 s before Monday 00:00 UTC; the IAP sent its report 9 s later and it arrived 2 minutes after that.
    const sunday = await app("sunday");
    const received = monday + 2 * MIN + 8 * S;
    await store.activation.noteVisits(
      sunday.env_id,
      { [sunday.id]: { viewer: 1, anonymous: 0, firstMsSince: 9 * S, firstAt: monday - S } },
      received,
    );
    expect(await at(sunday.id)).toBe(monday - S);
    expect(weekStart(await at(sunday.id))).toBe(monday - 7 * D);
    // An IAP without first_at_ms: the receipt minus the age (here, the transit moves it into Monday's week).
    const older = await app("older-iap");
    await store.activation.noteVisits(older.env_id, { [older.id]: { viewer: 1, anonymous: 0, firstMsSince: 9 * S } }, received);
    expect(await at(older.id)).toBe(received - 9 * S);
    await store.activation.noteVisits(older.env_id, { [older.id]: { viewer: 0, anonymous: 1 } }, received - H);
    expect(await at(older.id)).toBe(received - H);

    const now = t("2026-12-09T12:00:00Z");
    const earliest = now - VISIT_REPORT_INTERVAL_MS - VISIT_PAST_MARGIN_MS;
    // Slightly ahead of the receipt (clock skew): the receipt, silently.
    const skewed = await app("skewed");
    await store.activation.noteVisits(skewed.env_id, { [skewed.id]: { viewer: 1, anonymous: 0, firstAt: now + 5 * S } }, now);
    expect(await at(skewed.id)).toBe(now);
    // Just inside the oldest bound: as reported.
    const oldest = await app("oldest");
    await store.activation.noteVisits(oldest.env_id, { [oldest.id]: { viewer: 1, anonymous: 0, firstAt: earliest } }, now);
    expect(await at(oldest.id)).toBe(earliest);
    // Carried over from undelivered reports: the reported age vouches for an older one.
    const requeued = await app("requeued");
    await store.activation.noteVisits(
      requeued.env_id,
      { [requeued.id]: { viewer: 1, anonymous: 0, firstMsSince: 40 * MIN, firstAt: now - 41 * MIN } },
      now,
    );
    expect(await at(requeued.id)).toBe(now - 41 * MIN);
    expect(warnings).toEqual([]);

    // Out of bounds (an IAP's clock off): clamped, and logged once for the environment.
    const future = await app("future");
    const past = await app("past");
    await store.activation.noteVisits(
      future.env_id,
      {
        [future.id]: { viewer: 1, anonymous: 0, firstMsSince: 0, firstAt: now + VISIT_FUTURE_SKEW_MS + S },
        [past.id]: { viewer: 1, anonymous: 0, firstMsSince: 10 * S, firstAt: earliest - S },
      },
      now,
    );
    expect(await at(future.id)).toBe(now);
    expect(await at(past.id)).toBe(earliest);
    const longAgo = await app("long-ago");
    await store.activation.noteVisits(longAgo.env_id, { [longAgo.id]: { viewer: 1, anonymous: 0, firstAt: 0 } }, now);
    expect(await at(longAgo.id)).toBe(earliest);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]![0])).toContain(future.env_id);
    expect(String(warnings[0]![0])).toContain("[funnel] clamped an IAP's first visit time");

    // The reported age counts up to a day, whatever the IAP says: for carried-over visits and for an older IAP's age.
    const dayOld = await app("day-old");
    await store.activation.noteVisits(
      dayOld.env_id,
      { [dayOld.id]: { viewer: 1, anonymous: 0, firstMsSince: 23 * H, firstAt: now - 23 * H - MIN } },
      now,
    );
    expect(await at(dayOld.id)).toBe(now - 23 * H - MIN);
    const ancient = await app("ancient");
    await store.activation.noteVisits(
      ancient.env_id,
      { [ancient.id]: { viewer: 1, anonymous: 0, firstMsSince: 30 * D, firstAt: now - 30 * D } },
      now,
    );
    expect(await at(ancient.id)).toBe(now - MAX_VISIT_AGE_MS - VISIT_PAST_MARGIN_MS);
    const ancientOlder = await app("ancient-older-iap");
    await store.activation.noteVisits(ancientOlder.env_id, { [ancientOlder.id]: { viewer: 1, anonymous: 0, firstMsSince: 30 * D } }, now);
    expect(await at(ancientOlder.id)).toBe(now - MAX_VISIT_AGE_MS);
    expect(MAX_VISIT_AGE_MS).toBe(D);

    // Earliest wins as before: a later absolute time changes nothing, an earlier one moves the row.
    await store.activation.noteVisits(oldest.env_id, { [oldest.id]: { viewer: 0, anonymous: 1, firstAt: now + MIN } }, now + 2 * MIN);
    expect(await at(oldest.id)).toBe(earliest);
    await store.activation.noteVisits(skewed.env_id, { [skewed.id]: { viewer: 0, anonymous: 1, firstAt: now - MIN } }, now);
    expect(await at(skewed.id)).toBe(now - MIN);
  } finally {
    console.warn = warn;
  }
}

/** Two tasks (stores) on one database note the same app's visits at once: one row and one event. */
async function checkVisitsOnce(a: ControlPlaneStore, b: ControlPlaneStore): Promise<void> {
  const alice = await a.users.upsert("alice@acme.com");
  const { app } = await a.apps.createOrGet(alice, "raced");
  const now = Date.now();
  const recorded = await Promise.all([
    a.activation.noteVisits(app.env_id, { [app.id]: { viewer: 1, anonymous: 0 } }, now),
    b.activation.noteVisits(app.env_id, { [app.id]: { viewer: 0, anonymous: 2 } }, now),
  ]);
  expect(recorded.reduce((n, x) => n + x, 0)).toBe(1);
  expect(await a.db.all("SELECT app_id FROM app_first_visits")).toEqual([{ app_id: app.id }]);
  const events = await a.db.get<{ n: number | string }>(
    "SELECT COUNT(*) AS n FROM audit_events WHERE event_type = ?",
    VIEWER_FIRST_VISIT,
  );
  expect(Number(events!.n)).toBe(1);
  // Known now (to both): later reports touch nothing.
  for (const store of [a, b]) {
    let queries = 0;
    const db = store.db as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of ["get", "all", "run", "transaction"]) {
      const original = db[name]!.bind(store.db);
      db[name] = (...args: unknown[]) => {
        queries++;
        return original(...args);
      };
    }
    expect(await store.activation.noteVisits(app.env_id, { [app.id]: { viewer: 5, anonymous: 5 } }, now + 1)).toBe(0);
    expect(queries).toBe(0);
  }
}

describe("GET /v1/ops/funnel", () => {
  test("operators only: people, never agents; weeks validated; the drill-down only on request", async () => {
    process.env["EASIER_DEV_AUTH"] = "true";
    process.env["EASIER_OPERATOR_EMAILS"] = ` ${OPERATOR.toUpperCase()} , other@easier.sh`;
    cleanups.push(() => delete process.env["EASIER_OPERATOR_EMAILS"]);
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: tmp("easier-funnel-test-") });
    await seed(store);
    const handle = createControlPlaneHandler(store, new IapSseHub(store.db), {
      iapPort: 8080,
      webOrigin: "http://localhost:3000",
    });
    const token = async (email: string, kind: "session" | "cli" | "agent") =>
      (await store.sessions.createToken((await store.users.upsert(email)).id, kind)).token;
    const get = (query: string, bearer?: string) =>
      handle(
        new Request(`http://localhost:4000/v1/ops/funnel${query}`, {
          headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
        }),
      );
    const error = async (res: Response) => ((await res.json()) as { error: string }).error;

    expect((await get("")).status).toBe(401);
    const user = await get("", await token("alice@acme.com", "cli"));
    expect([user.status, await error(user)]).toEqual([403, "operator_only"]);
    const agent = await get("", await token(OPERATOR, "agent"));
    expect([agent.status, await error(agent)]).toEqual([403, "agents_cannot_read_ops"]);

    const operator = await token(OPERATOR, "session");
    for (const bad of ["?weeks=0", "?weeks=53", "?weeks=2.5", "?weeks=x"]) {
      const res = await get(bad, operator);
      expect([res.status, await error(res)]).toEqual([400, "invalid_weeks"]);
    }
    const ok = await get("?weeks=3", operator);
    expect(ok.status).toBe(200);
    const report = (await ok.json()) as FunnelReport;
    expect(report.weekly).toHaveLength(3);
    expect(report.drilldown).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("@");
    const drill = (await (await get("?weeks=52&drilldown=1", operator)).json()) as FunnelReport;
    expect(drill.drilldown!.map((d) => d.email)).toContain("alice@acme.com");
    const text = await get("?format=text", await token("other@easier.sh", "cli"));
    expect(text.headers.get("content-type")).toContain("text/plain");
    expect(await text.text()).toContain("Activation funnel as of");
  });
});

describe("weekly funnel email", () => {
  const MONDAY_9 = t("2026-12-07T09:00:00Z");

  type SendBehaviour = "ok" | "reject" | "hang" | "slow";

  async function twoTasks(open: () => Promise<ControlPlaneStore>) {
    const stores = [await open(), await open()];
    await seed(stores[0]!);
    const sent: Email[] = [];
    let clock = MONDAY_9;
    const behaviours: SendBehaviour[] = [];
    const flags = { failMarkSent: false };
    let slowStarted: () => void = () => {};
    let releaseSlow: () => void = () => {};
    const send = async (email: Email) => {
      const behaviour = behaviours.shift() ?? "ok";
      if (behaviour === "reject") throw new EmailRejectedError("ses", 400, "Throttling: Maximum sending rate exceeded");
      if (behaviour === "hang") return new Promise<never>(() => {});
      if (behaviour === "slow") {
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
          slowStarted();
        });
      }
      sent.push(email);
    };
    // Task 0's database fails the write that records a sent email (when asked to).
    const flaky = (db: DbAdapter): DbAdapter =>
      new Proxy(db, {
        get(target, prop) {
          if (prop === "run") {
            return async (sql: string, ...params: unknown[]) => {
              if (flags.failMarkSent && /SET state = 'sent'/.test(sql)) {
                flags.failMarkSent = false;
                throw new Error("Connection terminated unexpectedly");
              }
              return target.run(sql, ...params);
            };
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
    const tasks = stores.map(
      (s, i) =>
        new WeeklyFunnelEmail(i === 0 ? flaky(s.db) : s.db, {
          now: () => clock,
          operators: () => OPERATORS,
          retryMs: H,
          sendTimeoutMs: 300,
          send,
        }),
    );
    return {
      stores,
      sent,
      tasks,
      setClock: (at: number) => (clock = at),
      nextSends: (...b: SendBehaviour[]) => behaviours.push(...b),
      failMarkSent: () => (flags.failMarkSent = true),
      slow: () => ({
        started: new Promise<void>((resolve) => (slowStarted = resolve)),
        release: () => releaseSlow(),
      }),
    };
  }

  const subject = (week: string) => `Easier activation funnel: week of ${week}`;

  /**
   * A week recorded as sent by a version without delivery states (`sent_at` set, `state` empty): the upgrade's
   * migration marks it sent, and the send paths check `sent_at` too (an older task may still write such rows during a
   * rolling deploy).
   */
  async function checkSentBeforeStates(open: () => Promise<ControlPlaneStore>) {
    const store = await open();
    const sentAt = t("2026-12-07T07:00:05Z");
    const legacyRow = (period: string) =>
      store.db.run(
        "INSERT INTO scheduled_reports (kind, period, sent_at, state) VALUES ('funnel_weekly', ?, ?, '')",
        period,
        sentAt,
      );
    await legacyRow("2026-11-30");
    await open(); // the upgrade
    await open(); // and again: idempotent
    expect(await status(store.db, "2026-11-30")).toEqual({ state: "sent", last_error: "" });
    const sent: Email[] = [];
    let clock = MONDAY_9;
    const task = new WeeklyFunnelEmail(store.db, {
      now: () => clock,
      operators: () => OPERATORS,
      send: async (e) => void sent.push(e),
    });
    expect(await task.tick()).toBe("taken");

    // Written by an older task after the upgrade: still never sent again.
    await legacyRow("2026-12-07");
    clock = MONDAY_9 + 7 * D;
    expect(await task.tick()).toBe("taken");
    const now = await sendWeeklyFunnelEmailNow(store.db, {
      now: clock,
      operators: OPERATORS,
      force: false,
      send: async (e) => void sent.push(e),
    });
    expect(now).toMatchObject({ outcome: "refused", period: "2026-12-07" });
    expect(sent).toEqual([]);
  }
  const status = async (db: DbQueries, period: string) =>
    (await db.get<{ state: string; last_error: string }>(
      "SELECT state, last_error FROM scheduled_reports WHERE kind = 'funnel_weekly' AND period = ?",
      period,
    ))!;

  async function checkSingleton(h: Awaited<ReturnType<typeof twoTasks>>) {
    const { tasks, sent, setClock } = h;
    const db = h.stores[1]!.db;
    setClock(t("2026-12-07T06:59:59Z"));
    expect(await Promise.all(tasks.map((x) => x.tick()))).toEqual(["not_due", "not_due"]);

    setClock(MONDAY_9);
    const outcomes = await Promise.all(tasks.map((x) => x.tick()));
    expect(outcomes.sort()).toEqual(["sent", "taken"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([OPERATOR]);
    expect(sent[0]!.subject).toBe(subject("2026-11-30"));
    expect(sent[0]!.text).toMatch(/Sign-ups\s+1\s+0\s+\+1/);
    expect(sent[0]!.text).toMatch(/Active on day 7\s+1\/2 \(50%\)\s+1\/2 \(50%\)/);
    expect(sent[0]!.text).not.toContain("@acme.com");
    expect(sent[0]!.html).toContain("<table");

    // Later that week (any task): already sent.
    setClock(MONDAY_9 + 3 * D);
    expect(await Promise.all(tasks.map((x) => x.tick()))).toEqual(["taken", "taken"]);

    // Week 2: SES refused it (nothing was sent): retried after the delay, by whichever task comes first, once.
    setClock(MONDAY_9 + 7 * D);
    h.nextSends("reject");
    expect(await tasks[0]!.tick()).toBe("failed");
    expect(await status(db, "2026-12-07")).toEqual({ state: "retry", last_error: expect.stringContaining("Throttling") });
    expect(await tasks[1]!.tick()).toBe("taken");
    setClock(MONDAY_9 + 7 * D + H);
    expect((await Promise.all(tasks.map((x) => x.tick()))).sort()).toEqual(["sent", "taken"]);
    expect(sent.map((e) => e.subject)).toEqual([subject("2026-11-30"), subject("2026-12-07")]);

    // Week 3: sent, but recording it failed: never sent again automatically, however long it waits.
    setClock(MONDAY_9 + 14 * D);
    h.failMarkSent();
    expect(await tasks[0]!.tick()).toBe("uncertain");
    expect(await status(db, "2026-12-14")).toEqual({
      state: "uncertain",
      last_error: expect.stringContaining("Connection terminated unexpectedly"),
    });
    setClock(MONDAY_9 + 16 * D);
    expect(await Promise.all(tasks.map((x) => x.tick()))).toEqual(["taken", "taken"]);
    expect(sent).toHaveLength(3);

    // Week 4: the send timed out (it may or may not have gone): not resent, left to an operator.
    setClock(MONDAY_9 + 21 * D);
    h.nextSends("hang");
    expect(await tasks[0]!.tick()).toBe("uncertain");
    expect(await status(db, "2026-12-21")).toEqual({ state: "uncertain", last_error: expect.stringContaining("timed out") });
    setClock(MONDAY_9 + 23 * D);
    expect(await Promise.all(tasks.map((x) => x.tick()))).toEqual(["taken", "taken"]);
    expect(sent).toHaveLength(3);
    // The operator resends it (scripts/ops/funnel.ts --send --force): refused without --force.
    const resend = (force: boolean) =>
      sendWeeklyFunnelEmailNow(db, { now: MONDAY_9 + 23 * D, operators: OPERATORS, force, send: async (e) => void sent.push(e) });
    expect(await resend(false)).toMatchObject({ outcome: "refused", period: "2026-12-21", state: "uncertain" });
    expect(await resend(true)).toMatchObject({ outcome: "sent", period: "2026-12-21" });
    expect((await status(db, "2026-12-21")).state).toBe("sent");
    expect(sent.map((e) => e.subject).at(-1)).toBe(subject("2026-12-21"));

    // Week 5: a slow send outlives the claim: the other task still doesn't send.
    setClock(MONDAY_9 + 28 * D);
    h.nextSends("slow");
    const slow = h.slow();
    const first = tasks[0]!.tick();
    await slow.started;
    setClock(MONDAY_9 + 29 * D);
    expect(await tasks[1]!.tick()).toBe("taken");
    slow.release();
    expect(await first).toBe("sent");
    expect(sent.filter((e) => e.subject === subject("2026-12-28"))).toHaveLength(1);
  }

  test("SQLite: two control-plane tasks on one database send one email per week", async () => {
    const dir = tmp("easier-funnel-test-");
    const h = await twoTasks(() =>
      ControlPlaneStore.open({ dbPath: join(dir, "control-plane.db"), storageDir: join(dir, "storage") }),
    );
    await checkSingleton(h);
  });

  test("SQLite: a week sent before delivery states existed is never sent again", async () => {
    const dir = tmp("easier-funnel-test-");
    await checkSentBeforeStates(() =>
      ControlPlaneStore.open({ dbPath: join(dir, "control-plane.db"), storageDir: join(dir, "storage") }),
    );
  });

  test("off without operators: nothing is claimed or sent", async () => {
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: tmp("easier-funnel-test-") });
    const sent: Email[] = [];
    const task = new WeeklyFunnelEmail(store.db, {
      now: () => MONDAY_9,
      operators: () => new Set(),
      send: async (e) => void sent.push(e),
    });
    expect(await task.tick()).toBe("off");
    task.start();
    await task.stop(100);
    expect(sent).toEqual([]);
    expect(await store.db.all("SELECT * FROM scheduled_reports")).toEqual([]);
  });

  test("the email compares the report's last two weeks, aggregates only", async () => {
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: tmp("easier-funnel-test-") });
    await seed(store);
    const report = await computeFunnel(store.db, { asOf: t("2026-11-17T08:00:00Z"), weeks: 2, operators: OPERATORS });
    const email = weeklyFunnelEmail(report, [OPERATOR]);
    expect(email.subject).toBe("Easier activation funnel: week of 2026-11-09");
    expect(email.text).toMatch(/First deploys\s+2\s+0\s+\+2/);
    expect(email.text).toMatch(/deploy start → URL, median\s+5 s\s+–/);
    expect(email.text).toMatch(/deploy start → URL, p90\s+50 s/);
    expect(email.text).toContain("First deploys last week by channel: dashboard 1, cli 1");
    expect(`${email.text}${email.html}`).not.toContain("acme.com");
  });

  const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];
  test.skipIf(!databaseUrl)("Postgres: two control-plane tasks send one email per week", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = tmp("easier-funnel-test-");
    const h = await twoTasks(async () => {
      const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
      cleanups.push(() => (s.db as PostgresAdapter).close());
      return s;
    });
    checkReport(await computeFunnel(h.stores[1]!.db, { asOf: AS_OF, weeks: 4, operators: OPERATORS }));
    await checkSingleton(h);
  });

  test.skipIf(!databaseUrl)("Postgres: a week sent before delivery states existed is never sent again", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = tmp("easier-funnel-test-");
    await checkSentBeforeStates(async () => {
      const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
      cleanups.push(() => (s.db as PostgresAdapter).close());
      return s;
    });
  });

  test.skipIf(!databaseUrl)("Postgres: the earliest reported first visit wins", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = tmp("easier-funnel-test-");
    const open = async () => {
      const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
      cleanups.push(() => (s.db as PostgresAdapter).close());
      return s;
    };
    await checkEarliestVisit(await open(), await open());
  });

  test.skipIf(!databaseUrl)("Postgres: two control-plane tasks record a first visit once", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = tmp("easier-funnel-test-");
    const open = async () => {
      const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
      cleanups.push(() => (s.db as PostgresAdapter).close());
      return s;
    };
    await checkVisitsOnce(await open(), await open());
  });

  test.skipIf(!databaseUrl)("Postgres: a first visit's time is the IAP's absolute one, bounded", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: tmp("easier-funnel-test-") });
    cleanups.push(() => (s.db as PostgresAdapter).close());
    await checkVisitTimes(s);
  });
});

describe("scripts/ops/funnel.ts", () => {
  const run = async (args: string[], env: Record<string, string>) => {
    const proc = Bun.spawn(["bun", "scripts/ops/funnel.ts", ...args], {
      cwd: REPO,
      env: { ...process.env, EASIER_OPERATOR_EMAILS: OPERATOR, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = [
      await new Response(proc.stdout).text(),
      await new Response(proc.stderr).text(),
      await proc.exited,
    ];
    return { out, err, code };
  };
  const asOf = ["--as-of", new Date(AS_OF).toISOString(), "--weeks", "4"];

  test("SQLite: the same report, a preview of the email, and the database file is untouched", async () => {
    const dir = tmp("easier-funnel-test-");
    const store = await ControlPlaneStore.open({ dbPath: join(dir, "control-plane.db"), storageDir: join(dir, "storage") });
    await seed(store);
    (store.db as unknown as { raw: { close(): void } }).raw.close();
    const files = () => readdirSync(dir).filter((f) => f.startsWith("control-plane.db")).sort();
    const before = { files: files(), bytes: readFileSync(join(dir, "control-plane.db")) };
    const env = { EASIER_DEV_DIR: dir, DATABASE_URL: "" };

    const json = await run([...asOf, "--json"], env);
    expect([json.err, json.code]).toEqual(["", 0]);
    checkReport(JSON.parse(json.out) as FunnelReport);
    const text = await run(asOf, env);
    expect(text.out).toContain("By sign-up cohort");
    expect(text.out).not.toContain("@acme.com");
    expect((await run([...asOf, "--drilldown"], env)).out).toContain("alice@acme.com");
    const preview = await run(["--as-of", new Date(AS_OF).toISOString(), "--email-preview"], env);
    expect(preview.code).toBe(0);
    expect(preview.out).toContain(`To: ${OPERATOR}`);
    expect(preview.out).toContain("Subject: Easier activation funnel: week of 2026-11-30");
    expect(preview.out).toContain("Week of 2026-11-30: not sent yet");

    const ro = openReadOnly({ dbPath: join(dir, "control-plane.db") });
    await expect(ro.read((q: DbQueries) => q.run("UPDATE users SET active_d7_at = 1"))).rejects.toThrow(/readonly|read-only/i);
    await ro.close();
    expect(files()).toEqual(before.files);
    expect(Buffer.compare(readFileSync(join(dir, "control-plane.db")), before.bytes)).toBe(0);
  });

  const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];
  test.skipIf(!databaseUrl)("Postgres: the same report, in a transaction that refuses writes", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: tmp("easier-funnel-test-") });
    cleanups.push(() => (store.db as PostgresAdapter).close());
    await seed(store);
    const json = await run([...asOf, "--json"], { DATABASE_URL: databaseUrl! });
    expect([json.err, json.code]).toEqual(["", 0]);
    checkReport(JSON.parse(json.out) as FunnelReport);
    const ro = openReadOnly({ databaseUrl, dbPath: "" });
    cleanups.push(() => ro.close());
    await expect(ro.read((q) => q.run("UPDATE users SET active_d7_at = 1"))).rejects.toThrow(/read-only/i);
  });

  test("arguments", () => {
    const now = t("2026-12-10T12:00:00Z");
    const defaults = { weeks: 8, asOf: now, json: false, drilldown: false, emailPreview: false, send: false, force: false };
    expect(parseFunnelArgs([], now)).toEqual(defaults);
    expect(parseFunnelArgs(["--weeks", "12", "--as-of", "2026-12-07T08:00:00Z", "--json", "--drilldown"], now)).toEqual({
      weeks: 12,
      asOf: AS_OF,
      json: true,
      drilldown: true,
      emailPreview: false,
      send: false,
      force: false,
    });
    expect(parseFunnelArgs(["--send", "--force"], now)).toEqual({ ...defaults, send: true, force: true });
    expect(parseFunnelArgs(["--weeks", "0"], now)).toContain("--weeks must be 1 to 52");
    expect(parseFunnelArgs(["--weeks"], now)).toContain("--weeks must be");
    expect(parseFunnelArgs(["--as-of", "soon"], now)).toContain("--as-of must be");
    expect(parseFunnelArgs(["--mail"], now)).toContain("unknown option --mail");
    expect(parseFunnelArgs(["--force"], now)).toContain("--force only goes with --send");
    expect(parseFunnelArgs(["--send", "--email-preview"], now)).toContain("either --send or --email-preview");
  });

  test("--help prints the usage and succeeds", async () => {
    const help = await run(["--help"], { DATABASE_URL: "", EASIER_DEV_DIR: tmp("easier-funnel-test-") });
    expect([help.code, help.err]).toEqual([0, ""]);
    expect(help.out).toContain("Usage: bun scripts/ops/funnel.ts");
    expect(help.out).toContain("--send");
  });
});
