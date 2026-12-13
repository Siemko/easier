import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DbQueries, PostgresAdapter } from "./db/adapter.ts";
import { openReadOnly } from "./db/read-only.ts";
import type { Email } from "./mailer.ts";
import { computeFunnel, durationStats, formatFunnel, percentile, weekStart, type FunnelReport, type Tally } from "./funnel.ts";
import { WeeklyFunnelEmail, weeklyFunnelEmail } from "./funnel-email.ts";
import { parseFunnelArgs } from "./ops/funnel.ts";
import { createControlPlaneHandler } from "./server.ts";
import { SMOKE_EMAIL } from "./smoke-account.ts";
import { IapSseHub } from "./sse.ts";
import { VIEWER_FIRST_VISIT } from "./store/activation.ts";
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
  const SHARE = "app.share.updated";

  const alice = await user("alice@acme.com", "2026-11-09T10:00:00Z", t("2026-11-16T10:00:00Z"));
  const a1 = await app(alice, "alice-one");
  await release(a1, alice, "2026-11-09T10:10:00Z", "2026-11-09T10:10:20Z", "dashboard");
  await release(a1, alice, "2026-11-12T10:00:00Z", "2026-11-12T10:00:10Z", "cli"); // not the first: no effect
  await audit(a1, alice.email, SHARE, "2026-11-09T10:10:50Z", { visibility: "public" });
  await audit(a1, "system", VIEWER_FIRST_VISIT, "2026-11-10T09:00:00Z");
  await audit(a1, "system", VIEWER_FIRST_VISIT, "2026-11-10T09:00:01Z"); // a second task's duplicate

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
    await audit(id, "system", VIEWER_FIRST_VISIT, "2026-11-09T12:00:00Z");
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
    expect(text).toMatch(/2026-11-09\s+2\s+2 \(100%\)\s+2 \(100%\)\s+1 \(50%\)\s+1\/2 \(50%\)/);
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
    const count = async (sql: string, from: string, to: string) =>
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
             SELECT a.owner_user_id, MIN(e.created_at) AS first_visit
             FROM audit_events e JOIN apps a ON a.id = e.app_id JOIN users u ON u.id = a.owner_user_id
             WHERE e.event_type = 'app.viewer.first_visit'
               AND u.email NOT IN ${excluded} AND u.email NOT IN (SELECT email FROM service_accounts)
             GROUP BY a.owner_user_id
           ) f WHERE first_visit >= ? AND first_visit < ?`,
          from,
          to,
        ),
      ).toBe(w.viewerVisited);
    }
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

  test("an app's first IAP sign-in by someone other than its owner is recorded once, without who it was", async () => {
    const { store, handle } = await harness();
    process.env["EASIER_OPERATOR_EMAILS"] = OPERATOR;
    cleanups.push(() => delete process.env["EASIER_OPERATOR_EMAILS"]);
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "visited");
    await store.apps.updateSharing(app.id, alice, { visibility: "public" });
    const visit = async (email: string) => {
      const user = await store.users.upsert(email);
      const code = await store.sessions.createAuthCode(app.id, user.id, user.session_ver);
      const res = await handle(
        new Request("http://localhost:4000/v1/auth/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, app_id: app.id }),
        }),
      );
      expect(res.status).toBe(200);
    };
    const events = () =>
      store.db.all<{ actor_email: string; metadata_json: string }>(
        "SELECT actor_email, metadata_json FROM audit_events WHERE event_type = ?",
        VIEWER_FIRST_VISIT,
      );
    await visit("alice@acme.com"); // the owner
    await visit(OPERATOR); // support
    expect(await events()).toEqual([]);
    await visit("bob@acme.com");
    await visit("carol@acme.com");
    expect(await events()).toEqual([{ actor_email: "system", metadata_json: "{}" }]);
  });

  test("day-7 activity: an authenticated request or an app sign-in inside [sign-up + 7 d, sign-up + 14 d) only", async () => {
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
    const first = await activeAt(cases[1][0]);
    await store.activation.noteAppVisit((await store.apps.createOrGet(cases[1][0], "x")).app, cases[1][0], { operator: false });
    expect(await activeAt(cases[1][0])).toBe(first); // written once

    const viewer = await user("viewer@acme.com", 10 * D);
    await store.activation.noteAppVisit((await store.apps.createOrGet(cases[0][0], "y")).app, viewer, { operator: false });
    expect(await activeAt(viewer)).toBeGreaterThan(0);
  });
});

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

  async function twoTasks(open: () => Promise<ControlPlaneStore>) {
    const stores = [await open(), await open()];
    await seed(stores[0]!);
    const sent: Email[] = [];
    let clock = MONDAY_9;
    let failNext = false;
    const tasks = stores.map(
      (s) =>
        new WeeklyFunnelEmail(s.db, {
          now: () => clock,
          operators: () => OPERATORS,
          retryMs: H,
          send: async (email) => {
            if (failNext) {
              failNext = false;
              throw new Error("SES throttled");
            }
            await Bun.sleep(5);
            sent.push(email);
          },
        }),
    );
    return {
      stores,
      sent,
      tasks,
      setClock: (at: number) => (clock = at),
      failNextSend: () => (failNext = true),
    };
  }

  async function checkSingleton(h: Awaited<ReturnType<typeof twoTasks>>) {
    const { tasks, sent, setClock } = h;
    setClock(t("2026-12-07T06:59:59Z"));
    expect(await Promise.all(tasks.map((x) => x.tick()))).toEqual(["not_due", "not_due"]);

    setClock(MONDAY_9);
    const outcomes = await Promise.all(tasks.map((x) => x.tick()));
    expect(outcomes.sort()).toEqual(["sent", "taken"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([OPERATOR]);
    expect(sent[0]!.subject).toBe("Easier activation funnel: week of 2026-11-30");
    expect(sent[0]!.text).toMatch(/Sign-ups\s+1\s+0\s+\+1/);
    expect(sent[0]!.text).toMatch(/Active on day 7\s+1\/2 \(50%\)\s+1\/2 \(50%\)/);
    expect(sent[0]!.text).not.toContain("@acme.com");
    expect(sent[0]!.html).toContain("<table");

    // Later that week (any task): already sent.
    setClock(MONDAY_9 + 3 * D);
    expect(await Promise.all(tasks.map((x) => x.tick()))).toEqual(["taken", "taken"]);

    // The next week: a failed send is retried after the delay, by whichever task comes first, once.
    setClock(MONDAY_9 + 7 * D);
    h.failNextSend();
    expect(await tasks[0]!.tick()).toBe("failed");
    expect(await tasks[1]!.tick()).toBe("taken");
    setClock(MONDAY_9 + 7 * D + H);
    expect((await Promise.all(tasks.map((x) => x.tick()))).sort()).toEqual(["sent", "taken"]);
    expect(sent.map((e) => e.subject)).toEqual([
      "Easier activation funnel: week of 2026-11-30",
      "Easier activation funnel: week of 2026-12-07",
    ]);
  }

  test("SQLite: two control-plane tasks on one database send one email per week", async () => {
    const dir = tmp("easier-funnel-test-");
    const h = await twoTasks(() =>
      ControlPlaneStore.open({ dbPath: join(dir, "control-plane.db"), storageDir: join(dir, "storage") }),
    );
    await checkSingleton(h);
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
    expect(parseFunnelArgs([], now)).toEqual({ weeks: 8, asOf: now, json: false, drilldown: false, emailPreview: false });
    expect(parseFunnelArgs(["--weeks", "12", "--as-of", "2026-12-07T08:00:00Z", "--json", "--drilldown"], now)).toEqual({
      weeks: 12,
      asOf: AS_OF,
      json: true,
      drilldown: true,
      emailPreview: false,
    });
    expect(parseFunnelArgs(["--weeks", "0"], now)).toContain("--weeks must be 1 to 52");
    expect(parseFunnelArgs(["--weeks"], now)).toContain("--weeks must be");
    expect(parseFunnelArgs(["--as-of", "soon"], now)).toContain("--as-of must be");
    expect(parseFunnelArgs(["--send"], now)).toContain("unknown option --send");
  });
});
