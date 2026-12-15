import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleNameFor } from "./cron-rules.ts";
import type { PostgresAdapter } from "./db/adapter.ts";
import { CronScheduler } from "./cron-scheduler.ts";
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
async function harness() {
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
        const many = Array.from({ length: 6 }, (_, i) => ({ ...CLEANUP, name: `c${i}` }));
        expect((await h.deploy(many)).body).toMatchObject({
          error: "quota_exceeded",
          limit: "scheduled_crons",
          max: 5,
        });
        expect(await h.store.releases.list(h.appId)).toHaveLength(0);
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
          h.aws.fire(h.name("cleanup"), new Date(h.clock.now + i * MINUTE));
          await h.drain();
        }
        h.setAnswer(new Error("connection refused"));
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now + 3 * MINUTE));
        await h.drain();
        h.setAnswer(204);
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now + 4 * MINUTE));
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
        // A later firing ran before an earlier one was delivered.
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now));
        await h.drain();
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now - MINUTE));
        await h.drain();
        // EventBridge couldn't deliver one: it's on the dead-letter queue, read by the pass.
        h.aws.fire(h.name("cleanup"), new Date(h.clock.now + MINUTE), { undeliverable: true });
        await h.scheduler.pass();
        expect(h.posts).toHaveLength(1);
        const runs = (await h.status()).crons[0].recent_runs as Array<Record<string, any>>;
        expect(runs.map((r) => r.status).sort()).toEqual(["missed", "missed", "missed", "succeeded"]);
        const details = runs.filter((r) => r.status === "missed").map((r) => r.detail as string);
        expect(details.some((d) => d.includes("20 minutes after its time"))).toBe(true);
        expect(details.some((d) => d.includes("after a later run"))).toBe(true);
        expect(details.some((d) => d.includes("couldn't deliver"))).toBe(true);
        expect(h.aws.depth("dead")).toEqual({ visible: 0, inFlight: 0 });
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
