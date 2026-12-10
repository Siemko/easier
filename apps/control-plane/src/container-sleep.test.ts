import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { AwsRequestError } from "./container-runtime.ts";
import { loadContainerSleepMode } from "./container-sleep.ts";
import type { PostgresAdapter } from "./db/adapter.ts";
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
const BASE = "http://localhost:4000/v1/dataplane/environments/test-env";

/** The IAP's stream request, which registers it (its task runs, as far as ECS knows). */
async function register(h: Harness, arn: string) {
  if (!h.ecs.iapTasks.has(arn)) h.ecs.iapTasks.set(arn, "RUNNING");
  const res = await h.handle(new Request(`${BASE}/stream?oneshot=1`, { headers: { "X-Easier-Iap-Task": arn } }));
  expect(res.status).toBe(200);
  await res.body?.cancel();
}

type Line = { ms_since_last_request: number; ms_since_last_authenticated_request?: number; in_flight: number };
const seqs = new Map<string, number>();

async function report(
  h: Harness,
  arn: string,
  apps: Record<string, Line>,
  extra: { seq?: number; bye?: boolean } = {},
) {
  const seq = extra.seq ?? (seqs.get(arn) ?? 0) + 1;
  seqs.set(arn, Math.max(seq, seqs.get(arn) ?? 0));
  const res = await h.handle(
    new Request(`${BASE}/activity`, {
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
    "SELECT slept_at, woke_at, woke_by, idle_window_ms FROM container_sleep_shadow ORDER BY slept_at",
  );
  // BIGINT columns come back as strings on Postgres.
  return rows.map((r) => ({
    slept_at: Number(r["slept_at"]),
    woke_at: Number(r["woke_at"]),
    woke_by: String(r["woke_by"]),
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

    it("EASIER_CONTAINER_SLEEP accepts disabled (default) and shadow only", () => {
      expect(loadContainerSleepMode({})).toBe("disabled");
      expect(loadContainerSleepMode({ EASIER_CONTAINER_SLEEP: "shadow" })).toBe("shadow");
      expect(() => loadContainerSleepMode({ EASIER_CONTAINER_SLEEP: "enabled" })).toThrow(/later step/);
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
        { slept_at: row.slept_at, woke_at: h.clock.now - 1_000, woke_by: "request", idle_window_ms: 60 * MINUTE },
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

    it("disabled: reports are still accepted, but nothing is evaluated or shown", async () => {
      const h = await harness({ sleep: "disabled" });
      await h.deployLive();
      const arn = ARN(10);
      await register(h, arn);
      expect((await report(h, arn, { [h.appId]: idle(0) })).status).toBe(204);
      await h.runtime.sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("");
      expect((await h.status()).runtime.sleep).toBeNull();
    });
  });
