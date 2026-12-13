import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { AwsRequestError } from "./container-runtime.ts";
import { loadContainerSleepMode } from "./container-sleep.ts";
import type { PostgresAdapter } from "./db/adapter.ts";
import { iapRetire, parseIapRetireArgs } from "./ops/iap-retire.ts";
import { containerHarness, type HarnessOptions } from "./testing/fake-ecs.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

// Also on Postgres when EASIER_TEST_DATABASE_URL is set (see store.pg.test.ts): each test starts from an empty schema.
const pgUrl = process.env["EASIER_TEST_DATABASE_URL"];
let databaseUrl: string | undefined;
/** Postgres pools of the current test, closed when it ends (or later tests run out of connections). */
const pools: PostgresAdapter[] = [];

async function harness(options: Partial<Omit<HarnessOptions, "cleanups">> = {}) {
  if (databaseUrl) {
    const admin = new SQL(databaseUrl);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
  }
  const h = await containerHarness({ allowlist: "*", sleep: "shadow", databaseUrl, ...options, cleanups });
  if (databaseUrl) pools.push(h.store.db as PostgresAdapter);
  return h;
}
type Harness = Awaited<ReturnType<typeof harness>>;

const MINUTE = 60_000;
const ARN = (n: number) => `arn:aws:ecs:eu-west-1:123456789012:task/easier-test-env/${String(n).padStart(32, "0")}`;
const DATAPLANE = "http://localhost:4000/v1/dataplane/environments";
const BASE = `${DATAPLANE}/test-env`;

/** An IAP's stream request (which registers it); its status and error. */
async function stream(h: Harness, arn: string | null, env = "test-env", headers: Record<string, string> = {}) {
  const res = await h.handle(
    new Request(`${DATAPLANE}/${env}/stream?oneshot=1`, {
      headers: { ...(arn === null ? {} : { "X-Easier-Iap-Task": arn }), ...headers },
    }),
  );
  const error = res.status === 200 ? null : ((await res.json()) as { error: string }).error;
  // Read to its end (a one-shot stream closes after its snapshot): the snapshot's transaction is over before the test
  // goes on (a next harness drops the schema, which would deadlock with it on Postgres).
  if (res.status === 200) await res.text();
  return { status: res.status, error, retryAfter: res.headers.get("Retry-After") };
}

/** Registers the IAP through its stream request (its task runs in the IAP service, as far as ECS knows). */
async function register(h: Harness, arn: string) {
  if (!h.ecs.iapTasks.has(arn)) h.ecs.iapTasks.set(arn, "RUNNING");
  expect((await stream(h, arn)).status).toBe(200);
}

type Line = {
  ms_since_last_request: number;
  ms_since_last_authenticated_request?: number;
  in_flight: number;
  requests?: Record<string, number>;
  first_request?: { class: string; ms_since: number };
};
const seqs = new Map<string, number>();

async function report(
  h: Harness,
  arn: string,
  apps: Record<string, Line>,
  extra: { seq?: number; bye?: boolean; env?: string } = {},
) {
  const seq = extra.seq ?? (seqs.get(arn) ?? 0) + 1;
  seqs.set(arn, Math.max(seq, seqs.get(arn) ?? 0));
  const res = await h.handle(
    new Request(`${DATAPLANE}/${extra.env ?? "test-env"}/activity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task_arn: arn, seq, bye: extra.bye ?? false, apps }),
    }),
  );
  return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, unknown>) };
}

const idle = (ms: number, inFlight = 0): Line => ({ ms_since_last_request: ms, in_flight: inFlight });

async function sleepStatus(h: Harness) {
  return (await h.status()).runtime.sleep as Record<string, any>;
}

async function shadowRows(h: Harness) {
  const rows = await h.store.db.all<Record<string, unknown>>(
    "SELECT slept_at, woke_at, woke_by, woke_class, idle_window_ms FROM container_sleep_shadow ORDER BY slept_at",
  );
  // BIGINT columns come back as strings on Postgres.
  return rows.map((r) => ({
    slept_at: Number(r["slept_at"]),
    woke_at: Number(r["woke_at"]),
    woke_by: String(r["woke_by"]),
    woke_class: String(r["woke_class"]),
    idle_window_ms: Number(r["idle_window_ms"]),
  }));
}

for (const engine of ["sqlite", "postgres"] as const)
  describe.skipIf(engine === "postgres" && !pgUrl)(`container sleep, rollout step 1 (shadow), ${engine}`, () => {
    afterEach(() => {
      databaseUrl = undefined;
    });
    const it = (name: string, fn: () => Promise<void> | void) =>
      test(name, async () => {
        databaseUrl = engine === "postgres" ? pgUrl : undefined;
        try {
          await fn();
        } finally {
          await Promise.all(pools.splice(0).map((p) => p.close()));
        }
      });

    test("EASIER_CONTAINER_SLEEP accepts disabled (default), shadow and enabled", () => {
      expect(loadContainerSleepMode({})).toBe("disabled");
      expect(loadContainerSleepMode({ EASIER_CONTAINER_SLEEP: "shadow" })).toBe("shadow");
      expect(loadContainerSleepMode({ EASIER_CONTAINER_SLEEP: "enabled" })).toBe("enabled");
      expect(() => loadContainerSleepMode({ EASIER_CONTAINER_SLEEP: "on" })).toThrow(
        /disabled', 'shadow' or 'enabled'/,
      );
    });

    it("IAPs register on their stream; reports need a newer seq, keep request times monotonic, and bye retires", async () => {
      const h = await harness();
      await h.deployLive();
      const other = await h.createApp(h.api, "static-app");
      const arn = ARN(1);
      expect((await report(h, arn, {}, { seq: 1 })).body).toEqual({ error: "not_registered" });

      await register(h, arn);
      const member = (await h.store.iapActivity.member(arn))!;
      expect([member.env_id, member.registered_at, member.last_report_at]).toEqual(["test-env", h.clock.now, 0]);
      const lines = {
        [h.appId]: { ms_since_last_request: 1_000, ms_since_last_authenticated_request: 2_000, in_flight: 1 },
        [other]: idle(0),
        app_unknown: idle(0),
      };
      expect((await report(h, arn, lines, { seq: 5 })).status).toBe(204);
      let row = await h.service();
      expect([row.last_request_at, row.last_authenticated_request_at]).toEqual([
        h.clock.now - 1_000,
        h.clock.now - 2_000,
      ]);
      // Only the environment's container apps are kept.
      expect((await h.store.iapActivity.activity("test-env")).map((a) => [a.app_id, a.in_flight])).toEqual([
        [h.appId, 1],
      ]);

      expect((await report(h, arn, lines, { seq: 5 })).body).toEqual({ error: "stale_seq" });
      h.clock.now += 10_000;
      // An older last request never moves the app's back; the member's lines are replaced.
      expect((await report(h, arn, { [h.appId]: idle(60_000) }, { seq: 6 })).status).toBe(204);
      row = await h.service();
      expect(row.last_request_at).toBe(h.clock.now - 11_000);
      expect((await h.store.iapActivity.activity("test-env"))[0]!.in_flight).toBe(0);

      for (const body of [
        { task_arn: arn },
        { task_arn: "iap-1", seq: 9, apps: {} },
        { task_arn: arn, seq: 9, apps: [] },
      ]) {
        const res = await h.handle(new Request(`${BASE}/activity`, { method: "POST", body: JSON.stringify(body) }));
        expect(res.status).toBe(400);
      }

      expect((await report(h, arn, { [h.appId]: idle(0) }, { seq: 7, bye: true })).status).toBe(204);
      expect((await h.store.iapActivity.member(arn))!.retired_reason).toBe("bye");
      expect(await h.store.iapActivity.activity("test-env")).toEqual([]);
      expect((await h.service()).last_request_at).toBe(h.clock.now);
      expect((await report(h, arn, {}, { seq: 8 })).body).toEqual({ error: "retired" });
      // A retired member doesn't come back.
      await register(h, arn);
      expect((await h.store.iapActivity.members("test-env")).length).toBe(0);
    });

    it("shadow mode: the rule holds, a newer report from every IAP confirms it, nothing stops, and a request after it is recorded", async () => {
      const h = await harness();
      await h.deployLive();
      const sleep = h.runtime.sleep;
      await sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("no_reporters");

      const arn = ARN(2);
      await register(h, arn);
      await report(h, arn, { [h.appId]: idle(0) });
      await sleep.tick();
      let status = await sleepStatus(h);
      expect([status["mode"], status["decision"], status["sleeps_in_s"], status["idle_window_min"]]).toEqual([
        "shadow",
        "recent_request",
        3600,
        60,
      ]);

      h.clock.now += 61 * MINUTE;
      await sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("stale_report");
      await report(h, arn, { [h.appId]: idle(61 * MINUTE) });
      await sleep.tick();
      const checkAt = h.clock.now;
      expect((await h.service()).sleep_check_at).toBe(checkAt);
      // Not without a report received after the first evaluation.
      h.clock.now += 30_000;
      await sleep.tick();
      expect((await sleepStatus(h))["decision"]).toBe("confirming");

      const calls = h.ecs.calls.length;
      h.clock.now += 30_000;
      await report(h, arn, { [h.appId]: idle(62 * MINUTE) });
      await sleep.tick();
      const row = await h.service();
      expect([row.slept_at, row.sleep_check_at, row.state, row.phase]).toEqual([h.clock.now, 0, "running", "steady"]);
      expect(h.ecs.calls.length).toBe(calls);
      expect(h.logs.some((l) => l.includes(`${h.appId}: shadow decision confirming → would_sleep`))).toBe(true);
      status = await sleepStatus(h);
      expect([status["decision"], status["asleep_since"]]).toEqual(["asleep", new Date(row.slept_at).toISOString()]);

      // A request 5 minutes later: the would-be sleep would have cost a cold start.
      h.clock.now += 5 * MINUTE;
      await report(h, arn, { [h.appId]: idle(1_000) });
      await sleep.tick();
      expect(await shadowRows(h)).toEqual([
        {
          slept_at: row.slept_at,
          woke_at: h.clock.now - 1_000,
          woke_by: "request",
          woke_class: "",
          idle_window_ms: 60 * MINUTE,
        },
      ]);
      expect((await h.service()).slept_at).toBe(0);
      expect((await sleepStatus(h))["decision"]).toBe("recent_request");
    });

    it("requests in flight, an op in progress and a silent IAP block sleep", async () => {
      const h = await harness();
      await h.deployLive();
      const sleep = h.runtime.sleep;
      const arn = ARN(3);
      await register(h, arn);
      h.clock.now += 61 * MINUTE;
      // An open WebSocket: its last request is old, but it's still in flight.
      await report(h, arn, { [h.appId]: idle(61 * MINUTE, 1) });
      await sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("in_flight");

      await report(h, arn, { [h.appId]: idle(61 * MINUTE) });
      const silent = ARN(4);
      await register(h, silent);
      h.clock.now += 3 * MINUTE;
      await report(h, arn, { [h.appId]: idle(64 * MINUTE) });
      await sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("stale_report");

      const { body } = await h.deploy();
      h.builder.finish(body["release"].id, "SUCCEEDED");
      await h.reconcile();
      expect((await h.service()).phase).not.toBe("steady");
      await sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("op_in_progress");
    });

    it("a silent IAP is retired only when ECS reports its task STOPPED or MISSING; failed lookups are inconclusive", async () => {
      const h = await harness();
      await h.deployLive();
      const sleep = h.runtime.sleep;
      const [live, silent, gone] = [ARN(5), ARN(6), ARN(7)];
      for (const arn of [live, silent, gone]) await register(h, arn);
      h.ecs.iapTasks.delete(gone);
      h.ecs.describedTasks.length = 0; // the registrations' lookups
      h.clock.now += 61 * MINUTE;
      await report(h, live, { [h.appId]: idle(61 * MINUTE) });
      h.ecs.describeTasksError = new AwsRequestError("ThrottlingException: Rate exceeded", 400, "ThrottlingException");
      await sleep.tick();
      await sleep.tick(); // checked at most once a minute
      expect(h.ecs.describedTasks.sort()).toEqual([gone, silent].sort());
      expect((await h.store.iapActivity.members("test-env")).length).toBe(3);
      expect((await h.service()).sleep_blocked_by).toBe("stale_report");
      expect(h.logs.filter((l) => l.includes("ECS lookup failed")).length).toBe(2);

      h.ecs.describeTasksError = null;
      h.clock.now += MINUTE;
      await report(h, live, { [h.appId]: idle(62 * MINUTE) });
      await sleep.tick();
      // The one ECS no longer knows is retired; the one still running keeps blocking.
      expect((await h.store.iapActivity.members("test-env")).map((m) => m.task_arn).sort()).toEqual(
        [live, silent].sort(),
      );
      expect((await h.store.iapActivity.member(gone))!.retired_reason).toBe("ECS no longer knows its task");
      expect((await h.service()).sleep_blocked_by).toBe("stale_report");

      h.ecs.iapTasks.set(silent, "STOPPED");
      h.clock.now += MINUTE;
      await report(h, live, { [h.appId]: idle(63 * MINUTE) });
      await sleep.tick();
      expect((await h.store.iapActivity.member(silent))!.retired_reason).toBe("ECS reports its task STOPPED");
      expect((await sleepStatus(h))["decision"]).toBe("confirming");
    });

    it("a deploy of a (would-be) sleeping app wakes it with the 10-minute window, until a request", async () => {
      const h = await harness();
      await h.deployLive();
      const sleep = h.runtime.sleep;
      const arn = ARN(8);
      await register(h, arn);
      h.clock.now += 61 * MINUTE;
      await report(h, arn, { [h.appId]: idle(61 * MINUTE) });
      await sleep.tick();
      h.clock.now += 30_000;
      await report(h, arn, {});
      await sleep.tick();
      const slept = (await h.service()).slept_at;
      expect(slept).toBe(h.clock.now);

      await h.deployLive();
      await report(h, arn, {});
      await sleep.tick();
      const row = await h.service();
      expect([row.slept_at, row.short_idle_since]).toEqual([0, row.phase_started_at]);
      expect((await shadowRows(h))[0]).toMatchObject({ slept_at: slept, woke_by: "op:deploy" });
      let status = await sleepStatus(h);
      expect([status["idle_window_min"], status["decision"]]).toEqual([10, "recent_request"]);

      h.clock.now += MINUTE;
      await report(h, arn, {
        [h.appId]: { ms_since_last_request: 0, ms_since_last_authenticated_request: 0, in_flight: 0 },
      });
      await sleep.tick();
      status = await sleepStatus(h);
      expect([status["idle_window_min"], (await h.service()).short_idle_since]).toEqual([60, 0]);
    });

    it("a failed app is eligible after the idle window since its last state change", async () => {
      const h = await harness();
      await h.deployLive();
      await h.store.containerServices.patch(h.store.db, h.appId, { phase: "failed", phase_started_at: h.clock.now });
      const arn = ARN(9);
      await register(h, arn);
      await report(h, arn, {});
      await h.runtime.sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("recent_request");
      h.clock.now += 60 * MINUTE;
      await report(h, arn, {});
      await h.runtime.sleep.tick();
      expect((await sleepStatus(h))["decision"]).toBe("confirming");
    });

    it("disabled: no membership; reports are acknowledged and dropped; nothing is evaluated or shown", async () => {
      const h = await harness({ sleep: "disabled" });
      await h.deployLive();
      const arn = ARN(10);
      h.ecs.describeTasksError = new Error("must not be called");
      expect((await stream(h, arn)).status).toBe(200);
      expect(await h.store.iapActivity.member(arn)).toBeNull();
      expect((await report(h, arn, { [h.appId]: idle(0) })).status).toBe(204);
      expect([(await h.service()).last_request_at, h.ecs.describedTasks]).toEqual([0, []]);
      await h.runtime.sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("");
      expect((await h.status()).runtime.sleep).toBeNull();
    });

    // Council round on 8fd690a (GPT, reproduced): the shared data-plane token doesn't say which environment.
    it("registration is verified: the environment's account and cluster, an IAP task ECS describes, else no member", async () => {
      const h = await harness();
      await h.deployLive();
      const arn = ARN(11);
      h.ecs.iapTasks.set(arn, "RUNNING");
      // Another environment's path: refused, and no membership write anywhere.
      expect(await stream(h, arn, "wrong-env")).toMatchObject({ status: 403, error: "iap_task_rejected" });
      expect(await h.store.iapActivity.member(arn)).toBeNull();
      const otherAccount = arn.replace("123456789012", "210987654321");
      const otherCluster = arn.replace("task/easier-test-env/", "task/easier-other/");
      h.ecs.iapTasks.set(otherAccount, "RUNNING");
      expect((await stream(h, otherAccount)).status).toBe(403);
      expect((await stream(h, otherCluster)).status).toBe(403);
      // An app's task (the app-task IAM statement lets the CP describe it) or a stopped IAP task: not an IAP member.
      const appTask = ARN(12);
      h.ecs.iapTasks.set(appTask, "RUNNING");
      h.ecs.iapTaskGroups.set(appTask, "service:easier-test-env-app-a1b2c3");
      expect((await stream(h, appTask)).status).toBe(403);
      const stopped = ARN(13);
      h.ecs.iapTasks.set(stopped, "STOPPED");
      expect((await stream(h, stopped)).status).toBe(403);
      expect((await stream(h, ARN(14))).status).toBe(403); // MISSING
      // A conclusive lookup that it's an IAP task: a verified member.
      expect((await stream(h, arn)).status).toBe(200);
      expect((await h.store.iapActivity.members("test-env")).map((m) => [m.task_arn, m.verified])).toEqual([[arn, 1]]);

      // Reports and bye under another environment's path don't touch the member.
      expect((await report(h, arn, { [h.appId]: idle(0) }, { env: "wrong-env" })).body).toEqual({
        error: "not_registered",
      });
      expect((await report(h, arn, {}, { env: "wrong-env", bye: true })).body).toEqual({ error: "not_registered" });
      const member = (await h.store.iapActivity.member(arn))!;
      expect([member.env_id, member.retired_at, member.last_report_at]).toEqual(["test-env", 0, 0]);
    });

    // Serving never depends on AWS answering: an inconclusive lookup streams, and the member is unverified.
    it("an inconclusive lookup still serves the stream; the unverified member blocks sleep until a later check verifies it", async () => {
      const h = await harness();
      await h.deployLive();
      const arn = ARN(23);
      h.ecs.iapTasks.set(arn, "RUNNING");
      h.ecs.describeTasksError = new AwsRequestError(
        "AccessDeniedException: not authorized",
        400,
        "AccessDeniedException",
      );
      expect((await stream(h, arn)).status).toBe(200);
      let member = (await h.store.iapActivity.member(arn))!;
      expect([member.verified, member.verify_error]).toEqual([0, "AccessDeniedException: not authorized"]);
      h.clock.now += 61 * MINUTE;
      await report(h, arn, { [h.appId]: idle(61 * MINUTE) });
      await h.runtime.sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("unverified_member");
      expect((await sleepStatus(h))["blocked_by"]).toBe("unverified_member");

      // Re-checked in the background, at most once a minute, until verified.
      h.ecs.describedTasks.length = 0;
      h.ecs.describeTasksError = null;
      h.clock.now += 30_000;
      await h.runtime.sleep.tick();
      expect([h.ecs.describedTasks.length, (await h.store.iapActivity.member(arn))!.verified]).toEqual([0, 0]);
      h.clock.now += 31_000;
      await report(h, arn, { [h.appId]: idle(62 * MINUTE) });
      await h.runtime.sleep.tick();
      member = (await h.store.iapActivity.member(arn))!;
      expect([h.ecs.describedTasks, member.verified, member.verify_error]).toEqual([[arn], 1, ""]);
      expect(h.logs.some((l) => l.includes("verified (a running task of the IAP service)"))).toBe(true);
      expect((await sleepStatus(h))["decision"]).toBe("confirming");
    });

    it("an unverified member that ECS later shows isn't an IAP task of the environment is retired", async () => {
      const h = await harness();
      const arn = ARN(24);
      h.ecs.iapTasks.set(arn, "RUNNING");
      h.ecs.describeTasksError = new AwsRequestError("ThrottlingException: Rate exceeded", 400, "ThrottlingException");
      expect((await stream(h, arn)).status).toBe(200);
      h.ecs.describeTasksError = null;
      h.ecs.iapTaskGroups.set(arn, "service:easier-test-env-app-a1b2c3");
      h.clock.now += MINUTE;
      await h.runtime.sleep.tick();
      expect((await h.store.iapActivity.member(arn))!.retired_reason).toBe(
        "its task belongs to service:easier-test-env-app-a1b2c3, not the IAP service",
      );
      // And conclusively not an IAP task at registration: refused (403), whatever the lookups did before.
      expect((await stream(h, ARN(25))).status).toBe(403);
    });

    it("in production an IAP must say which task it is (400 otherwise); development streams without", async () => {
      const h = await harness();
      expect((await stream(h, null)).status).toBe(200);
      const off = await harness({ sleep: "disabled" });
      const saved = {
        env: process.env["NODE_ENV"],
        token: process.env["EASIER_DATAPLANE_TOKEN"],
        legacyEnv: process.env["EASIER_LEGACY_DATAPLANE_ENV"],
      };
      const token = "t".repeat(40);
      process.env["NODE_ENV"] = "production";
      process.env["EASIER_DATAPLANE_TOKEN"] = token;
      process.env["EASIER_LEGACY_DATAPLANE_ENV"] = "test-env";
      try {
        const auth = { Authorization: `Bearer ${token}` };
        expect(await stream(h, null, "test-env", auth)).toMatchObject({ status: 400, error: "iap_task_required" });
        expect(await stream(h, "iap-1", "test-env", auth)).toMatchObject({ status: 400, error: "invalid_iap_task" });
        h.ecs.iapTasks.set(ARN(15), "RUNNING");
        expect((await stream(h, ARN(15), "test-env", auth)).status).toBe(200);
        // Council round on fa9095d (Sonnet): with sleep disabled (the escape hatch) the stream keeps its old
        // contract, so an IAP without the header (a rolled-back image) still gets its routes.
        expect((await stream(off, null, "test-env", auth)).status).toBe(200);
        expect((await stream(off, "iap-1", "test-env", auth)).status).toBe(200);
        // The token is test-env's: another environment's stream is refused before any task check.
        expect(await stream(off, ARN(15), "wrong-env", auth)).toMatchObject({
          status: 403,
          error: "dataplane_env_mismatch",
        });
      } finally {
        for (const [key, value] of [
          ["NODE_ENV", saved.env],
          ["EASIER_DATAPLANE_TOKEN", saved.token],
          ["EASIER_LEGACY_DATAPLANE_ENV", saved.legacyEnv],
        ] as const) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    // Council round on 8fd690a (GPT): a bye proves nothing while requests are still in flight.
    it("a bye with requests in flight keeps the member until ECS reports its task STOPPED", async () => {
      const h = await harness();
      await h.deployLive();
      const arn = ARN(16);
      await register(h, arn);
      h.clock.now += 61 * MINUTE;
      expect((await report(h, arn, { [h.appId]: idle(0, 1) }, { bye: true })).status).toBe(204);
      let member = (await h.store.iapActivity.member(arn))!;
      expect([member.retired_at, member.bye_at]).toEqual([0, h.clock.now]);
      await h.runtime.sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("in_flight");
      // Silent since: kept while its task still runs, retired once ECS reports it STOPPED.
      h.clock.now += 3 * MINUTE;
      await h.runtime.sleep.tick();
      expect((await h.store.iapActivity.member(arn))!.retired_at).toBe(0);
      h.ecs.iapTasks.set(arn, "STOPPED");
      h.clock.now += MINUTE;
      await h.runtime.sleep.tick();
      member = (await h.store.iapActivity.member(arn))!;
      expect(member.retired_reason).toBe("ECS reports its task STOPPED");
      expect((await h.service()).sleep_blocked_by).toBe("no_reporters");

      const drained = ARN(17);
      await register(h, drained);
      expect((await report(h, drained, { [h.appId]: idle(0) }, { bye: true })).status).toBe(204);
      expect((await h.store.iapActivity.member(drained))!.retired_reason).toBe("bye");
    });

    it("reports from a retired member are refused, logged loudly and counted", async () => {
      const h = await harness();
      await h.deployLive();
      const arn = ARN(18);
      await register(h, arn);
      await report(h, arn, {}, { bye: true });
      const warn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
      try {
        expect((await report(h, arn, { [h.appId]: idle(0) })).body).toEqual({ error: "retired" });
        expect((await report(h, arn, { [h.appId]: idle(0) })).body).toEqual({ error: "retired" });
      } finally {
        console.warn = warn;
      }
      expect(
        warnings.filter((w) => w.includes(`retired IAP ${arn} (environment test-env) still reports`)),
      ).toHaveLength(2);
      const member = (await h.store.iapActivity.member(arn))!;
      expect([member.retired_reports, member.last_retired_report_at]).toEqual([2, h.clock.now]);
      expect((await h.service()).last_request_at).toBe(0);
    });

    it("request classes are stored per report, and the class of the request ending a would-be sleep is recorded", async () => {
      const h = await harness();
      await h.deployLive();
      const arn = ARN(19);
      await register(h, arn);
      h.clock.now += 61 * MINUTE;
      await report(h, arn, { [h.appId]: idle(61 * MINUTE) });
      await h.runtime.sleep.tick();
      h.clock.now += 30_000;
      await report(h, arn, {});
      await h.runtime.sleep.tick();
      expect((await h.service()).slept_at).toBe(h.clock.now);

      h.clock.now += 2 * MINUTE;
      const line = {
        ms_since_last_request: 1_000,
        ms_since_last_authenticated_request: 1_000,
        in_flight: 0,
        requests: { webhook: 1, browser: 2 },
        first_request: { class: "webhook", ms_since: 50_000 },
      };
      expect((await report(h, arn, { [h.appId]: line })).status).toBe(204);
      const stored = (await h.store.iapActivity.activity("test-env"))[0]!;
      expect([
        stored.requests_browser,
        stored.requests_api,
        stored.requests_webhook,
        stored.requests_cron,
        stored.first_request_at,
        stored.first_request_class,
      ]).toEqual([2, 0, 1, 0, h.clock.now - 50_000, "webhook"]);
      await h.runtime.sleep.tick();
      expect(await shadowRows(h)).toMatchObject([{ woke_by: "authenticated_request", woke_class: "webhook" }]);

      const bad = { ...line, requests: { robots: 1 } };
      expect((await report(h, arn, { [h.appId]: bad })).status).toBe(400);
    });

    it("only retired members are pruned (a day after); silent ones never are", async () => {
      const h = await harness();
      const [silent, retired] = [ARN(20), ARN(21)];
      await register(h, silent);
      await register(h, retired);
      await report(h, retired, {}, { bye: true });
      h.clock.now += 8 * 24 * 60 * MINUTE;
      await h.store.iapActivity.prune(h.clock.now);
      expect(await h.store.iapActivity.member(retired)).toBeNull();
      expect((await h.store.iapActivity.member(silent))!.retired_at).toBe(0);
    });

    it("iap-retire: an operator retires a ghost member (not a live one), audited", async () => {
      const h = await harness();
      const arn = ARN(22);
      await register(h, arn);
      await report(h, arn, {});
      expect(typeof parseIapRetireArgs(["--task", arn, "--retire", "--operator", "ops@acme.com"])).toBe("string");
      const args = parseIapRetireArgs(["--task", arn, "--retire", "--operator", "ops@acme.com", "--reason", "gone"]);
      if (typeof args === "string") throw new Error(args);
      expect(await iapRetire(h.store, args, h.clock.now + 60_000)).toMatchObject({ ok: false });
      const done = await iapRetire(h.store, args, h.clock.now + 3 * MINUTE);
      expect(done.ok).toBe(true);
      expect((await h.store.iapActivity.member(arn))!.retired_reason).toBe("operator ops@acme.com: gone");
      const audit = await h.store.db.all<{ app_id: string; event_type: string; actor_email: string }>(
        "SELECT app_id, event_type, actor_email FROM audit_events WHERE event_type = 'iap.member.retired'",
      );
      expect(audit).toEqual([
        { app_id: "env:test-env", event_type: "iap.member.retired", actor_email: "ops@acme.com" },
      ]);
    });
  });
