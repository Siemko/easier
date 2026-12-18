import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleNameFor } from "./cron-rules.ts";
import type { PostgresAdapter } from "./db/adapter.ts";
import { cronSecretFromEnv } from "./cron-runner.ts";
import { CronScheduler, loadCronSchedulerConfig, type CronSchedulerOptions } from "./cron-scheduler.ts";
import { appOrigin, cronRunnerDeps } from "./http/context.ts";
import { createControlPlaneHandler } from "./server.ts";
import { IapSseHub } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";
import { FakeScheduler } from "./testing/fake-scheduler.ts";

/**
 * Scheduled crons end to end on fakes (EventBridge Scheduler and SQS: FakeScheduler; the app behind the IAP: a stubbed
 * fetch): what deploys, rollbacks, pauses and deletes do to schedules, and what becomes of each firing.
 */

const BASE = "http://localhost:4000";
const SECRET = "dev-local-cron-secret";
const MINUTE = 60_000;
let dir: string;
const realFetch = globalThis.fetch;

beforeAll(() => {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  delete process.env["EASIER_CRON_SECRET"];
  dir = mkdtempSync(join(tmpdir(), "easier-crons-test-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Post {
  readonly url: string;
  readonly signature: string;
}

// Also on Postgres when EASIER_TEST_DATABASE_URL is set: each test starts from an empty schema, and closes its pool.
const pgUrl = process.env["EASIER_TEST_DATABASE_URL"];
let databaseUrl: string | undefined;
const pools: PostgresAdapter[] = [];

let n = 0;
async function harness(options: CronSchedulerOptions = {}) {
  if (databaseUrl) {
    const admin = new SQL(databaseUrl);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
  }
  const store = await ControlPlaneStore.open({
    dbPath: ":memory:",
    databaseUrl,
    storageDir: join(dir, `storage-${++n}`),
    appDomain: "localhost",
  });
  if (databaseUrl) pools.push(store.db as PostgresAdapter);
  const clock = { now: Date.now() };
  const aws = new FakeScheduler();
  const logs: string[] = [];
  const scheduler = new CronScheduler(
    store,
    aws,
    cronRunnerDeps(store, undefined, (h) => appOrigin(h, 8080), 2_000),
    {
      now: () => clock.now,
      log: (line) => logs.push(line),
      ...options,
    },
  );
  const handle = createControlPlaneHandler(store, new IapSseHub(store.db), {
    iapPort: 8080,
    webOrigin: "http://localhost:3000",
    cronScheduler: scheduler,
  });
  const login = async (email: string) => {
    const res = await handle(new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email }) }));
    const token = ((await res.json()) as { token: string }).token;
    return async (method: string, path: string, body?: unknown) => {
      const r = await handle(
        new Request(`${BASE}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };
  };
  const api = await login("alice@acme.com");
  const appId = ((await api("POST", "/v1/apps", { name: "jobs" })).body["app"] as { id: string }).id;

  /** Deploys a static site whose easier.toml has these crons; returns the release id. */
  const deploy = async (crons: ReadonlyArray<Record<string, string>>, id = appId) => {
    const toml = crons
      .map(
        (c) =>
          `[[crons]]\n${Object.entries(c)
            .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
            .join("\n")}\n`,
      )
      .join("\n");
    return api("POST", `/v1/apps/${id}/deploy`, { files: { "index.html": "<h1>hi</h1>", "easier.toml": toml } });
  };

  /** The app behind the IAP answers cron POSTs with `answer` (a status, or a thrown network error). */
  const posts: Post[] = [];
  let answer: number | Error = 200;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    posts.push({ url: String(input), signature: headers.get("X-Easier-Cron-Signature") ?? "" });
    if (answer instanceof Error) throw answer;
    return new Response("done", { status: answer });
  }) as typeof fetch;

  /** Takes every message off the runs queue and handles it (what the consume loop does). */
  const drain = async () => {
    for (;;) {
      const messages = await aws.receive("runs", 10, 0, new AbortController().signal);
      if (messages.length === 0) return;
      for (const m of messages) await scheduler.handle(m);
    }
  };
  const status = async (id = appId) => (await api("GET", `/v1/apps/${id}/status`)).body;
  const name = (cron: string, id = appId) => scheduleNameFor(id, cron);
  return {
    store,
    clock,
    aws,
    logs,
    scheduler,
    api,
    login,
    appId,
    deploy,
    posts,
    setAnswer: (a: number | Error) => {
      answer = a;
    },
    drain,
    status,
    name,
  };
}

const DIGEST = { name: "digest", schedule: "0 9 * * 1-5", timezone: "Europe/Warsaw", path: "/__cron/digest" };
const CLEANUP = { name: "cleanup", schedule: "rate(1 hour)", path: "/__cron/cleanup" };

for (const engine of ["sqlite", "postgres"] as const)
  describe.skipIf(engine === "postgres" && !pgUrl)(`scheduled crons, ${engine}`, () => {
    beforeEach(() => {
      databaseUrl = engine === "postgres" ? pgUrl : undefined;
    });
    afterEach(async () => {
      databaseUrl = undefined;
      await Promise.all(pools.splice(0).map((p) => p.close()));
    });

    describe("schedules follow the live release", () => {
      test("a deploy schedules its crons (time zone, EventBridge form); redeploys update and remove them", async () => {
        const h = await harness();
        expect((await h.deploy([DIGEST, CLEANUP])).status).toBe(200);
        expect(await h.scheduler.pass()).toMatchObject({
          written: expect.arrayContaining([h.name("digest"), h.name("cleanup")]),
        });
        expect(h.aws.schedules.get(h.name("digest"))).toMatchObject({
          expression: "cron(0 9 ? * MON,TUE,WED,THU,FRI *)",
          timezone: "Europe/Warsaw",
        });
        expect(h.aws.schedules.get(h.name("cleanup"))).toMatchObject({ expression: "rate(1 hour)", timezone: "UTC" });
        // A pass with nothing changed writes nothing.
        const calls = h.aws.calls.length;
        await h.scheduler.pass();
        expect(h.aws.calls.length).toBe(calls);

        // Changed schedule: updated in place; removed cron: its schedule deleted.
        await h.deploy([{ ...DIGEST, schedule: "30 8 * * *" }]);
        expect(await h.scheduler.pass()).toEqual({
          written: [h.name("digest")],
          deleted: [h.name("cleanup")],
          failed: [],
        });
        expect(h.aws.schedules.get(h.name("digest"))?.expression).toBe("cron(30 8 * * ? *)");
        expect([...h.aws.schedules.keys()]).toEqual([h.name("digest")]);
        expect((await h.store.crons.schedules()).map((r) => [r.cron_name, r.state])).toEqual([["digest", "active"]]);

        // A release without crons: nothing scheduled.
        await h.deploy([]);
        await h.scheduler.pass();
        expect(h.aws.schedules.size).toBe(0);
        expect(await h.store.crons.schedules()).toEqual([]);
      });

      test("rollbacks bring the release's crons back; pause, resume and delete follow the app's state", async () => {
        const h = await harness();
        const first = (await h.deploy([DIGEST])).body["release"].id as string;
        await h.deploy([CLEANUP]);
        await h.scheduler.pass();
        expect([...h.aws.schedules.keys()]).toEqual([h.name("cleanup")]);

        expect((await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: first })).status).toBe(200);
        await h.scheduler.pass();
        expect([...h.aws.schedules.keys()]).toEqual([h.name("digest")]);

        expect((await h.api("POST", `/v1/apps/${h.appId}/quarantine`)).status).toBe(200);
        await h.scheduler.pass();
        expect(h.aws.schedules.size).toBe(0);
        expect((await h.status()).crons[0].scheduling).toMatchObject({ state: "not_scheduled" });

        expect((await h.api("POST", `/v1/apps/${h.appId}/resume`)).status).toBe(200);
        await h.scheduler.pass();
        expect([...h.aws.schedules.keys()]).toEqual([h.name("digest")]);

        expect((await h.api("DELETE", `/v1/apps/${h.appId}`)).status).toBe(200);
        await h.scheduler.pass();
        expect(h.aws.schedules.size).toBe(0);
        expect(await h.store.crons.schedules()).toEqual([]);
        expect(h.aws.calls.filter((c) => c.startsWith("delete"))).toHaveLength(3);
      });

      test("churn across many deploys and two apps leaves exactly the live crons", async () => {
        const h = await harness();
        const other = ((await h.api("POST", "/v1/apps", { name: "other" })).body["app"] as { id: string }).id;
        const variants = [[DIGEST], [DIGEST, CLEANUP], [CLEANUP], [], [{ ...CLEANUP, schedule: "rate(2 hours)" }]];
        for (let i = 0; i < 10; i++) {
          await h.deploy(variants[i % variants.length]!);
          await h.deploy(variants[(i + 2) % variants.length]!, other);
          // Sometimes several deploys land between passes.
          if (i % 3 !== 1) await h.scheduler.pass();
        }
        await h.scheduler.pass();
        const live = new Map<string, string>();
        for (const [id, crons] of [
          [h.appId, variants[9 % variants.length]!],
          [other, variants[11 % variants.length]!],
        ] as const) {
          for (const c of crons) live.set(scheduleNameFor(id, c.name), c.schedule);
        }
        expect([...h.aws.schedules.keys()].sort()).toEqual([...live.keys()].sort());
        expect((await h.store.crons.schedules()).map((r) => r.schedule_name).sort()).toEqual([...live.keys()].sort());
      });

      test("a failed write is visible on the cron, backs off, and is retried; a fixed schedule is written at once", async () => {
        const h = await harness();
        await h.deploy([DIGEST]);
        h.aws.failNext.set("put", 2);
        expect((await h.scheduler.pass()).failed).toEqual([h.name("digest")]);
        expect((await h.status()).crons[0].scheduling).toMatchObject({
          state: "error",
          error: "put failed (injected)",
        });
        // In backoff: not retried yet.
        expect((await h.scheduler.pass()).failed).toEqual([]);
        h.clock.now += 2 * MINUTE;
        expect((await h.scheduler.pass()).failed).toEqual([h.name("digest")]);
        // A change to the cron doesn't wait for the backoff.
        await h.deploy([{ ...DIGEST, schedule: "0 10 * * *" }]);
        expect((await h.scheduler.pass()).written).toEqual([h.name("digest")]);
        expect((await h.status()).crons[0].scheduling).toMatchObject({ state: "active", error: null });
      });

      test("the hourly check rewrites what EventBridge lost and deletes schedules no record knows", async () => {
        const h = await harness();
        await h.deploy([DIGEST]);
        await h.scheduler.pass();
        h.aws.schedules.delete(h.name("digest"));
        await h.aws.putSchedule(
          { name: "app_stray.0000", expression: "rate(1 minute)", timezone: "UTC", input: "{}", description: "" },
          new AbortController().signal,
        );
        h.clock.now += 61 * MINUTE;
        await h.scheduler.pass();
        expect([...h.aws.schedules.keys()]).toEqual([h.name("digest")]);
      });

      test("an unknown schedule isn't deleted once its claim has run out during the reads (council round 3)", async () => {
        const h = await harness();
        await h.deploy([DIGEST]);
        await h.scheduler.pass();
        await h.aws.putSchedule(
          { name: "app_stray.0000", expression: "rate(1 minute)", timezone: "UTC", input: "{}", description: "" },
          new AbortController().signal,
        );
        // The re-read of the stray name's record takes most of the claim (a slow database).
        const schedule = h.store.crons.schedule.bind(h.store.crons);
        h.store.crons.schedule = async (name: string) => {
          if (name === "app_stray.0000") h.clock.now += 2 * MINUTE - 10_000;
          return schedule(name);
        };
        h.clock.now += 61 * MINUTE;
        await h.scheduler.pass();
        expect(h.aws.schedules.has("app_stray.0000")).toBe(true);
        h.store.crons.schedule = schedule;
        // The next hourly check deletes it.
        h.clock.now += 61 * MINUTE;
        await h.scheduler.pass();
        expect(h.aws.schedules.has("app_stray.0000")).toBe(false);
      });

      test("a placeholder left by a task that died mid-claim is cleaned up once the claim runs out", async () => {
        const h = await harness();
        await h.deploy([DIGEST]);
        await h.scheduler.pass();
        const now = h.clock.now;
        expect(await h.store.crons.claimUnknown("app_stray.0000", now + 2 * MINUTE, now)).toBe(true);
        // Never released (the task died). While the claim holds, a pass leaves it.
        await h.scheduler.pass();
        expect(await h.store.crons.schedule("app_stray.0000")).not.toBeNull();
        h.clock.now += 3 * MINUTE;
        await h.scheduler.pass();
        expect(await h.store.crons.schedule("app_stray.0000")).toBeNull();
        expect([...h.aws.schedules.keys()]).toEqual([h.name("digest")]);
      });

      test("pull request previews don't run crons on schedule", async () => {
        const h = await harness();
        await h.deploy([DIGEST]);
        await h.store.db.run(
          "INSERT INTO pr_previews (parent_app_id, repo, pr_number, preview_app_id, created_at, updated_at) VALUES (?, 'github:1', 1, ?, 0, 0)",
          "app_parent",
          h.appId,
        );
        await h.scheduler.pass();
        expect(h.aws.schedules.size).toBe(0);
        expect((await h.status()).crons[0].scheduling.reason).toContain("previews");
      });

      test("deploys check crons when they're scheduled: invalid ones (422) and the plan's limits (402)", async () => {
        const h = await harness();
        const bad = await h.deploy([{ ...DIGEST, schedule: "every monday" }]);
        expect(bad.status).toBe(422);
        expect(bad.body).toMatchObject({ error: "invalid_cron" });
        const often = await h.deploy([{ ...CLEANUP, schedule: "*/5 * * * *" }]);
        expect(often.status).toBe(402);
        expect(often.body).toMatchObject({
          error: "quota_exceeded",
          limit: "cron_min_interval_minutes",
          used: 5,
          max: 15,
        });
        const many = Array.from({ length: 6 }, (_, i) => ({ ...CLEANUP, name: `c${i}`, path: `/__cron/c${i}` }));
        expect((await h.deploy(many)).body).toMatchObject({
          error: "quota_exceeded",
          limit: "scheduled_crons",
          max: 5,
        });
        expect(await h.store.releases.list(h.appId)).toHaveLength(0);
      });

      test("the plan is applied when scheduling: too frequent or beyond the cap isn't scheduled (oldest apps first)", async () => {
        const h = await harness();
        const other = ((await h.api("POST", "/v1/apps", { name: "later" })).body["app"] as { id: string }).id;
        // Created in the same millisecond, apps are ordered by id: make the order certain.
        await h.store.db.run("UPDATE apps SET created_at = ? WHERE id = ?", "2026-01-01T00:00:00.000Z", h.appId);
        await h.store.db.run("UPDATE apps SET created_at = ? WHERE id = ?", "2026-02-01T00:00:00.000Z", other);
        const owner = (await h.store.apps.getById(h.appId))!.owner_user_id;
        const setPlan = (plan: string) => h.store.db.run("UPDATE users SET plan = ? WHERE id = ?", plan, owner);
        // Deployed on a bigger plan (or before the limits, or by two deploys at once), then on Free: 5 crons, 15 min.
        await setPlan("internal");
        const hourly = (name: string) => ({ ...CLEANUP, name, path: `/__cron/${name}` });
        expect((await h.deploy([hourly("a1"), hourly("a2"), hourly("a3"), { ...hourly("fast"), schedule: "rate(5 minutes)" }])).status).toBe(200);
        expect((await h.deploy([hourly("b3"), hourly("b1"), hourly("b2")], other)).status).toBe(200);
        await setPlan("free");
        await h.scheduler.pass();
        // The first app's (created first) every-hour crons, then the later app's by name: 5.
        expect([...h.aws.schedules.keys()].sort()).toEqual(
          [h.name("a1"), h.name("a2"), h.name("a3"), h.name("b1", other), h.name("b2", other)].sort(),
        );
        const byName = (crons: Array<Record<string, any>>) => new Map(crons.map((c) => [c.name, c.scheduling]));
        const first = byName((await h.status()).crons);
        expect(first.get("fast")).toMatchObject({ state: "not_scheduled", over_plan: true });
        expect(first.get("fast").reason).toContain("runs every 5 minutes; the Free plan runs crons at most every 15 minutes");
        expect(first.get("a1")).toMatchObject({ state: "active" });
        const later = byName((await h.status(other)).crons);
        expect(later.get("b3")).toMatchObject({ state: "not_scheduled", over_plan: true });
        expect(later.get("b3").reason).toContain("schedules 5 crons");
        expect(later.get("b1")).toMatchObject({ state: "active" });

        // A cron of the first app goes: the later app's third is scheduled.
        await setPlan("internal");
        await h.deploy([hourly("a1"), hourly("a2")]);
        await setPlan("free");
        await h.scheduler.pass();
        expect(h.aws.schedules.has(h.name("b3", other))).toBe(true);
        expect(h.aws.schedules.has(h.name("a3"))).toBe(false);
        expect(h.aws.schedules.size).toBe(5);
      });

      test("the hourly check leaves alone what another task recorded or wants since it read the records", async () => {
        const h = await harness();
        await h.deploy([DIGEST, CLEANUP]);
        await h.scheduler.pass();
        // As if the records were read before another task's pass recorded both schedules (stale read).
        const real = h.store.crons.schedules.bind(h.store.crons);
        let stale = true;
        h.store.crons.schedules = (async (...args: Parameters<typeof real>) => {
          if (stale) {
            stale = false;
            return [];
          }
          return real(...args);
        }) as typeof real;
        // And one is wanted, but not recorded yet.
        await h.store.db.run("DELETE FROM cron_schedules WHERE schedule_name = ?", h.name("cleanup"));
        h.clock.now += 61 * MINUTE;
        await h.scheduler.pass();
        expect(h.aws.calls.filter((c) => c.startsWith("delete"))).toEqual([]);
        expect([...h.aws.schedules.keys()].sort()).toEqual([h.name("cleanup"), h.name("digest")].sort());
        expect(h.logs.filter((l) => l.includes("no record of it"))).toEqual([]);
      });

      test("an unknown schedule is deleted under a claim: another task can't recreate it meanwhile", async () => {
        const h = await harness();
        await h.deploy([DIGEST]);
        await h.scheduler.pass();
        // The cron goes (a deploy without it), but its schedule is left in EventBridge with no record (as if a task
        // stopped between deleting the record and the schedule): the hourly check will find it unknown.
        await h.deploy([]);
        await h.store.db.run("DELETE FROM cron_schedules");
        expect(h.aws.schedules.has(h.name("digest"))).toBe(true);
        // Another control-plane task, on the same database and group.
        const runner = cronRunnerDeps(h.store, undefined, (x) => appOrigin(x, 8080), 2_000);
        const other = new CronScheduler(h.store, h.aws, runner, {
          now: () => h.clock.now,
          log: (line) => h.logs.push(`[other] ${line}`),
          verifyEveryMs: Number.MAX_SAFE_INTEGER,
        });
        // Right after this task's last read before the delete, a deploy brings the cron back and the other task's pass
        // records it, writes it and would mark it applied.
        const real = h.store.crons.schedule.bind(h.store.crons);
        let raced: Awaited<ReturnType<typeof other.pass>> | null = null;
        h.store.crons.schedule = (async (name: string) => {
          const record = await real(name);
          if (name === h.name("digest") && !raced) {
            await h.deploy([DIGEST]);
            raced = await other.pass();
          }
          return record;
        }) as typeof real;
        h.clock.now += 61 * MINUTE;
        await h.scheduler.pass();
        h.store.crons.schedule = real;
        // The other task couldn't claim it while the delete was under way: it didn't write it, or record it applied.
        expect(raced).toMatchObject({ written: [], failed: [] });
        // Whatever the order, it isn't left recorded as applied while EventBridge lacks it: the next pass (of either
        // task) writes it, and it survives.
        const record = (await h.store.crons.schedule(h.name("digest")))!;
        expect(record.applied === "" || h.aws.schedules.has(h.name("digest"))).toBe(true);
        await other.pass();
        expect(h.aws.schedules.has(h.name("digest"))).toBe(true);
        expect((await h.store.crons.schedule(h.name("digest")))?.state).toBe("active");
        h.clock.now += 61 * MINUTE;
        await h.scheduler.pass();
        expect([...h.aws.schedules.keys()]).toEqual([h.name("digest")]);
        expect((await h.status()).crons[0].scheduling).toMatchObject({ state: "active" });
      });

      test("an unknown schedule is deleted under a claim, and a recorded one can't be claimed that way", async () => {
        const h = await harness();
        await h.deploy([DIGEST]);
        await h.scheduler.pass();
        const now = h.clock.now;
        expect(await h.store.crons.claimUnknown(h.name("digest"), now + MINUTE, now)).toBe(false);
        expect(await h.store.crons.claimUnknown("app_stray.0000", now + MINUTE, now)).toBe(true);
        // While it's held, a pass can't claim it (it would be deleting it as unwanted).
        expect(await h.store.crons.claim("app_stray.0000", now + 2 * MINUTE, now)).toBe(false);
        await h.store.crons.releaseUnknown("app_stray.0000", now + MINUTE);
        expect(await h.store.crons.schedule("app_stray.0000")).toBeNull();
      });
    });

    describe("runs", () => {
      const signatureValid = (post: Post, appId: string, path: string) => {
        const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(post.signature);
        if (!m) return false;
        return createHmac("sha256", SECRET).update(`${m[1]}:${appId}:${path}`).digest("hex") === m[2];
      };

      test("a firing is a signed POST to the cron's path, recorded once however often it's delivered", async () => {
        const h = await harness();
        await h.deploy([DIGEST]);
        await h.scheduler.pass();
        const at = new Date(h.clock.now);
        h.aws.fire(h.name("digest"), at);
        // SQS delivers the same firing twice.
        h.aws.send(
          "runs",
          JSON.parse(JSON.stringify([...h.aws.schedules.values()][0]!.input)).replace(
            "<aws.scheduler.scheduled-time>",
            at.toISOString().replace(/\.\d{3}Z$/, "Z"),
          ),
        );
        await h.drain();
        expect(h.posts).toHaveLength(1);
        expect(h.posts[0]!.url).toBe("http://jobs.localhost:8080/__cron/digest");
        expect(signatureValid(h.posts[0]!, h.appId, "/__cron/digest")).toBe(true);
        expect(h.aws.depth("runs")).toEqual({ visible: 0, inFlight: 0 });
        const cron = (await h.status()).crons[0];
        expect(cron.last_run).toMatchObject({ trigger: "schedule", status: "succeeded", http_status: 200 });
        expect(cron.last_run.scheduled_at).toBe(new Date(Math.floor(at.getTime() / 1000) * 1000).toISOString());
        expect(cron.recent_runs).toHaveLength(1);
        expect(cron.scheduling).toMatchObject({ state: "active", timezone: "Europe/Warsaw" });
      });

      test("failing runs stay visible, each one; the app's log notes when it starts failing and when it recovers", async () => {
        const h = await harness();
        await h.deploy([CLEANUP]);
        await h.scheduler.pass();
        h.setAnswer(500);
        for (let i = 0; i < 3; i++) {
          h.aws.fire(h.name("cleanup"), new Date(h.clock.now - (4 - i) * MINUTE));
          await h.drain();
        }
        h.setAnswer(new Error("connection refused"));
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now - MINUTE));
        await h.drain();
        h.setAnswer(204);
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now));
        await h.drain();
        const runs = (await h.status()).crons[0].recent_runs as Array<Record<string, any>>;
        expect(runs.map((r) => [r.status, r.http_status])).toEqual([
          ["succeeded", 204],
          ["failed", null],
          ["failed", 500],
          ["failed", 500],
          ["failed", 500],
        ]);
        expect(runs[1]!.detail).toContain("connection refused");
        expect(runs[2]!.detail).toBe("The app answered HTTP 500.");
        const log = await h.store.audit.listAppLogs(h.appId);
        // Once when it started failing (not at every failure), once when it recovered.
        expect(
          log
            .filter((e) => e.event_type.startsWith("cron."))
            .map((e) => e.event_type)
            .sort(),
        ).toEqual(["cron.failing", "cron.recovered"]);
      });

      test("late, superseded and undeliverable firings are recorded as missed, without running", async () => {
        const h = await harness();
        await h.deploy([CLEANUP]);
        await h.scheduler.pass();
        // Taken off the queue 20 minutes after its time (the control plane was down).
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now - 20 * MINUTE));
        await h.drain();
        // A later firing ran (2 minutes ago) before an earlier one was delivered.
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now));
        await h.drain();
        h.clock.now += 2 * MINUTE;
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now - 3 * MINUTE));
        await h.drain();
        // Its delivery failed: it's on the dead-letter queue, read by the pass, its attributes logged.
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now + MINUTE), {
          undeliverable: true,
          attributes: { ERROR_CODE: "AWS.SQS.AccessDenied", ERROR_MESSAGE: "not allowed", SCHEDULE_ARN: "arn:x" },
        });
        await h.scheduler.pass();
        expect(h.posts).toHaveLength(1);
        const runs = (await h.status()).crons[0].recent_runs as Array<Record<string, any>>;
        expect(runs.map((r) => r.status).sort()).toEqual(["missed", "missed", "missed", "succeeded"]);
        const details = runs.filter((r) => r.status === "missed").map((r) => r.detail as string);
        expect(details.some((d) => d.includes("20 minutes after its time"))).toBe(true);
        expect(details.some((d) => d.includes("after a later run"))).toBe(true);
        expect(details).toContain("Delivery failed (AWS.SQS.AccessDenied); it didn't run.");
        expect(h.aws.depth("dead")).toEqual({ visible: 0, inFlight: 0 });
        const logged = h.logs.find((l) => l.startsWith("[crons] dead-letter message"))!;
        expect(logged).toContain('"ERROR_CODE":"AWS.SQS.AccessDenied"');
        // The body (its token) isn't logged.
        expect(logged).not.toContain("token");
      });

      test("forged messages, and firings of schedules no longer wanted, never run", async () => {
        const h = await harness();
        await h.deploy([CLEANUP]);
        await h.scheduler.pass();
        const input = JSON.parse(h.aws.schedules.get(h.name("cleanup"))!.input) as Record<string, string>;
        h.aws.send("runs", JSON.stringify({ ...input, token: "0".repeat(64), scheduled_at: new Date().toISOString() }));
        h.aws.send("runs", JSON.stringify({ ...input, app_id: "app_other", scheduled_at: new Date().toISOString() }));
        h.aws.send("runs", "not json");
        await h.drain();
        expect(h.posts).toHaveLength(0);
        expect(h.logs.filter((l) => l.includes("token doesn't match"))).toHaveLength(2);
        // The cron was removed by a deploy the pass hasn't caught up with: its firing is dropped.
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now));
        await h.deploy([DIGEST]);
        await h.drain();
        expect(h.posts).toHaveLength(0);
        expect((await h.status()).crons[0].recent_runs).toEqual([]);
      });

      test("messages without a valid scheduled_at, out of range, or of no recorded schedule are refused", async () => {
        const h = await harness();
        await h.deploy([CLEANUP]);
        await h.scheduler.pass();
        const input = JSON.parse(h.aws.schedules.get(h.name("cleanup"))!.input) as Record<string, unknown>;
        const iso = (ms: number) => new Date(ms).toISOString();
        const bodies = [
          { ...input, scheduled_at: undefined },
          { ...input, scheduled_at: "<aws.scheduler.scheduled-time>" },
          { ...input, scheduled_at: "tomorrow" },
          { ...input, scheduled_at: 1_700_000_000_000 },
          { ...input, scheduled_at: iso(h.clock.now + 3 * MINUTE) },
          { ...input, scheduled_at: iso(h.clock.now - 25 * 60 * MINUTE) },
        ];
        for (const body of bodies) {
          h.aws.send("runs", JSON.stringify(body));
          h.aws.send("dead", JSON.stringify(body));
        }
        await h.drain();
        await h.scheduler.pass();
        expect(h.posts).toHaveLength(0);
        expect(await h.store.db.all("SELECT * FROM cron_runs")).toEqual([]);
        expect(h.logs.filter((l) => l.includes("no valid scheduled_at"))).toHaveLength(8);
        expect(h.logs.filter((l) => l.includes("out of range"))).toHaveLength(4);
        expect(h.aws.depth("runs")).toEqual({ visible: 0, inFlight: 0 });
        expect(h.aws.depth("dead")).toEqual({ visible: 0, inFlight: 0 });

        // Within the window but late: not run, recorded as missed (as before). Up to 2 minutes ahead: run.
        h.aws.send("runs", JSON.stringify({ ...input, scheduled_at: iso(h.clock.now - 23 * 60 * MINUTE) }));
        h.aws.send("runs", JSON.stringify({ ...input, scheduled_at: iso(h.clock.now + MINUTE) }));
        await h.drain();
        expect(h.posts).toHaveLength(1);
        expect(((await h.status()).crons[0].recent_runs as Array<{ status: string }>).map((r) => r.status)).toEqual([
          "succeeded",
          "missed",
        ]);

        // A schedule with no record here (its record was removed): its messages are refused.
        await h.store.db.run("DELETE FROM cron_schedules");
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now - 2 * MINUTE));
        await h.drain();
        expect(h.posts).toHaveLength(1);
        expect(h.logs.some((l) => l.includes("no such schedule here"))).toBe(true);
      });

      test("firings of a short backlog handled side by side, later ones first, all run", async () => {
        const h = await harness();
        await h.deploy([CLEANUP]);
        await h.scheduler.pass();
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now - MINUTE));
        await h.drain();
        // The earlier firing, handled right after (its later one started just now): run too, not superseded.
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now - 2 * MINUTE));
        await h.drain();
        expect(h.posts).toHaveLength(2);
        const runs = (await h.status()).crons[0].recent_runs as Array<{ status: string }>;
        expect(runs.map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
      });

      test("a later firing recorded as missed (dead-letter queue) doesn't supersede an older, late one", async () => {
        const h = await harness();
        await h.deploy([CLEANUP]);
        await h.scheduler.pass();
        const older = new Date(h.clock.now - MINUTE);
        // The later firing's delivery failed: the pass records it as missed.
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now), { undeliverable: true });
        await h.scheduler.pass();
        // The older firing arrives a few minutes late, well after the missed one was recorded: it still runs.
        h.clock.now += 4 * MINUTE;
        h.aws.fire(h.name("cleanup"), older);
        await h.drain();
        expect(h.posts).toHaveLength(1);
        const runs = (await h.status()).crons[0].recent_runs as Array<{ status: string; detail: string }>;
        expect(runs.map((r) => r.status)).toEqual(["missed", "succeeded"]);
        expect(runs[0]!.detail).toContain("Delivery failed");
      });

      test("a missed firing delivered again notes the cron failing once", async () => {
        const h = await harness();
        await h.deploy([CLEANUP]);
        await h.scheduler.pass();
        const at = new Date(h.clock.now - 20 * MINUTE);
        h.aws.fire(h.name("cleanup"), at);
        await h.drain();
        // SQS delivers it again (its delete was lost): already recorded, so no second note.
        h.aws.fire(h.name("cleanup"), at);
        await h.drain();
        const runs = (await h.status()).crons[0].recent_runs as Array<{ status: string }>;
        expect(runs.map((r) => r.status)).toEqual(["missed"]);
        const log = await h.store.audit.listAppLogs(h.appId);
        expect(log.filter((e) => e.event_type === "cron.failing")).toHaveLength(1);
      });

      test("a firing delayed by the backlog still runs after a brief failure to read the queue", async () => {
        const h = await harness({ maxInFlight: 1, receiveRetryMs: 5 });
        const second = { ...CLEANUP, name: "second", path: "/__cron/second" };
        await h.deploy([CLEANUP, second]);
        await h.scheduler.pass();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const urls: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
          urls.push(String(input));
          if (urls.length === 1) await gate;
          return new Response("done", { status: 200 });
        }) as typeof fetch;
        h.scheduler.start();
        try {
          await Bun.sleep(60);
          const at = new Date(h.clock.now + 1_000);
          h.aws.fire(h.name("cleanup"), at);
          h.aws.fire(h.name("second"), at);
          for (let i = 0; i < 100 && urls.length === 0; i++) await Bun.sleep(10);
          expect(urls).toHaveLength(1);
          // 20 minutes busy with the one run; then the next receive fails once (a network blip) and is retried.
          h.clock.now += 20 * MINUTE;
          h.aws.failNext.set("receive", 1);
          release();
          for (let i = 0; i < 100 && urls.length < 2; i++) await Bun.sleep(10);
          expect(urls).toHaveLength(2);
        } finally {
          await h.scheduler.stop();
        }
        expect(h.logs.some((l) => l.includes("reading the runs queue failed"))).toBe(true);
        const crons = (await h.status()).crons as Array<Record<string, any>>;
        expect(crons.map((c) => c.last_run?.status)).toEqual(["succeeded", "succeeded"]);
      });

      test("receives failing for over a minute end the backlog allowance: what waited is late, not busy", async () => {
        const h = await harness({ receiveRetryMs: 5 });
        await h.deploy([CLEANUP]);
        await h.scheduler.pass();
        h.scheduler.start();
        const failures = () => h.logs.filter((l) => l.includes("reading the runs queue failed")).length;
        try {
          await Bun.sleep(60);
          h.aws.failNext.set("receive", 1_000_000);
          for (let i = 0; i < 100 && failures() === 0; i++) await Bun.sleep(10);
          // After the task started taking runs (whole seconds, as Scheduler sends): without the outage, a backlog.
          h.aws.fire(h.name("cleanup"), new Date(h.clock.now + 1_000));
          // 20 minutes of failed receives.
          h.clock.now += 20 * MINUTE;
          const seen = failures();
          for (let i = 0; i < 100 && failures() === seen; i++) await Bun.sleep(10);
          h.aws.failNext.set("receive", 0);
          for (let i = 0; i < 200; i++) {
            if (await h.store.db.get("SELECT 1 AS x FROM cron_runs")) break;
            await Bun.sleep(10);
          }
        } finally {
          await h.scheduler.stop();
        }
        expect(h.posts).toHaveLength(0);
        const run = (await h.status()).crons[0].last_run;
        expect(run).toMatchObject({ status: "missed" });
        expect(run.detail).toContain("wasn't taking runs");
      });

      test("a firing delayed by the task's own backlog (it was taking runs, just busy) still runs", async () => {
        const h = await harness({ maxInFlight: 1 });
        const second = { ...CLEANUP, name: "second", path: "/__cron/second" };
        await h.deploy([CLEANUP, second]);
        await h.scheduler.pass();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const urls: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
          urls.push(String(input));
          if (urls.length === 1) await gate;
          return new Response("done", { status: 200 });
        }) as typeof fetch;
        h.scheduler.start();
        try {
          // Taking runs (an empty receive) before the firings.
          await Bun.sleep(60);
          const at = new Date(h.clock.now + 1_000);
          h.aws.fire(h.name("cleanup"), at);
          h.aws.fire(h.name("second"), at);
          for (let i = 0; i < 100 && urls.length === 0; i++) await Bun.sleep(10);
          expect(urls).toHaveLength(1);
          // The one run in flight takes 20 minutes (as a burst of slow runs would): the second waits in the queue.
          h.clock.now += 20 * MINUTE;
          release();
          for (let i = 0; i < 100 && urls.length < 2; i++) await Bun.sleep(10);
          expect(urls).toHaveLength(2);
        } finally {
          await h.scheduler.stop();
        }
        const crons = (await h.status()).crons as Array<Record<string, any>>;
        expect(crons.map((c) => c.last_run?.status)).toEqual(["succeeded", "succeeded"]);
      });

      test("a run cut short (the task stopped) is recorded as missed and not run again", async () => {
        const h = await harness();
        await h.deploy([CLEANUP]);
        await h.store.crons.startRun({
          appId: h.appId,
          cronName: "cleanup",
          trigger: "schedule",
          runKey: "schedule:test:1",
          scheduledAt: h.clock.now - 10 * MINUTE,
          now: h.clock.now - 10 * MINUTE,
        });
        await h.scheduler.pass();
        const run = (await h.status()).crons[0].last_run;
        expect(run).toMatchObject({ status: "missed" });
        expect(run.detail).toContain("Interrupted");
      });

      test("Run now is recorded with who ran it; viewers don't see who", async () => {
        const h = await harness();
        await h.deploy([CLEANUP]);
        const res = await h.api("POST", `/v1/apps/${h.appId}/crons/cleanup/run`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ok: true, status: 200 });
        expect((await h.status()).crons[0].last_run).toMatchObject({
          trigger: "manual",
          status: "succeeded",
          actor_email: "alice@acme.com",
        });
      });

      test("started, a deploy's kick schedules its crons within seconds, and firings are taken off the queue", async () => {
        const h = await harness();
        h.scheduler.start();
        try {
          await h.deploy([CLEANUP]);
          for (let i = 0; i < 100 && !h.aws.schedules.has(h.name("cleanup")); i++) await Bun.sleep(50);
          expect(h.aws.schedules.has(h.name("cleanup"))).toBe(true);
          h.aws.fire(h.name("cleanup"), new Date());
          for (let i = 0; i < 100 && h.posts.length === 0; i++) await Bun.sleep(20);
          expect(h.posts).toHaveLength(1);
        } finally {
          await h.scheduler.stop();
        }
      });
    });
  });

describe("configuration", () => {
  test("the development cron secret is refused once crons run on a schedule, whatever NODE_ENV says", () => {
    expect(cronSecretFromEnv({})).toBe("dev-local-cron-secret");
    expect(cronSecretFromEnv({ NODE_ENV: "production" })).toBe("");
    expect(cronSecretFromEnv({ EASIER_CRON_SCHEDULER: "enabled" })).toBe("");
    expect(cronSecretFromEnv({ EASIER_CRON_SCHEDULER: "enabled", NODE_ENV: "development" })).toBe("");
    expect(cronSecretFromEnv({ EASIER_CRON_SCHEDULER: "enabled", EASIER_CRON_SECRET: "dev-local-cron-secret" })).toBe("");
    expect(cronSecretFromEnv({ EASIER_CRON_SCHEDULER: "enabled", EASIER_CRON_SECRET: "s3cret" })).toBe("s3cret");
    const env = {
      EASIER_CRON_SCHEDULER: "enabled",
      AWS_REGION: "eu-west-1",
      EASIER_CRON_SCHEDULE_GROUP: "easier-x-crons",
      EASIER_CRON_QUEUE_URL: "https://sqs/q",
      EASIER_CRON_QUEUE_ARN: "arn:q",
      EASIER_CRON_DLQ_URL: "https://sqs/d",
      EASIER_CRON_DLQ_ARN: "arn:d",
      EASIER_CRON_SCHEDULER_ROLE_ARN: "arn:r",
    };
    expect(() => loadCronSchedulerConfig(env, cronSecretFromEnv(env))).toThrow("not the development default");
    expect(loadCronSchedulerConfig(env, "s3cret")?.maxInFlight).toBe(64);
    expect(loadCronSchedulerConfig({ ...env, EASIER_CRON_MAX_IN_FLIGHT: "128" }, "s3cret")?.maxInFlight).toBe(128);
    expect(() => loadCronSchedulerConfig({ ...env, EASIER_CRON_MAX_IN_FLIGHT: "0" }, "s3cret")).toThrow(
      "EASIER_CRON_MAX_IN_FLIGHT",
    );
    expect(loadCronSchedulerConfig({}, "")).toBeNull();
  });
});
