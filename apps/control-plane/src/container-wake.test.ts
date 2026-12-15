import { afterEach, describe, expect, test as testOn } from "bun:test";
import { SQL } from "bun";
import { AwsRequestError, SLEEP_ROUTE_GRACE_MS } from "./container-runtime.ts";
import { sleepAllowlist } from "./container-sleep.ts";
import { ANONYMOUS_WAKE_LIMITS } from "./container-wake.ts";
import { containerWake, parseContainerWakeArgs } from "./ops/container-wake.ts";
import type { PostgresAdapter } from "./db/adapter.ts";
import { scheduleNameFor } from "./cron-rules.ts";
import { CronScheduler } from "./cron-scheduler.ts";
import { appOrigin, cronRunnerDeps } from "./http/context.ts";
import { containerHarness, type HarnessOptions } from "./testing/fake-ecs.ts";
import { FakeScheduler } from "./testing/fake-scheduler.ts";
import { STUCK_WAKE_AFTER_MS } from "./wake-metrics.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

// Also on Postgres when EASIER_TEST_DATABASE_URL is set: each test starts from an empty schema, and closes its pools.
const pgUrl = process.env["EASIER_TEST_DATABASE_URL"];
let databaseUrl: string | undefined;
const pools: PostgresAdapter[] = [];

async function harness(options: Partial<Omit<HarnessOptions, "cleanups">> = {}) {
  if (databaseUrl) {
    const admin = new SQL(databaseUrl);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
  }
  const h = await containerHarness({ allowlist: "*", sleep: "enabled", databaseUrl, ...options, cleanups });
  if (databaseUrl) pools.push(h.store.db as PostgresAdapter);
  return h;
}
type Harness = Awaited<ReturnType<typeof harness>>;

/** Free keeps no app always on (`always_on_apps` 0): the always-on tests run on Pro (1). */
async function onPro(h: Harness) {
  await h.store.quotas.setPlan((await h.alice()).id, "pro", "ops@easier.test", "always on");
}

const MINUTE = 60_000;
const IAP = "arn:aws:ecs:eu-west-1:123456789012:task/easier-test-env/0000000000000000000000000000iap1";
const DATAPLANE = "http://localhost:4000/v1/dataplane/environments/test-env";
const seqs = new Map<string, number>();

/** The IAP registers (its stream request) and runs, as far as ECS knows. */
async function registerIap(h: Harness, arn = IAP) {
  h.ecs.iapTasks.set(arn, "RUNNING");
  const res = await h.handle(new Request(`${DATAPLANE}/stream?oneshot=1`, { headers: { "X-Easier-Iap-Task": arn } }));
  expect(res.status).toBe(200);
  // Read to its end (a one-shot stream closes after its snapshot): its snapshot transaction is over before the test
  // goes on (a schema reset would deadlock with it on Postgres).
  await res.text();
}

/** An activity report: `apps` maps app id → ms since its last request. */
async function report(h: Harness, apps: Record<string, number>, arn = IAP) {
  const seq = (seqs.get(arn) ?? 0) + 1;
  seqs.set(arn, seq);
  const lines = Object.fromEntries(
    Object.entries(apps).map(([id, ms]) => [id, { ms_since_last_request: ms, in_flight: 0 }]),
  );
  const res = await h.handle(
    new Request(`${DATAPLANE}/activity`, {
      method: "POST",
      body: JSON.stringify({ task_arn: arn, seq, bye: false, wake: 1, apps: lines }),
    }),
  );
  expect(res.status).toBe(204);
}

/** Puts the (steady, idle) app to sleep through the evaluator: the rule holds, a newer report confirms it. */
async function confirmSleep(h: Harness, id = h.appId) {
  h.clock.now += 61 * MINUTE;
  await report(h, { [id]: 61 * MINUTE });
  await h.runtime.sleep.tick();
  h.clock.now += 30_000;
  await report(h, {});
  await h.runtime.sleep.tick();
}

/** A deployed app, put to sleep and stopped (capacity released). */
async function asleep(h: Harness) {
  const release = await h.deployLive();
  await registerIap(h);
  await confirmSleep(h);
  expect((await h.service()).state).toBe("asleep");
  h.clock.now += SLEEP_ROUTE_GRACE_MS;
  await h.settle();
  await h.afterGrace();
  return release;
}

/**
 * Waits until the sleeping app's wake is queued: a Run Now or a scheduled cron asks for it from inside its own
 * request, after auth and database work of unknown length. `h.settle()` returns at once while nothing is queued, and
 * nothing else drives the reconciler: settling before the wake exists would leave the caller waiting for its deadline.
 */
async function untilWakeQueued(h: Harness, id = h.appId) {
  for (;;) {
    const row = await h.service(id);
    if (row.next_op_kind || row.state !== "asleep") return;
    await Bun.sleep(2);
  }
}

/** The IAP's wake call. */
async function wake(h: Harness, body: Record<string, unknown> = {}, id = h.appId) {
  const res = await h.handle(
    new Request(`${DATAPLANE}/apps/${id}/wake`, {
      method: "POST",
      body: JSON.stringify({ trigger: "request", anonymous: false, client: "", ...body }),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function audits(h: Harness, type: string) {
  return h.store.db.all<{ message: string; metadata_json: string }>(
    "SELECT message, metadata_json FROM audit_events WHERE event_type = ? ORDER BY created_at",
    type,
  );
}

/** The runtime's EMF lines for one event (wake-metrics.ts). */
function wakeMetrics(h: Harness, event: "app.woke" | "app.wake_failed" | "stuck_wakes") {
  return h.metrics.map((l) => JSON.parse(l) as Record<string, any>).filter((m) => m["event"] === event);
}

/** The outcome lines (everything but the StuckWakes gauge). */
function outcomeMetrics(h: Harness) {
  return h.metrics.map((l) => JSON.parse(l) as Record<string, any>).filter((m) => m["event"] !== "stuck_wakes");
}

/** Exactly one metric line per app.woke / app.wake_failed audit event. */
async function expectOneMetricPerOutcome(h: Harness) {
  expect(wakeMetrics(h, "app.woke")).toHaveLength((await audits(h, "app.woke")).length);
  expect(wakeMetrics(h, "app.wake_failed")).toHaveLength((await audits(h, "app.wake_failed")).length);
  expect(outcomeMetrics(h)).toHaveLength(wakeMetrics(h, "app.woke").length + wakeMetrics(h, "app.wake_failed").length);
}

/** The latest StuckWakes gauge: [count, listed app ids]. */
function stuckGauge(h: Harness) {
  const last = wakeMetrics(h, "stuck_wakes").at(-1)!;
  return [last["StuckWakes"], last["app_ids"]];
}

for (const engine of ["sqlite", "postgres"] as const)
  describe.skipIf(engine === "postgres" && !pgUrl)(`sleep and wake (item 4b.2 steps 2–4), ${engine}`, () => {
    // The tests move no real time (the harness's clock is theirs; Run Now polls every few ms): what they spend is
    // database work. On Postgres each harness migrates a fresh schema (~1 s idle, several times that on a loaded
    // machine) and some tests build one per case, so the default 5 s is a race against load; SQLite needs nothing.
    const timeoutMs = engine === "postgres" ? 60_000 : undefined;
    const test = (name: string, fn: () => Promise<void>) =>
      testOn(
        name,
        async () => {
          databaseUrl = engine === "postgres" ? pgUrl : undefined;
          try {
            await fn();
          } finally {
            databaseUrl = undefined;
            await Promise.all(pools.splice(0).map((p) => p.close()));
          }
        },
        timeoutMs,
      );

    test("a confirmed idle app sleeps: route asleep + sleep op in one transaction; the stop waits 5 s; slot released", async () => {
      const h = await harness();
      await h.deployLive();
      const name = await h.serviceName();
      await registerIap(h);
      await confirmSleep(h);
      let row = await h.service();
      expect([row.state, row.op_kind, row.phase, row.desired_count, row.slept_at]).toEqual([
        "asleep",
        "sleep",
        "stopping",
        0,
        h.clock.now,
      ]);
      expect((await h.route()).container_state).toBe("asleep");
      expect((await h.outbox()).at(-1)).toMatchObject({ type: "route.upsert", route: { container_state: "asleep" } });
      expect(await audits(h, "app.slept")).toHaveLength(1);

      // Not stopped before the IAPs had the route for SLEEP_ROUTE_GRACE_MS, even on an early pass (any queue change
      // makes the next pass immediate).
      const calls = h.ecs.calls.length;
      await h.store.db.run("UPDATE container_services SET retry_at = 0 WHERE app_id = ?", h.appId);
      await h.reconcile();
      expect(h.ecs.calls.slice(calls)).toEqual([]);
      h.clock.now += SLEEP_ROUTE_GRACE_MS;
      await h.reconcile();
      expect(h.ecs.calls.slice(calls)).toEqual([`UpdateService ${name} desired=0`]);
      row = await h.settle();
      // The slot goes at the first clean idle check (the reservation is long past its grace).
      expect([row.phase, row.state, row.capacity_reserved]).toEqual(["idle", "asleep", 0]);
      expect((await h.status()).runtime.sleep.decision).toBe("asleep");
    });

    test("a request wakes it: the serving revision is reused (no registration), waking → running, app.woke recorded", async () => {
      const h = await harness();
      await asleep(h);
      const registered = h.ecs.calls.filter((c) => c.startsWith("Register")).length;
      const token = (await h.route()).serving_token;
      const answer = await wake(h);
      expect(answer).toEqual({ status: 200, body: { state: "starting" } });
      let row = await h.service();
      expect([row.next_op_kind, row.capacity_reserved, row.last_request_at]).toEqual(["wake", 1, h.clock.now]);
      // Coalesced: asked again while it starts.
      expect((await wake(h)).body).toEqual({ state: "starting" });
      await h.reconcile();
      expect((await h.route()).container_state).toBe("waking");
      row = await h.settle();
      expect([row.state, row.phase, row.wake_trigger]).toEqual(["running", "steady", ""]);
      expect(h.ecs.calls.filter((c) => c.startsWith("Register")).length).toBe(registered);
      expect((await h.route()).serving_token).toBe(token);
      const woke = await audits(h, "app.woke");
      expect(woke).toHaveLength(1);
      const wokeMeta = JSON.parse(woke[0]!.metadata_json);
      expect(wokeMeta).toMatchObject({ trigger: "request" });
      // One EMF line (the deploy and the sleep before it wrote none), with app.woke's duration.
      await h.rounds(3);
      expect(outcomeMetrics(h)).toHaveLength(1);
      expect(wakeMetrics(h, "app.woke")[0]).toMatchObject({
        Environment: "test-env",
        WakeDurationSeconds: wokeMeta.wake_duration_ms / 1000,
        app_id: h.appId,
        trigger: "request",
        op_kind: "wake",
        _aws: {
          CloudWatchMetrics: [
            {
              Namespace: "Easier/ControlPlane",
              Dimensions: [["Environment"]],
              Metrics: [{ Name: "WakeDurationSeconds", Unit: "Seconds" }],
            },
          ],
        },
      });
      // The evaluator closes the sleep (the accepted wake counts as the request).
      await h.runtime.sleep.tick();
      const log = await h.store.db.all<{ woke_by: string }>("SELECT woke_by FROM container_sleep_shadow");
      expect(log).toEqual([{ woke_by: "authenticated_request" }]);
      expect((await wake(h)).body).toEqual({ state: "running" });
    });

    test("a config change while asleep doesn't wake it; the next wake registers a fresh revision, falling back when it fails", async () => {
      const h = await harness();
      await asleep(h);
      const res = await h.api("POST", `/v1/apps/${h.appId}/secrets`, { secrets: { GREETING: "hi" } });
      expect(res.status).toBeLessThan(300);
      await h.rounds(3);
      expect([(await h.service()).state, (await h.service()).next_op_kind]).toEqual(["asleep", ""]);
      // The new environment's revision crashes: the wake falls back to the last good one.
      h.ecs.behaviourFor = (td) => (td.environment["GREETING"] === "hi" ? "crash" : undefined);
      const registered = h.ecs.calls.filter((c) => c.startsWith("Register")).length;
      const token = (await h.route()).serving_token;
      await wake(h);
      const row = await h.settle();
      expect(h.ecs.calls.filter((c) => c.startsWith("Register")).length).toBe(registered + 1);
      expect([row.state, row.op_kind]).toEqual(["running", "wake"]);
      expect(row.last_error).toContain("Applying the configuration change failed");
      expect((await h.route()).serving_token).toBe(token);
    });

    test("an infrastructure failure is retried once, then the wake ends asleep with a cooldown; editor deploys end it", async () => {
      const h = await harness();
      const release = await asleep(h);
      h.ecs.behaviour.set(release, "pull-error");
      const created = h.ecs.deploymentsCreated;
      await wake(h);
      let row = await h.settle();
      // The wake takes the fast path (no new deployment); its one retry forces a new deployment.
      expect(h.ecs.deploymentsCreated - created).toBe(1);
      expect([row.state, row.phase, row.wake_failures]).toEqual(["asleep", "idle", 1]);
      expect(row.wake_failed_until - h.clock.now).toBeGreaterThan(3 * MINUTE);
      expect(row.last_error).toContain("The app failed to wake: CannotPullContainerError");
      expect(await audits(h, "app.wake_failed")).toHaveLength(1);
      // One WakeFailed for the wake, none for its retry; no duration.
      expect(outcomeMetrics(h)).toHaveLength(1);
      expect(wakeMetrics(h, "app.wake_failed")[0]).toMatchObject({
        Environment: "test-env",
        WakeFailed: 1,
        app_id: h.appId,
        failures: 1,
        op_kind: "wake",
        _aws: { CloudWatchMetrics: [{ Metrics: [{ Name: "WakeFailed", Unit: "Count" }] }] },
      });
      await h.afterGrace();
      expect((await h.service()).capacity_reserved).toBe(0);

      const refused = await wake(h);
      expect(refused.status).toBe(503);
      expect(refused.body.state).toBe("failed");
      expect(refused.body.retry_after).toBeGreaterThan(0);

      // The cooldown doubles: past it, the next failed wake (and its retry) refuses wakes for 10 minutes.
      h.clock.now = row.wake_failed_until + 1;
      await wake(h);
      row = await h.settle();
      expect(row.wake_failures).toBe(2);
      expect(row.wake_failed_until - row.phase_started_at).toBeGreaterThan(9 * MINUTE);

      // An editor's deploy starts it (and ends the cooldown).
      h.ecs.behaviour.delete(release);
      await h.deployLive();
      row = await h.service();
      expect([row.state, row.wake_failures, row.wake_failed_until]).toEqual(["running", 0, 0]);
      // Two failed wakes, then the deploy's wake from asleep (app.woke, trigger deploy).
      await h.rounds(3);
      expect(wakeMetrics(h, "app.wake_failed").map((m) => m["failures"])).toEqual([1, 2]);
      expect(wakeMetrics(h, "app.woke").map((m) => m["trigger"])).toEqual(["deploy"]);
      // The deploy's start from sleep is its own metric: the slow-wake alarm (WakeDurationSeconds) never sees it.
      const [started] = wakeMetrics(h, "app.woke");
      expect(started!["WakeDurationSeconds"]).toBeUndefined();
      expect(started).toMatchObject({
        op_kind: "deploy",
        StartFromSleepSeconds: JSON.parse((await audits(h, "app.woke"))[0]!.metadata_json).wake_duration_ms / 1000,
        _aws: { CloudWatchMetrics: [{ Metrics: [{ Name: "StartFromSleepSeconds", Unit: "Seconds" }] }] },
      });
      await expectOneMetricPerOutcome(h);
    });

    test("an app failing its health checks on wake isn't retried", async () => {
      const h = await harness();
      const release = await asleep(h);
      h.ecs.behaviour.set(release, "health-check-failure");
      const created = h.ecs.deploymentsCreated;
      await wake(h);
      const row = await h.settle();
      expect(h.ecs.deploymentsCreated - created).toBe(0); // the fast path
      expect([row.state, row.wake_failures]).toEqual(["asleep", 1]);
    });

    test("full caps refuse a wake with too_many_awake_apps (409), audited at most hourly", async () => {
      const h = await harness({ perEnvironment: 1 });
      await asleep(h);
      const other = await h.createApp(h.api, "other-app");
      await h.deployLive(undefined, other);
      expect((await h.service(other)).state).toBe("running");
      for (let i = 0; i < 2; i++) {
        const answer = await wake(h);
        expect(answer.status).toBe(409);
        expect(answer.body).toMatchObject({ state: "refused", reason: "too_many_awake_apps" });
      }
      expect(await audits(h, "app.wake_refused")).toHaveLength(1);
      expect((await h.service()).last_request_at).toBeLessThan(h.clock.now - MINUTE); // a refused wake isn't a request
    });

    test("anonymous wakes: per-app, per-client and environment budgets per hour, and at most 10 woken slots", async () => {
      const h = await harness();
      await asleep(h);
      const window = Math.floor(h.clock.now / 3_600_000) * 3_600_000;
      const anon = (client: string) => wake(h, { anonymous: true, client });
      const setBudget = (key: string, count: number) =>
        h.store.db.run(
          `INSERT INTO wake_budget (key, window_start, count) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count`,
          key,
          window,
          count,
        );
      for (const [key, limit] of [
        [`app:${h.appId}`, ANONYMOUS_WAKE_LIMITS.perApp],
        ["client:test-env:203.0.113.9", ANONYMOUS_WAKE_LIMITS.perClient],
        ["env:test-env", ANONYMOUS_WAKE_LIMITS.perEnvironment],
      ] as const) {
        await setBudget(key, limit);
        const refused = await anon("203.0.113.9");
        expect([key, refused.status, refused.body.reason]).toEqual([key, 429, "anonymous_limit"]);
        expect(refused.body.retry_after).toBeLessThanOrEqual(3600);
        await setBudget(key, 0);
      }
      // Ten other apps awake because anonymous visitors woke them: no eleventh (more apps than the free plan allows).
      const alice = (await h.store.users.getByEmail("alice@acme.com"))!;
      await h.store.quotas.setPlan(alice.id, "internal", "ops@easier.test", "test");
      for (let i = 0; i < ANONYMOUS_WAKE_LIMITS.slots; i++) {
        const id = await h.createApp(h.api, `anon-${i}`);
        await h.store.containerServices.ensure(id);
        await h.store.db.run(
          "UPDATE container_services SET capacity_reserved = 1, woken_anonymously = 1 WHERE app_id = ?",
          id,
        );
      }
      expect((await anon("198.51.100.1")).body).toMatchObject({ state: "refused", reason: "anonymous_share" });
      await h.store.db.run(
        "UPDATE container_services SET woken_anonymously = 0, capacity_reserved = 0 WHERE app_id != ?",
        h.appId,
      );

      // Accepted: counted in every budget, and the app marked as anonymously woken.
      expect((await anon("198.51.100.1")).body).toEqual({ state: "starting" });
      const budgets = await h.store.db.all<{ key: string; count: number | string }>(
        "SELECT key, count FROM wake_budget WHERE count > 0 ORDER BY key",
      );
      expect(budgets.map((b) => [b.key, Number(b.count)])).toEqual([
        [`app:${h.appId}`, 1],
        ["client:test-env:198.51.100.1", 1],
        ["env:test-env", 1],
      ]);
      expect((await h.service()).woken_anonymously).toBe(1);
      // An authenticated wake isn't budgeted.
      await setBudget(`app:${h.appId}`, 99);
      expect((await wake(h)).body).toEqual({ state: "starting" });
    });

    test("held, quarantined or other-environment apps aren't woken; malformed calls are refused", async () => {
      const h = await harness();
      await asleep(h);
      expect((await wake(h, { trigger: "nonsense" })).status).toBe(400);
      const elsewhere = await h.handle(
        new Request(`http://localhost:4000/v1/dataplane/environments/other-env/apps/${h.appId}/wake`, {
          method: "POST",
          body: JSON.stringify({ trigger: "request", anonymous: false }),
        }),
      );
      expect(elsewhere.status).toBe(404);
      await h.store.containerServices.setHold(h.appId, true);
      expect((await wake(h)).body).toMatchObject({ state: "refused", reason: "hold" });
    });

    test("the membership must match ECS before anything sleeps: unregistered IAP tasks, retired reporters, listing errors", async () => {
      const h = await harness();
      await h.deployLive();
      await registerIap(h);
      const stranger = IAP.replace("iap1", "iap2");
      h.ecs.iapTasks.set(stranger, "RUNNING"); // runs, but never registered
      await confirmSleep(h);
      expect([(await h.service()).state, (await h.service()).sleep_blocked_by]).toEqual([
        "running",
        "membership_mismatch",
      ]);
      h.ecs.iapTasks.delete(stranger);
      h.ecs.listIapTasksError = new AwsRequestError("ThrottlingException: Rate exceeded", 400, "ThrottlingException");
      await report(h, {});
      await h.runtime.sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("membership_unchecked");
      h.ecs.listIapTasksError = null;

      // A retired member that still reports: a live IAP outside the membership.
      const retired = IAP.replace("iap1", "iap3");
      await registerIap(h, retired);
      await h.handle(
        new Request(`${DATAPLANE}/activity`, {
          method: "POST",
          body: JSON.stringify({ task_arn: retired, seq: 1, bye: true, apps: {} }),
        }),
      );
      h.ecs.iapTasks.delete(retired);
      await h.handle(
        new Request(`${DATAPLANE}/activity`, {
          method: "POST",
          body: JSON.stringify({ task_arn: retired, seq: 2, bye: false, apps: {} }),
        }),
      );
      await report(h, {});
      await h.runtime.sleep.tick();
      expect((await h.service()).sleep_blocked_by).toBe("retired_reporter");
    });

    test("shadow mode is unchanged: it records the would-be sleep and stops nothing, whatever the membership", async () => {
      const h = await harness({ sleep: "shadow" });
      await h.deployLive();
      await registerIap(h);
      h.ecs.iapTasks.set(IAP.replace("iap1", "iap2"), "RUNNING");
      const calls = h.ecs.calls.length;
      await confirmSleep(h);
      const row = await h.service();
      expect([row.state, row.phase, row.op_kind, row.desired_count]).toEqual(["running", "steady", "deploy", 1]);
      expect(row.slept_at).toBe(h.clock.now);
      expect(await audits(h, "app.slept")).toEqual([]);
      await h.rounds(3);
      expect(h.ecs.calls.slice(calls).filter((c) => c.includes("desired=0"))).toEqual([]);
      expect((await wake(h)).body).toEqual({ state: "running" });
    });

    test("a deploy of a sleeping app wakes it (app.woke: deploy) with the 10-minute window", async () => {
      const h = await harness();
      await asleep(h);
      await h.deployLive();
      expect((await h.service()).state).toBe("running");
      const woke = await audits(h, "app.woke");
      expect(JSON.parse(woke.at(-1)!.metadata_json)).toMatchObject({ trigger: "deploy" });
      await report(h, {});
      await h.runtime.sleep.tick();
      expect((await h.status()).runtime.sleep.idle_window_min).toBe(10);
    });

    test("always on: owner only; reserves a slot (409 when none) and wakes; never sleeps", async () => {
      const h = await harness({ perEnvironment: 1 });
      await onPro(h);
      await asleep(h);
      const other = await h.createApp(h.api, "other-app");
      await h.deployLive(undefined, other);
      // The other app holds the only slot.
      let res = await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true });
      expect([res.status, ((await res.json()) as any).error]).toEqual([409, "container_capacity_reached"]);
      const bob = await h.login("bob@acme.com");
      res = await bob("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true });
      expect([403, 404]).toContain(res.status);

      await h.api("POST", `/v1/apps/${other}/quarantine`);
      await h.settle(other);
      await h.afterGrace();
      res = await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true });
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).app.always_on).toBe(1);
      expect((await h.service()).next_op_kind).toBe("wake");
      await h.settle();
      expect((await h.service()).state).toBe("running");
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({ trigger: "always_on" });

      await confirmSleep(h);
      const row = await h.service();
      expect([row.state, row.sleep_blocked_by]).toEqual(["running", "always_on"]);
    });

    test("Run Now wakes a sleeping app, waits until it runs, and posts the cron once (retrying only undelivered)", async () => {
      const h = await harness();
      await asleep(h);
      await h.store.db.run(
        "UPDATE apps SET manifest_json = ? WHERE id = ?",
        JSON.stringify({ crons: [{ name: "nightly", path: "/cron-nightly", schedule: "0 3 * * *" }] }),
        h.appId,
      );
      const posts: Array<{ url: string; signature: string | null }> = [];
      const realFetch = globalThis.fetch;
      let undelivered = 1;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        posts.push({ url: String(input), signature: headers.get("X-Easier-Cron-Signature") });
        if (undelivered-- > 0) {
          return new Response('{"error":"app_starting"}', { status: 503, headers: { "X-Easier-Undelivered": "1" } });
        }
        return new Response("done", { status: 200 });
      }) as typeof fetch;
      try {
        const pending = h.api("POST", `/v1/apps/${h.appId}/crons/nightly/run`);
        await untilWakeQueued(h);
        await Bun.sleep(50); // a POST sent without waiting for the app would be out by now
        expect(posts).toEqual([]); // nothing before the app runs
        await h.settle();
        const res = await pending;
        expect(res.status).toBe(200);
        expect(((await res.json()) as any).status).toBe(200);
        expect(posts).toHaveLength(2);
        expect(posts[1]!.signature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
      } finally {
        globalThis.fetch = realFetch;
      }
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({ trigger: "run_now" });
    });

    test("a scheduled cron wakes a sleeping app (trigger cron), waits until it runs, and records the run", async () => {
      const h = await harness();
      await asleep(h);
      await h.store.db.run(
        "UPDATE apps SET manifest_json = ? WHERE id = ?",
        JSON.stringify({ crons: [{ name: "nightly", path: "/cron-nightly", schedule: "0 3 * * *" }] }),
        h.appId,
      );
      const aws = new FakeScheduler();
      const scheduler = new CronScheduler(h.store, aws, cronRunnerDeps(h.store, h.runtime, (host) => appOrigin(host, 8080), undefined, 10), {
        now: () => h.clock.now,
      });
      await scheduler.pass();
      aws.fire(scheduleNameFor(h.appId, "nightly"), new Date(h.clock.now));
      const posts: string[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request) => {
        posts.push(String(input));
        return new Response("done", { status: 200 });
      }) as typeof fetch;
      try {
        const [message] = await aws.receive("runs", 1, 0, new AbortController().signal);
        const pending = scheduler.handle(message!);
        await untilWakeQueued(h);
        await Bun.sleep(50); // a POST sent without waiting for the app would be out by now
        expect(posts).toEqual([]); // nothing before the app runs
        await h.settle();
        await pending;
        expect(posts).toHaveLength(1);
      } finally {
        globalThis.fetch = realFetch;
      }
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({ trigger: "cron" });
      const runs = await h.store.crons.recentRuns(h.appId);
      expect(runs.get("nightly")?.map((r) => [r.trigger, r.status, r.http_status])).toEqual([["schedule", "succeeded", 200]]);
    });

    test("Run Now gives up with 504 (nothing ran) when the app doesn't start in time", async () => {
      const h = await harness({ runNowTimeoutMs: 200 });
      await asleep(h);
      await h.store.db.run(
        "UPDATE apps SET manifest_json = ? WHERE id = ?",
        JSON.stringify({ crons: [{ name: "nightly", path: "/cron-nightly", schedule: "0 3 * * *" }] }),
        h.appId,
      );
      const realFetch = globalThis.fetch;
      let posted = 0;
      globalThis.fetch = (async () => {
        posted++;
        return new Response("done");
      }) as unknown as typeof fetch;
      try {
        const res = await h.api("POST", `/v1/apps/${h.appId}/crons/nightly/run`);
        expect(res.status).toBe(504);
        expect(((await res.json()) as any).message).toContain("nothing ran. Try again.");
        expect(posted).toBe(0);
      } finally {
        globalThis.fetch = realFetch;
      }
    });
    test("container-wake: an operator wakes every sleeping app (caps apply, cooldown doesn't), audited", async () => {
      const h = await harness();
      const release = await asleep(h);
      h.ecs.behaviour.set(release, "health-check-failure");
      await wake(h);
      await h.settle();
      expect((await h.service()).wake_failed_until).toBeGreaterThan(h.clock.now);
      h.ecs.behaviour.delete(release);
      expect(typeof parseContainerWakeArgs(["--all"])).toBe("string");
      const args = parseContainerWakeArgs(["--all", "--operator", "ops@acme.com"]);
      if (typeof args === "string") throw new Error(args);
      const result = await containerWake(h.store, args, { perEnvironment: 25, perOwner: 3 }, h.clock.now);
      expect(result).toEqual({ ok: true, message: `sqlite-app (${h.appId}): waking` });
      expect(await audits(h, "app.wake.requested")).toHaveLength(1);
      await h.settle();
      const row = await h.service();
      expect([row.state, row.wake_failed_until]).toEqual(["running", 0]);
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({ trigger: "operator" });
      expect(await containerWake(h.store, args, { perEnvironment: 25, perOwner: 3 }, h.clock.now)).toEqual({
        ok: true,
        message: "No sleeping apps",
      });
    });
    test("ContainerSleepAllowlist: with enabled, only listed owners' apps sleep; the others behave as in shadow", async () => {
      const h = await harness({ sleepAllowlist: " BOB@acme.com " });
      await h.deployLive();
      const bob = await h.login("bob@acme.com");
      const bobApp = await h.createApp(bob, "bob-app");
      await h.deployLive(undefined, bobApp, bob);
      await registerIap(h);
      // A running IAP task outside the membership blocks real sleeps only (shadow ignores the cross-check).
      h.ecs.iapTasks.set(IAP.replace("iap1", "iap2"), "RUNNING");
      h.clock.now += 61 * MINUTE;
      await report(h, { [h.appId]: 61 * MINUTE, [bobApp]: 61 * MINUTE });
      await h.runtime.sleep.tick();
      h.clock.now += 30_000;
      await report(h, {});
      await h.runtime.sleep.tick();
      expect([(await h.service(bobApp)).state, (await h.service(bobApp)).sleep_blocked_by]).toEqual([
        "running",
        "membership_mismatch",
      ]);
      let alice = await h.service();
      expect([alice.state, alice.slept_at]).toEqual(["running", h.clock.now]);
      expect(h.logs.some((l) => l.includes(`${h.appId}: shadow decision confirming → would_sleep`))).toBe(true);

      h.ecs.iapTasks.delete(IAP.replace("iap1", "iap2"));
      h.clock.now += 30_000;
      await report(h, {});
      await h.runtime.sleep.tick();
      h.clock.now += 30_000;
      await report(h, {});
      await h.runtime.sleep.tick();
      expect((await h.service(bobApp)).state).toBe("asleep");
      alice = await h.service();
      expect([alice.state, alice.phase, alice.desired_count]).toEqual(["running", "steady", 1]);
      expect((await h.status()).runtime.sleep.mode).toBe("shadow");
      const bobStatus = (await (await bob("GET", `/v1/apps/${bobApp}/status`)).json()) as any;
      expect(bobStatus.runtime.sleep.mode).toBe("enabled");
    });

    test("ContainerSleepAllowlist: empty means nobody sleeps, even with enabled", async () => {
      const h = await harness({ sleepAllowlist: "" });
      await h.deployLive();
      await registerIap(h);
      await confirmSleep(h);
      const row = await h.service();
      expect([row.state, row.op_kind, row.slept_at]).toEqual(["running", "deploy", h.clock.now]);
      expect(await audits(h, "app.slept")).toEqual([]);
      expect((await h.status()).runtime.sleep.mode).toBe("shadow");
    });

    test("sleepAllowlist: comma-separated owner emails, any case; * is everyone; empty is nobody", async () => {
      const listed = sleepAllowlist("a@acme.com, B@Acme.com");
      expect([listed("A@ACME.COM"), listed("b@acme.com"), listed("c@acme.com")]).toEqual([true, true, false]);
      expect(sleepAllowlist("*")("anyone@x.io")).toBe(true);
      expect([sleepAllowlist("")("a@acme.com"), sleepAllowlist(undefined)("a@acme.com")]).toEqual([false, false]);
    });
    // Opus review of steps 2–4.
    test("an idle check doesn't release a slot that a wake reserved (and queued) meanwhile", async () => {
      const h = await harness();
      await asleep(h);
      // Idle and still holding its slot (the next clean check would release it)…
      await h.store.db.run(
        "UPDATE container_services SET capacity_reserved = 1, capacity_reserved_at = ?, retry_at = 0 WHERE app_id = ?",
        h.clock.now - 10 * MINUTE,
        h.appId,
      );
      // …while a wake renews the reservation and queues, during that check's ECS reads.
      let armed = true;
      h.ecs.hooks.set("listTasks", async () => {
        if (!armed) return;
        armed = false;
        expect((await wake(h)).body).toEqual({ state: "starting" });
      });
      await h.reconcile();
      h.ecs.hooks.delete("listTasks");
      expect(armed).toBe(false);
      const row = await h.service();
      expect([row.capacity_reserved, row.capacity_reserved_at]).toEqual([1, h.clock.now]);
      expect((await h.settle()).state).toBe("running");
    });

    test("Run Now stops waiting as soon as the wake failed, and says why", async () => {
      const h = await harness({ runNowTimeoutMs: 20_000 });
      const release = await asleep(h);
      await h.store.db.run(
        "UPDATE apps SET manifest_json = ? WHERE id = ?",
        JSON.stringify({ crons: [{ name: "nightly", path: "/cron-nightly", schedule: "0 3 * * *" }] }),
        h.appId,
      );
      h.ecs.behaviour.set(release, "pull-error");
      const realFetch = globalThis.fetch;
      let posted = 0;
      globalThis.fetch = (async () => {
        posted++;
        return new Response("done");
      }) as unknown as typeof fetch;
      try {
        const started = Date.now();
        const pending = h.api("POST", `/v1/apps/${h.appId}/crons/nightly/run`);
        await untilWakeQueued(h);
        await h.settle();
        const res = await pending;
        const body = (await res.json()) as any;
        expect([res.status, body.error, body.reason]).toEqual([503, "app_not_started", "failed"]);
        expect(body.message).toContain("The app failed to wake");
        expect(body.message).toContain("nothing ran");
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(posted).toBe(0);
      } finally {
        globalThis.fetch = realFetch;
      }
    });

    test("anonymous budgets are charged only for wakes that pass the capacity check", async () => {
      const h = await harness({ perEnvironment: 1 });
      await asleep(h);
      const other = await h.createApp(h.api, "other-app");
      await h.deployLive(undefined, other);
      const refused = await wake(h, { anonymous: true, client: "203.0.113.9" });
      expect(refused.body).toMatchObject({ state: "refused", reason: "too_many_awake_apps" });
      const charged = await h.store.db.get<{ n: number | string }>(
        "SELECT COALESCE(SUM(count), 0) AS n FROM wake_budget",
      );
      expect(Number(charged?.n)).toBe(0);
    });
    // Found by the tear model (container-wake.tear.ts): the IAP asks once per request until it has an answer.
    test("concurrent anonymous wakes of one sleeping app charge its budgets once: one wake is queued", async () => {
      const h = await harness();
      await asleep(h);
      const client = "203.0.113.9";
      const answers = await Promise.all([1, 2, 3].map(() => wake(h, { anonymous: true, client })));
      for (const answer of answers) expect(answer.body).toMatchObject({ state: "starting" });
      expect((await h.service()).next_op_kind).toBe("wake");
      const rows = await h.store.db.all<{ key: string; count: number | string }>(
        "SELECT key, count FROM wake_budget ORDER BY key",
      );
      expect(rows.map((r) => [r.key, Number(r.count)])).toEqual([
        [`app:${h.appId}`, 1],
        [`client:test-env:${client}`, 1],
        ["env:test-env", 1],
      ]);
    });
    // Council on steps 2–4 (GPT, reproduced on Postgres): a report committing inside the sleep transaction.
    test("report ingestion and the sleep serialize: a report waits for the sleep transaction, never commits inside it", async () => {
      let entered!: () => void;
      const inside = new Promise<void>((r) => (entered = r));
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let armed = false;
      const h = await harness({
        beforeSleepWrites: async () => {
          if (!armed) return;
          armed = false;
          entered();
          await released;
        },
      });
      await h.deployLive();
      await registerIap(h);
      h.clock.now += 61 * MINUTE;
      await report(h, { [h.appId]: 61 * MINUTE });
      await h.runtime.sleep.tick();
      h.clock.now += 30_000;
      await report(h, {});
      armed = true;
      const sleeping = h.runtime.sleep.tick();
      await inside;
      // From outside the transaction: a request now in flight.
      let committed = false;
      const seq = (seqs.get(IAP) ?? 0) + 1;
      seqs.set(IAP, seq);
      const inFlight = h
        .handle(
          new Request(`${DATAPLANE}/activity`, {
            method: "POST",
            body: JSON.stringify({
              task_arn: IAP,
              seq,
              bye: false,
              wake: 1,
              apps: { [h.appId]: { ms_since_last_request: 0, in_flight: 1 } },
            }),
          }),
        )
        .then((res) => {
          committed = true;
          return res.status;
        });
      await Bun.sleep(300);
      const committedInside = committed;
      release();
      await sleeping;
      expect(await inFlight).toBe(204);
      expect(committedInside).toBe(false);
      // The sleep committed first; the request came after it (the accepted residual), and wakes the app as usual.
      expect((await h.service()).state).toBe("asleep");
    });

    test("the sleep transaction revalidates the membership: every member must have reported since the confirmation began", async () => {
      const h = await harness();
      await h.deployLive();
      await registerIap(h);
      h.clock.now += 61 * MINUTE;
      await report(h, { [h.appId]: 61 * MINUTE });
      await h.runtime.sleep.tick();
      const row = await h.service();
      expect(row.sleep_check_at).toBe(h.clock.now);
      // No report since the confirmation began: the transaction refuses, whatever its caller decided.
      const before = {
        sleep_check_at: row.sleep_check_at,
        sleep_blocked_by: row.sleep_blocked_by,
        slept_at: 0,
        short_idle_since: row.short_idle_since,
        sleep_mode: row.sleep_mode,
      };
      const next = { ...before, sleep_check_at: 0, slept_at: h.clock.now };
      expect(await h.runtime.applySleep(row, { before, next }, { windowMs: 60 * MINUTE, idleSince: 0 })).toBe(false);
      expect((await h.service()).state).toBe("running");
    });

    test("an IAP that can't wake (no wake capability in its reports) blocks every real sleep", async () => {
      const h = await harness();
      await h.deployLive();
      await registerIap(h);
      h.clock.now += 61 * MINUTE;
      const old = (ms: number) =>
        h.handle(
          new Request(`${DATAPLANE}/activity`, {
            method: "POST",
            body: JSON.stringify({
              task_arn: IAP,
              seq: (seqs.set(IAP, (seqs.get(IAP) ?? 0) + 1), seqs.get(IAP)),
              bye: false,
              apps: { [h.appId]: { ms_since_last_request: ms, in_flight: 0 } },
            }),
          }),
        );
      await old(61 * MINUTE);
      await h.runtime.sleep.tick();
      h.clock.now += 30_000;
      await old(62 * MINUTE);
      await h.runtime.sleep.tick();
      expect([(await h.service()).state, (await h.service()).sleep_blocked_by]).toEqual([
        "running",
        "member_cannot_wake",
      ]);
    });

    test("the wake records its request's class: app.woke and the sleep log", async () => {
      const h = await harness();
      await asleep(h);
      expect((await wake(h, { class: "api" })).body).toEqual({ state: "starting" });
      expect((await wake(h, { class: "robots" })).status).toBe(400);
      await h.settle();
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({
        trigger: "request",
        class: "api",
      });
      await report(h, {});
      await h.runtime.sleep.tick();
      const log = await h.store.db.all<{ woke_class: string }>("SELECT woke_class FROM container_sleep_shadow");
      expect(log).toEqual([{ woke_class: "api" }]);
    });

    test("charging an anonymous wake prunes budget rows older than two hours", async () => {
      const h = await harness();
      await asleep(h);
      const stale = Math.floor(h.clock.now / 3_600_000) * 3_600_000 - 3 * 3_600_000;
      await h.store.db.run(
        "INSERT INTO wake_budget (key, window_start, count) VALUES ('client:test-env:192.0.2.1', ?, 3)",
        stale,
      );
      expect((await wake(h, { anonymous: true, client: "198.51.100.1" })).body).toEqual({ state: "starting" });
      const rows = await h.store.db.all<{ key: string }>("SELECT key FROM wake_budget ORDER BY key");
      expect(rows.map((r) => r.key)).toEqual([`app:${h.appId}`, "client:test-env:198.51.100.1", "env:test-env"]);
    });

    test("always on wakes a sleeping app even in its failed-wake cooldown (the owner's action ends it)", async () => {
      const h = await harness();
      await onPro(h);
      const release = await asleep(h);
      h.ecs.behaviour.set(release, "health-check-failure");
      await wake(h);
      await h.settle();
      expect((await h.service()).wake_failed_until).toBeGreaterThan(h.clock.now);
      h.ecs.behaviour.delete(release);
      const res = await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true });
      expect(res.status).toBe(200);
      const row = await h.service();
      expect([row.next_op_kind, row.wake_failed_until, row.capacity_reserved]).toEqual(["wake", 0, 1]);
      expect((await h.settle()).state).toBe("running");
    });

    test("always on follows the plan's always_on_apps: none on Free, one on Pro; a refusal reserves nothing", async () => {
      const h = await harness();
      await asleep(h);
      let res = await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true });
      let body = (await res.json()) as any;
      expect([res.status, body.error, body.limit, body.used, body.max]).toEqual([402, "quota_exceeded", "always_on_apps", 0, 0]);
      expect(body.message).toStartWith("The Free plan doesn't keep apps always on");
      expect((await h.app()).always_on).toBe(0);
      expect((await h.service()).capacity_reserved).toBe(0);
      expect((await h.service()).next_op_kind).not.toBe("wake");

      await onPro(h);
      res = await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true });
      expect(res.status).toBe(200);
      // On again: the app itself doesn't count against itself.
      expect((await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true })).status).toBe(200);
      await h.settle();
      const other = await h.createApp(h.api, "second-app");
      await h.deployLive(undefined, other);
      res = await h.api("PUT", `/v1/apps/${other}/always-on`, { always_on: true });
      body = (await res.json()) as any;
      expect([res.status, body.limit, body.used, body.max]).toEqual([402, "always_on_apps", 1, 1]);
      expect(body.message).toStartWith("You keep 1 of 1 always-on app on the Pro plan");
      // Off frees it for another.
      expect((await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: false })).status).toBe(200);
      expect((await h.api("PUT", `/v1/apps/${other}/always-on`, { always_on: true })).status).toBe(200);
    });

    test("always on re-reads the flag under the owner's lock: a downgrade clearing it in between can't skip the limit", async () => {
      const h = await harness();
      await onPro(h);
      await asleep(h);
      expect((await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true })).status).toBe(200);
      await h.settle();
      // Back on Free. Billing's downgrade clears the flag holding only the owner's lock: modelled as happening just
      // before setAlwaysOn takes that lock (after it read the app as always on).
      const alice = await h.alice();
      await h.store.quotas.setPlan(alice.id, "free", "ops@easier.test", "downgrade");
      const lock = h.store.quotas.lock.bind(h.store.quotas);
      h.store.quotas.lock = async (tx, userId) => {
        await tx.run("UPDATE apps SET always_on = 0 WHERE id = ?", h.appId);
        return lock(tx, userId);
      };
      try {
        const res = await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true });
        const body = (await res.json()) as any;
        expect([res.status, body.limit, body.max]).toEqual([402, "always_on_apps", 0]);
      } finally {
        h.store.quotas.lock = lock;
      }
    });

    test("always on is refused (and stays off) while the app can't wake: a maintenance hold", async () => {
      const h = await harness();
      await asleep(h);
      await h.store.containerServices.setHold(h.appId, true);
      const res = await h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true });
      expect([res.status, ((await res.json()) as any).error]).toEqual([409, "maintenance_hold"]);
      expect((await h.app()).always_on).toBe(0);
      expect((await h.service()).next_op_kind).not.toBe("wake");
    });

    test("Run Now never follows a redirect: the app's 3xx is the answer, one POST", async () => {
      const h = await harness();
      await h.deployLive();
      await h.store.db.run(
        "UPDATE apps SET manifest_json = ? WHERE id = ?",
        JSON.stringify({ crons: [{ name: "nightly", path: "/cron-nightly", schedule: "0 3 * * *" }] }),
        h.appId,
      );
      const realFetch = globalThis.fetch;
      const posts: Array<RequestInit | undefined> = [];
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        posts.push(init);
        return new Response(null, { status: 307, headers: { Location: "https://elsewhere.example/steal" } });
      }) as typeof fetch;
      try {
        const res = await h.api("POST", `/v1/apps/${h.appId}/crons/nightly/run`);
        expect([res.status, ((await res.json()) as any).status]).toEqual([200, 307]);
        expect(posts).toHaveLength(1);
        expect(posts[0]!.redirect).toBe("manual");
      } finally {
        globalThis.fetch = realFetch;
      }
    });

    test("Run Now sends nothing once its deadline passed", async () => {
      const h = await harness({ runNowTimeoutMs: 0 });
      await h.deployLive();
      await h.store.db.run(
        "UPDATE apps SET manifest_json = ? WHERE id = ?",
        JSON.stringify({ crons: [{ name: "nightly", path: "/cron-nightly", schedule: "0 3 * * *" }] }),
        h.appId,
      );
      const realFetch = globalThis.fetch;
      let posted = 0;
      globalThis.fetch = (async () => {
        posted++;
        return new Response("done");
      }) as unknown as typeof fetch;
      try {
        await Bun.sleep(5);
        const res = await h.api("POST", `/v1/apps/${h.appId}/crons/nightly/run`);
        expect(res.status).toBe(504);
        expect(posted).toBe(0);
      } finally {
        globalThis.fetch = realFetch;
      }
    });
    // GPT round 2 (reproduced on Postgres): always on committed while a validated sleep was paused, then the sleep.
    test("always on and the sleep serialize: turned on during a sleep, the app ends awake or with a wake queued", async () => {
      let entered!: () => void;
      const inside = new Promise<void>((r) => (entered = r));
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let armed = false;
      const h = await harness({
        beforeSleepWrites: async () => {
          if (!armed) return;
          armed = false;
          entered();
          await released;
        },
      });
      await onPro(h);
      await h.deployLive();
      await registerIap(h);
      h.clock.now += 61 * MINUTE;
      await report(h, { [h.appId]: 61 * MINUTE });
      await h.runtime.sleep.tick();
      h.clock.now += 30_000;
      await report(h, {});
      armed = true;
      const sleeping = h.runtime.sleep.tick();
      await inside;
      let answered = false;
      const alwaysOn = h.api("PUT", `/v1/apps/${h.appId}/always-on`, { always_on: true }).then((res) => {
        answered = true;
        return res.status;
      });
      await Bun.sleep(300);
      const answeredInside = answered;
      release();
      await sleeping;
      expect(await alwaysOn).toBe(200);
      expect(answeredInside).toBe(false);
      const row = await h.service();
      expect((await h.app()).always_on).toBe(1);
      // Never asleep with nothing to wake it: the sleep committed first, and always on queued the wake under the lock.
      expect([row.state, row.next_op_kind]).toEqual(["asleep", "wake"]);
      expect((await h.settle()).state).toBe("running");
    });
    // Sonnet round 2: a deploy replacing a queued wake doesn't inherit that wake's request class.
    test("a deploy that replaces a queued wake logs no stale request class", async () => {
      const h = await harness();
      await asleep(h);
      expect((await wake(h, { class: "api" })).body).toEqual({ state: "starting" });
      expect((await h.service()).wake_class).toBe("api");
      await h.deployLive();
      const row = await h.service();
      expect([row.state, row.wake_class]).toEqual(["running", ""]);
      const woke = JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json);
      expect(woke.trigger).toBe("deploy");
      expect(woke.class).toBeUndefined();
    });
    // Production canary (cp-v0.1.30): a shadow would-be sleep carried over the switch to enabled; the app never slept.
    test("a shadow would-be sleep starts over when sleep is enabled, then really sleeps after the confirmation", async () => {
      const h = await harness({ sleep: "shadow" });
      await h.deployLive();
      await registerIap(h);
      await confirmSleep(h);
      const shadowSlept = (await h.service()).slept_at;
      expect(shadowSlept).toBe(h.clock.now);
      // As written by cp-v0.1.30, before sleep_mode existed.
      await h.store.db.run("UPDATE container_services SET sleep_mode = '' WHERE app_id = ?", h.appId);

      const enabled = h.newRuntime({ sleep: "enabled" });
      h.clock.now += 30_000;
      await report(h, {});
      await enabled.sleep.tick();
      let row = await h.service();
      expect([row.state, row.slept_at, row.sleep_check_at, row.sleep_mode]).toEqual([
        "running",
        0,
        h.clock.now,
        "enabled",
      ]);
      const closed = await h.store.db.all<Record<string, unknown>>(
        "SELECT woke_by, woke_at FROM container_sleep_shadow WHERE slept_at = ?",
        shadowSlept,
      );
      expect(closed.map((r) => [r["woke_by"], Number(r["woke_at"])])).toEqual([["mode_change", h.clock.now]]);
      expect(h.logs.some((l) => l.includes("mode shadow → enabled: starting over"))).toBe(true);

      h.clock.now += 30_000;
      await report(h, {});
      await enabled.sleep.tick();
      row = await h.service();
      expect([row.state, row.op_kind, row.sleep_mode]).toEqual(["asleep", "sleep", "enabled"]);
      expect((await h.route()).container_state).toBe("asleep");
      // The success signal leaves mode changes out.
      const signal = await h.store.db.get<Record<string, unknown>>(
        "SELECT count(*) AS would_sleep FROM container_sleep_shadow WHERE woke_by <> 'mode_change'",
      );
      expect(Number(signal?.["would_sleep"])).toBe(1);
    });

    test("enabled → shadow while an app really sleeps: it stays asleep, and a request wakes it as usual", async () => {
      const h = await harness();
      await asleep(h);
      const slept = (await h.service()).slept_at;
      const shadow = h.newRuntime({ sleep: "shadow" });
      await report(h, {});
      await shadow.sleep.tick();
      let row = await h.service();
      expect([row.state, row.phase, row.slept_at, row.sleep_mode]).toEqual(["asleep", "idle", slept, "enabled"]);
      expect(await h.store.db.all("SELECT 1 FROM container_sleep_shadow WHERE woke_by = 'mode_change'")).toEqual([]);

      expect((await wake(h)).body).toEqual({ state: "starting" });
      expect((await h.settle()).state).toBe("running");
      await report(h, {});
      await shadow.sleep.tick();
      row = await h.service();
      expect([row.slept_at, row.sleep_mode]).toEqual([0, "shadow"]);
      const log = await h.store.db.all<{ woke_by: string }>("SELECT woke_by FROM container_sleep_shadow");
      expect(log).toEqual([{ woke_by: "authenticated_request" }]);
    });

    test("an owner leaving the allowlist mid-confirmation starts over in shadow; rejoining it starts over again", async () => {
      const h = await harness();
      await h.deployLive();
      await registerIap(h);
      h.clock.now += 61 * MINUTE;
      await report(h, { [h.appId]: 61 * MINUTE });
      await h.runtime.sleep.tick();
      expect([(await h.service()).sleep_check_at, (await h.service()).sleep_mode]).toEqual([h.clock.now, "enabled"]);

      const without = h.newRuntime({ sleepAllowlist: "" });
      h.clock.now += 10_000;
      await without.sleep.tick();
      let row = await h.service();
      expect([row.sleep_check_at, row.sleep_mode]).toEqual([h.clock.now, "shadow"]);
      h.clock.now += 30_000;
      await report(h, {});
      await without.sleep.tick();
      row = await h.service();
      expect([row.state, row.slept_at, row.sleep_mode]).toEqual(["running", h.clock.now, "shadow"]);

      // Back on the list: the would-be sleep closes as a mode change, and a real one follows the next confirmation.
      const back = h.newRuntime({ sleepAllowlist: "alice@acme.com" });
      h.clock.now += 10_000;
      await report(h, {});
      await back.sleep.tick();
      expect([(await h.service()).slept_at, (await h.service()).sleep_mode]).toEqual([0, "enabled"]);
      h.clock.now += 30_000;
      await report(h, {});
      await back.sleep.tick();
      expect((await h.service()).state).toBe("asleep");
    });
    test("a switch to shadow while the sleep op is still stopping never resets that real sleep", async () => {
      const h = await harness();
      await h.deployLive();
      await registerIap(h);
      await confirmSleep(h);
      let row = await h.service();
      const slept = row.slept_at;
      expect([row.state, row.phase, row.op_kind]).toEqual(["asleep", "stopping", "sleep"]);
      const shadow = h.newRuntime({ sleep: "shadow" });
      await report(h, {});
      await shadow.sleep.tick();
      row = await h.service();
      expect([row.state, row.slept_at, row.sleep_mode]).toEqual(["asleep", slept, "enabled"]);
      expect(await h.store.db.all("SELECT 1 FROM container_sleep_shadow WHERE woke_at > 0")).toEqual([]);
    });
    // Production canary (cp-v0.1.31): every wake looped. Scaling up next to the older deployment of the same task
    // definition made ECS launch a stray from it; the start went back through stopping; the next deployment's
    // predecessor strayed again.
    test("a wake waits for the older deployment to leave before scaling: no stray, one start, no loop", async () => {
      const h = await harness({ wakeFastPath: false });
      await asleep(h);
      const name = await h.serviceName();
      const baseline = h.ecs.calls.length;
      const created = h.ecs.deploymentsCreated;
      await wake(h);
      expect((await h.settle()).state).toBe("running");
      const calls = h.ecs.calls.slice(baseline);
      expect(h.ecs.deploymentsCreated - created).toBe(1);
      expect(calls.filter((c) => c === `UpdateService ${name} desired=1`)).toHaveLength(1);
      expect(calls.filter((c) => c === `UpdateService ${name} desired=0`)).toEqual([]);
      expect(calls.filter((c) => c.startsWith("Register"))).toEqual([]);
      expect(h.ecs.abortedPending).toEqual([]);
    });

    test("with older deployments lingering (as on ECS), a wake scales after the bounded wait and waits out the stray", async () => {
      const h = await harness({ wakeFastPath: false });
      await asleep(h);
      const name = await h.serviceName();
      h.ecs.lingerOlderDeployments = true;
      const baseline = h.ecs.calls.length;
      const created = h.ecs.deploymentsCreated;
      await wake(h);
      expect((await h.settle(h.appId, 60)).state).toBe("running");
      const calls = h.ecs.calls.slice(baseline);
      expect(h.ecs.deploymentsCreated - created).toBe(1);
      expect(calls.filter((c) => c === `UpdateService ${name} desired=1`)).toHaveLength(1);
      expect(calls.filter((c) => c === `UpdateService ${name} desired=0`)).toEqual([]);
      // ECS launched the stray (and replaced it); the start waited it out instead of going back through stopping.
      expect(h.ecs.abortedPending).toHaveLength(1);
      expect(h.logs.some((l) => l.includes("older deployments still ACTIVE after 12"))).toBe(true);
      expect(h.logs.some((l) => l.includes("waiting out task") && l.includes("of an older deployment"))).toBe(true);
      expect(h.logs.some((l) => /stray task t\d+ gone after \d+ s/.test(l))).toBe(true);
      expect(h.logs.some((l) => l.includes("back") && l.includes("stopping"))).toBe(false);
      // Wake time = gate + start, readable from the completion log and app.woke alike.
      const woke = JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json);
      expect(woke.gate_s).toBeGreaterThanOrEqual(120);
      expect(woke.stray_wait_s).toBeGreaterThan(0);
      expect(h.logs.some((l) => l.includes(`gate ${woke.gate_s} s, stray wait ${woke.stray_wait_s} s)`))).toBe(true);
      // The slow-wake alarm's metric is the same duration, gate and stray waits included.
      const [metric] = wakeMetrics(h, "app.woke");
      expect(metric!["WakeDurationSeconds"]).toBe(woke.wake_duration_ms / 1000);
      expect(metric!["WakeDurationSeconds"]).toBeGreaterThanOrEqual(120);
      await expectOneMetricPerOutcome(h);
    });

    // Council round (GPT): a stray ECS keeps, which starts, is a task of another deployment meant to run: drift.
    test("a stray that reaches RUNNING (desired RUNNING) is drift: two observations, back through confirmed STOPPED", async () => {
      const h = await harness({ wakeFastPath: false });
      await asleep(h);
      h.ecs.lingerOlderDeployments = true;
      h.ecs.keepStrays = true;
      const logged = h.logs.length;
      await wake(h);
      let row = await h.service();
      for (let i = 0; i < 60 && row.phase !== "stopping"; i++) {
        await h.rounds(1);
        row = await h.service();
      }
      const logs = h.logs.slice(logged);
      expect(row.phase).toBe("stopping");
      const waited = logs.findIndex((l) => l.includes("waiting out task") && l.includes("PENDING, desired RUNNING"));
      const once = logs.findIndex((l) => l.includes("drift seen once while starting (a task of another deployment"));
      expect(waited).toBeGreaterThanOrEqual(0);
      expect(once).toBeGreaterThan(waited);
      expect(logs.some((l) => l.includes("drift while starting: a task of another deployment is meant to run"))).toBe(
        true,
      );
      h.ecs.keepStrays = false;
      expect((await h.settle(h.appId, 120)).state).toBe("running");
      expect(h.ecs.running(await h.serviceName())).toHaveLength(1);
    });

    // Council round (GPT blocker): a stray that never stops can't keep a wake pending past the start's ceiling.
    test("a stray that never stops fails the wake at the 10-minute ceiling (one infrastructure retry)", async () => {
      const h = await harness();
      await asleep(h);
      const name = await h.serviceName();
      await wake(h);
      let row = await h.service();
      for (let i = 0; i < 10 && !(row.phase === "starting" && row.start_scaled); i++) {
        await h.rounds(1);
        row = await h.service();
      }
      expect([row.phase, row.start_scaled]).toEqual(["starting", 1]);
      h.ecs.ignoreStopTask = true;
      const stray = h.ecs.addTask(name, {
        taskDefinitionArn: [...h.ecs.taskDefs.keys()][0]!,
        startedBy: "ecs-svc/older",
        lastStatus: "STOPPING",
        desiredStatus: "STOPPED",
        appRan: false,
        stuck: true,
      });
      for (let i = 0; i < 15 && !row.wake_retried; i++) {
        await h.rounds(1, 60_000);
        row = await h.service();
      }
      expect([row.phase, row.wake_retried]).toEqual(["stopping", 1]);
      expect(row.last_error).toBe(
        "The app failed to wake (retrying once): Amazon ECS couldn't start the app within 10 minutes: task " +
          `${stray.taskArn.split("/").pop()} of an older deployment didn't stop`,
      );
      // The retry isn't an outcome: no metric yet.
      expect(outcomeMetrics(h)).toEqual([]);
      stray.lastStatus = "STOPPED";
      expect((await h.settle()).state).toBe("running");
      // Completed after the retry: one wake, well over the slow-wake alarm's 180 s.
      expect(wakeMetrics(h, "app.woke")).toHaveLength(1);
      expect(wakeMetrics(h, "app.woke")[0]!["WakeDurationSeconds"]).toBeGreaterThan(600);
      await expectOneMetricPerOutcome(h);
    });

    test("a wake stuck in stopping (a task ECS never stops) counts in StuckWakes 15 minutes after its op started, not before", async () => {
      const h = await harness();
      await asleep(h);
      const name = await h.serviceName();
      await wake(h);
      let row = await h.service();
      for (let i = 0; i < 10 && !(row.phase === "starting" && row.start_scaled); i++) {
        await h.rounds(1);
        row = await h.service();
      }
      h.ecs.ignoreStopTask = true;
      const stray = h.ecs.addTask(name, {
        taskDefinitionArn: [...h.ecs.taskDefs.keys()][0]!,
        startedBy: "ecs-svc/older",
        lastStatus: "STOPPING",
        desiredStatus: "STOPPED",
        appRan: false,
        stuck: true,
      });
      for (let i = 0; i < 15 && !row.wake_retried; i++) {
        await h.rounds(1, 60_000);
        row = await h.service();
      }
      // The retry waits in stopping for the stray, with no ceiling: neither an outcome nor a completion comes.
      expect([row.phase, row.state, row.wake_retried]).toEqual(["stopping", "waking", 1]);
      const stuckAt = row.op_started_at + STUCK_WAKE_AFTER_MS;
      while (h.clock.now < stuckAt + 10 * MINUTE) await h.rounds(1, 60_000);
      expect([(await h.service()).phase, (await h.service()).state]).toEqual(["stopping", "waking"]);
      expect(outcomeMetrics(h)).toEqual([]);

      const gauges = wakeMetrics(h, "stuck_wakes");
      const before = gauges.filter((g) => g["_aws"].Timestamp - row.op_started_at <= STUCK_WAKE_AFTER_MS);
      const after = gauges.filter((g) => g["_aws"].Timestamp - row.op_started_at > STUCK_WAKE_AFTER_MS);
      expect(before.length).toBeGreaterThan(5);
      expect(after.length).toBeGreaterThan(5);
      expect(before.every((g) => g["StuckWakes"] === 0 && g["app_ids"].length === 0)).toBe(true);
      expect(after.every((g) => g["StuckWakes"] === 1 && g["app_ids"][0] === h.appId)).toBe(true);
      // At most one gauge a minute from a control-plane task, however often it ticks.
      for (let i = 1; i < gauges.length; i++) {
        expect(gauges[i]!["_aws"].Timestamp - gauges[i - 1]!["_aws"].Timestamp).toBeGreaterThanOrEqual(60_000);
      }

      // Once it completes, the next count is 0 again.
      stray.lastStatus = "STOPPED";
      expect((await h.settle()).state).toBe("running");
      h.clock.now += 60_000;
      await h.reconcile();
      expect(stuckGauge(h)).toEqual([0, []]);
    });

    test("StuckWakes leaves out completed and failed wakes, however old", async () => {
      const h = await harness();
      const release = await asleep(h);
      // Nothing waking: 0 is reported, not nothing.
      expect(stuckGauge(h)).toEqual([0, []]);
      h.ecs.behaviour.set(release, "pull-error");
      await wake(h);
      let row = await h.settle();
      expect([row.state, row.op_kind]).toEqual(["asleep", "sleep"]);
      h.clock.now += 20 * MINUTE;
      await h.rounds(1);
      expect(stuckGauge(h)).toEqual([0, []]);

      h.ecs.behaviour.delete(release);
      await wake(h);
      row = await h.settle();
      expect([row.state, row.op_kind, row.phase]).toEqual(["running", "wake", "steady"]);
      h.clock.now += 20 * MINUTE;
      await h.rounds(1);
      expect(stuckGauge(h)).toEqual([0, []]);
      await expectOneMetricPerOutcome(h);
    });

    test("a DRAINING older deployment (as on ECS) doesn't hold a wake's scale-up", async () => {
      const h = await harness({ wakeFastPath: false });
      await asleep(h);
      const name = await h.serviceName();
      h.ecs.drainRounds = 20;
      const baseline = h.ecs.calls.length;
      const logged = h.logs.length;
      await wake(h);
      expect((await h.settle()).state).toBe("running");
      expect(h.ecs.calls.slice(baseline).filter((c) => c === `UpdateService ${name} desired=1`)).toHaveLength(1);
      expect(h.ecs.abortedPending).toEqual([]);
      // One pass while the predecessor is still ACTIVE; scaled as soon as it drains (not when it's gone, 20 rounds on).
      expect(h.logs.slice(logged).filter((l) => l.includes("still ACTIVE ("))).toHaveLength(1);
    });

    test("a deploy (a new task definition) with older deployments lingering still starts once", async () => {
      const h = await harness();
      await h.deployLive();
      const name = await h.serviceName();
      h.ecs.lingerOlderDeployments = true;
      const baseline = h.ecs.calls.length;
      const release = await h.deployLive();
      expect((await h.service()).serving_release_id).toBe(release);
      const calls = h.ecs.calls.slice(baseline);
      expect(calls.filter((c) => c.endsWith("force"))).toHaveLength(1);
      expect(calls.filter((c) => c === `UpdateService ${name} desired=1`)).toHaveLength(1);
    });

    // §6.8 follow-up, adopted after the cp-v0.1.32 canary (gate 28 s): right after a sleep, a wake scales the existing
    // deployment 0 → 1.
    test("a wake after a sleep takes the fast path: one count-only UpdateService, no new deployment", async () => {
      const h = await harness();
      await asleep(h);
      const name = await h.serviceName();
      const deployment = (await h.service()).deployment_id;
      const baseline = h.ecs.calls.length;
      const created = h.ecs.deploymentsCreated;
      await wake(h);
      const row = await h.settle();
      expect(row.state).toBe("running");
      expect(h.ecs.calls.slice(baseline)).toEqual([`UpdateService ${name} desired=1`]);
      expect(h.ecs.deploymentsCreated - created).toBe(0);
      expect([row.deployment_id, row.start_fast]).toEqual([deployment, 1]);
      expect(h.logs.some((l) => l.includes(`wake fast path: scaling deployment ${deployment} 0 → 1`))).toBe(true);
      expect(h.logs.some((l) => l.includes("(healthy in Cloud Map)"))).toBe(true);
      expect(h.logs.some((l) => l.includes(`0 → 1 (its rollout state: COMPLETED)`))).toBe(true);
      expect(h.logs.some((l) => l.includes("wake op starting → steady") && l.includes("path fast, gate 0 s"))).toBe(
        true,
      );
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({
        path: "fast",
        gate_s: 0,
      });
      expect(h.ecs.running(name)).toHaveLength(1);
    });

    test("without the fast path's preconditions a wake forces a new deployment (two-step start)", async () => {
      const cases: [string, (h: Harness, name: string) => void, string][] = [
        [
          "another deployment listed",
          (h, name) => {
            const svc = h.ecs.services.get(name)!;
            svc.deployments.push({ ...svc.deployment, id: "ecs-svc/other", status: "ACTIVE" });
          },
          "deployment(s) ecs-svc/other (ACTIVE) still listed",
        ],
        [
          "a failed deployment",
          (h, name) => {
            h.ecs.services.get(name)!.deployment.rolloutState = "FAILED";
          },
          "failed",
        ],
      ];
      for (const [what, arrange, reason] of cases) {
        const h = await harness();
        await asleep(h);
        const name = await h.serviceName();
        arrange(h, name);
        const created = h.ecs.deploymentsCreated;
        await wake(h);
        await h.settle(h.appId, 60);
        expect([what, (await h.service()).state]).toEqual([what, "running"]);
        expect([what, h.ecs.deploymentsCreated - created]).toEqual([what, 1]);
        expect([what, h.logs.some((l) => l.includes("wake fast path not possible: ") && l.includes(reason))]).toEqual([
          what,
          true,
        ]);
        expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({ path: "forced" });
        expect(h.logs.some((l) => l.includes("wake op starting → steady") && l.includes("path forced"))).toBe(true);
      }
    });

    // Council round (GPT): the PRIMARY deployment itself must be on the serving revision, not only the service.
    test("a PRIMARY deployment on another revision rules the fast path out", async () => {
      const h = await harness();
      await asleep(h);
      const name = await h.serviceName();
      h.ecs.observeThrough = (o) => ({
        ...o,
        deployments: o.deployments.map((d) =>
          d.status === "PRIMARY" ? { ...d, taskDefinition: `${d.taskDefinition}0` } : d,
        ),
      });
      h.ecs.hooks.set("updateService", async () => {
        h.ecs.observeThrough = null;
        h.ecs.hooks.delete("updateService");
      });
      const created = h.ecs.deploymentsCreated;
      await wake(h);
      expect((await h.settle()).state).toBe("running");
      expect(h.ecs.deploymentsCreated - created).toBe(1);
      expect(h.logs.some((l) => /wake fast path not possible: deployment ecs-svc\/\d+ runs .*:10$/.test(l))).toBe(true);
      expect(h.ecs.calls.some((c) => c.startsWith(`UpdateService ${name} td=`))).toBe(true);
    });

    // Council round (GPT): the reused deployment's earlier tasks are foreign for the safety checks too.
    test("an earlier task of the reused deployment, still stopping, holds the fast path's scale-up until it's down", async () => {
      const h = await harness();
      await asleep(h);
      const name = await h.serviceName();
      const deployment = (await h.service()).deployment_id;
      let earlier: ReturnType<typeof h.ecs.addTask> | null = null;
      h.ecs.hooks.set("listTasks", async () => {
        const row = await h.service();
        if (earlier || !row.start_fast || row.start_scaled) return;
        // Listed after the fast path was chosen: a task of the same deployment from before the start's baseline.
        earlier = h.ecs.addTask(name, {
          taskDefinitionArn: [...h.ecs.taskDefs.keys()][0]!,
          startedBy: deployment,
          lastStatus: "STOPPING",
          desiredStatus: "STOPPED",
          stopCode: "ServiceSchedulerInitiated",
          createdAt: 1,
          stuck: true,
        });
      });
      const baseline = h.ecs.calls.length;
      await wake(h);
      await h.rounds(3);
      h.ecs.hooks.delete("listTasks");
      expect(earlier).not.toBeNull();
      const id = earlier!.taskArn.split("/").pop();
      expect(h.ecs.calls.slice(baseline).filter((c) => c.endsWith("desired=1"))).toEqual([]);
      expect(h.logs.at(-1)).toContain(
        `waiting to scale deployment ${deployment} to 1: task ${id} of this deployment (from before this start) is STOPPING`,
      );
      earlier!.lastStatus = "STOPPED";
      const row = await h.settle();
      expect([row.state, row.start_fast]).toEqual(["running", 1]);
      expect(h.ecs.calls.slice(baseline).filter((c) => c.endsWith("desired=1"))).toHaveLength(1);
    });

    test("EASIER_WAKE_FAST_PATH=0 (WakeFastPath=disabled): every wake forces a new deployment", async () => {
      const h = await harness({ wakeFastPath: false });
      await asleep(h);
      const created = h.ecs.deploymentsCreated;
      await wake(h);
      expect((await h.settle()).state).toBe("running");
      expect(h.ecs.deploymentsCreated - created).toBe(1);
      expect(h.logs.some((l) => l.includes("wake fast path"))).toBe(false);
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({ path: "forced" });
    });

    test("a deploy of a sleeping app (a new revision) takes the two-step start", async () => {
      const h = await harness();
      await asleep(h);
      const created = h.ecs.deploymentsCreated;
      await h.deployLive();
      expect((await h.service()).state).toBe("running");
      expect(h.ecs.deploymentsCreated - created).toBe(1);
      expect(h.logs.some((l) => l.includes("wake fast path"))).toBe(false);
    });

    test("a lost answer to the fast path's scale-up needs no round trip: adopted, or sent again", async () => {
      for (const lost of ["applied", "not applied"] as const) {
        const h = await harness();
        await asleep(h);
        const name = await h.serviceName();
        if (lost === "applied") h.ecs.ambiguousScaleUp = 1;
        else h.ecs.failNext.set("updateService", 1);
        const baseline = h.ecs.calls.length;
        const created = h.ecs.deploymentsCreated;
        await wake(h);
        const row = await h.settle();
        expect([lost, row.state, row.start_fast]).toEqual([lost, "running", 1]);
        expect([lost, h.ecs.deploymentsCreated - created]).toEqual([lost, 0]);
        // Applied once either way: adopted on the next pass (desired 1 seen), or sent again (it was never applied).
        expect([lost, h.ecs.calls.slice(baseline)]).toEqual([lost, [`UpdateService ${name} desired=1`]]);
        expect([lost, h.logs.some((l) => l.includes("starting → stopping"))]).toEqual([lost, false]);
      }
    });

    test("the deployment's earlier tasks, stopped before the wake, never count for the fast path's start", async () => {
      const h = await harness();
      await asleep(h);
      const name = await h.serviceName();
      const deployment = (await h.service()).deployment_id;
      // Failures of the same deployment from before the sleep (ECS lists stopped tasks for about an hour).
      for (const [stopCode, reason] of [
        ["TaskFailedToStart", "CannotPullContainerError: pull image manifest has been retried 5 time(s)"],
        ["EssentialContainerExited", "Task failed container health checks"],
      ]) {
        h.ecs.addTask(name, {
          taskDefinitionArn: [...h.ecs.taskDefs.keys()][0]!,
          startedBy: deployment,
          lastStatus: "STOPPED",
          desiredStatus: "STOPPED",
          stopCode,
          stoppedReason: reason,
          appHealth: "UNHEALTHY",
          exitCode: 1,
          createdAt: 1,
        });
      }
      await wake(h);
      const row = await h.settle();
      expect([row.state, row.start_fast, row.last_error]).toEqual(["running", 1, ""]);
    });

    // Council round 1 (GPT): with no instance registered AWS answers InstanceNotFound, which must not read as
    // "Cloud Map unreadable" (that would complete on ECS's health check alone).
    test("the fast path completes on Cloud Map only (not the old rollout state), within the 10-minute ceiling", async () => {
      const h = await harness();
      await asleep(h);
      h.ecs.discoveryUnlisted = true;
      await wake(h);
      await h.rounds(4);
      await expect(h.ecs.discoveryHealth((await h.service()).discovery_service_arn)).rejects.toMatchObject({
        code: "InstanceNotFound",
      });
      expect((await h.service()).phase).toBe("starting");
      expect(h.logs.some((l) => l.endsWith("(path fast); still waiting: Cloud Map doesn't list it yet"))).toBe(true);
      expect(h.logs.some((l) => l.includes("Cloud Map health unavailable"))).toBe(false);
      let row = await h.service();
      for (let i = 0; i < 15 && !row.wake_retried; i++) {
        await h.rounds(1, 60_000);
        row = await h.service();
      }
      expect([row.phase, row.wake_retried]).toEqual(["stopping", 1]);
      expect(row.last_error).toContain(
        "The app failed to wake (retrying once): The app didn't become healthy within 10",
      );
      // The retry forces a new deployment, which completes on ECS's COMPLETED.
      expect((await h.settle()).state).toBe("running");
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({ path: "forced" });
    });

    // Canary (December 2026, three fast wakes): ECS reported the task HEALTHY to Cloud Map 22–25 s after its own
    // health check passed, and Cloud Map answered HEALTHY 17–27 s after that: ~50 s of a ~100 s wake. The IAP dials the
    // service's DNS name, whose only record (the task's) Route 53 answers from its registration on, healthy or not.
    test("the fast path completes in the pass ECS reports the task HEALTHY when it is Cloud Map's only instance", async () => {
      const h = await harness();
      await asleep(h);
      const name = await h.serviceName();
      h.ecs.discoveryLag = 10_000;
      await wake(h);
      let passesHealthy = 0;
      for (let i = 0; i < 20; i++) {
        await h.reconcile();
        const row = await h.service();
        if (row.phase === "steady") break;
        if (h.ecs.running(name).some((t) => t.healthStatus === "HEALTHY")) passesHealthy++;
        h.ecs.advance();
        h.clock.now += 5_000;
      }
      const row = await h.service();
      expect([row.state, row.start_fast, passesHealthy]).toEqual(["running", 1, 0]);
      expect(h.logs.some((l) => l.includes("is healthy (Cloud Map's only instance, UNHEALTHY: its DNS answers it)"))).toBe(
        true,
      );
      expect(h.logs.some((l) => l.includes("is HEALTHY in ECS"))).toBe(false);
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({
        path: "fast",
        via: "only_instance",
        after_ecs_healthy_s: 0,
      });
    });

    test("CloudMapOnlyInstance=disabled (independent of WakeFastPath): a fast wake waits for Cloud Map's HEALTHY", async () => {
      const h = await harness({ cloudMapOnlyInstance: false });
      await asleep(h);
      h.ecs.discoveryLag = 3;
      const created = h.ecs.deploymentsCreated;
      await wake(h);
      const logged = h.logs.length;
      const row = await h.settle();
      expect([row.state, row.start_fast, h.ecs.deploymentsCreated - created]).toEqual(["running", 1, 0]);
      const logs = h.logs.slice(logged);
      expect(
        logs.filter((l) =>
          l.endsWith("(path fast); still waiting: it is Cloud Map's only instance, UNHEALTHY (CloudMapOnlyInstance disabled: waiting for HEALTHY)"),
        ),
      ).toHaveLength(1);
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({
        path: "fast",
        via: "cloud_map_healthy",
        after_ecs_healthy_s: 15,
      });
    });

    test("with another instance in Cloud Map, the fast path waits for Cloud Map's HEALTHY and logs the split once", async () => {
      const h = await harness();
      await asleep(h);
      h.ecs.discoveryLag = 3;
      h.ecs.discoveryInstances.set("stale-task", "UNHEALTHY");
      await wake(h);
      const logged = h.logs.length;
      const row = await h.settle();
      expect([row.state, row.start_fast]).toEqual(["running", 1]);
      const logs = h.logs.slice(logged);
      const waits = logs.filter((l) => l.includes("is HEALTHY in ECS"));
      expect(waits).toHaveLength(1);
      expect(waits[0]).toMatch(
        /is HEALTHY in ECS \d+ s into the start \(path fast\); still waiting: it is UNHEALTHY in Cloud Map, which also lists stale-task UNHEALTHY$/,
      );
      expect(logs.some((l) => /is healthy \(healthy in Cloud Map; 15 s after ECS reported it HEALTHY\)$/.test(l))).toBe(
        true,
      );
    });

    test("when Cloud Map can't be read, the fast path completes on ECS's health check", async () => {
      const h = await harness();
      await asleep(h);
      h.ecs.discoveryError = new Error("AccessDeniedException: not allowed");
      await wake(h);
      expect((await h.settle()).state).toBe("running");
      expect(h.logs.some((l) => l.includes("(healthy in ECS; Cloud Map unreadable)"))).toBe(true);
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({
        via: "ecs_health_cloud_map_unreadable",
      });
    });

    test("a forced wake records how it completed: deployment_completed", async () => {
      const h = await harness({ wakeFastPath: false });
      await asleep(h);
      await wake(h);
      expect((await h.settle()).state).toBe("running");
      expect(JSON.parse((await audits(h, "app.woke")).at(-1)!.metadata_json)).toMatchObject({
        path: "forced",
        via: "deployment_completed",
        after_ecs_healthy_s: 0,
      });
    });
  });
