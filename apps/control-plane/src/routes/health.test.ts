import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbAdapter, PostgresAdapter } from "../db/adapter.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";
import pkg from "../../package.json" with { type: "json" };
import { controlPlaneVersion, StalledReaderCheck } from "./health.ts";

const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { error, warn } = console;
  console.error = () => {};
  console.warn = () => {};
  return fn().finally(() => {
    console.error = error;
    console.warn = warn;
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Polls `condition` until it holds; fails after `timeoutMs`. */
async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await Bun.sleep(10);
  }
}

describe("StalledReaderCheck", () => {
  /** Every check probes unless `probeReuseMs` says otherwise. */
  function harness(probe: () => Promise<unknown> = async () => undefined, probeReuseMs = 0) {
    const state = { stalled: false, now: 0, probes: 0 };
    const check = new StalledReaderCheck({
      isStalled: () => state.stalled,
      probe: () => {
        state.probes += 1;
        return probe();
      },
      unhealthyAfterMs: 180_000,
      probeGuardMs: 20,
      probeReuseMs,
      now: () => state.now,
    });
    return { state, check: { brokenFor: () => quietly(() => check.brokenFor()) } };
  }

  test("no database query while the reader isn't stalled", async () => {
    const { state, check } = harness();
    expect(await check.brokenFor()).toBeNull();
    state.now += 600_000;
    expect(await check.brokenFor()).toBeNull();
    expect(state.probes).toBe(0);
  });

  test("unhealthy once the database has answered for the limit while the reader stayed stalled", async () => {
    const { state, check } = harness();
    state.stalled = true;
    expect(await check.brokenFor()).toBeNull();
    state.now += 179_000;
    expect(await check.brokenFor()).toBeNull();
    state.now += 1_000;
    expect(await check.brokenFor()).toBe(180_000);
    expect(state.probes).toBe(3);
  });

  test("a failed probe means the database: healthy, and the grace starts over when it answers again", async () => {
    let answers = true;
    const { state, check } = harness(async () => {
      if (!answers) throw new Error("connection refused");
    });
    state.stalled = true;
    await check.brokenFor();
    state.now += 170_000;
    answers = false;
    expect(await check.brokenFor()).toBeNull();
    // An outage longer than the grace: the first answer after it starts the grace, it doesn't fail the check.
    state.now += 600_000;
    expect(await check.brokenFor()).toBeNull();
    answers = true;
    expect(await check.brokenFor()).toBeNull();
    state.now += 179_000;
    expect(await check.brokenFor()).toBeNull();
    state.now += 1_000;
    expect(await check.brokenFor()).toBe(180_000);
  });

  test("a probe that doesn't answer counts as the database, and isn't joined by another", async () => {
    const { state, check } = harness(() => new Promise(() => {}));
    state.stalled = true;
    expect(await check.brokenFor()).toBeNull();
    state.now += 600_000;
    expect(await check.brokenFor()).toBeNull();
    expect(state.probes).toBe(1);
  });

  test("checks in a row share one probe's result for the reuse window, its failures too", async () => {
    let answers = true;
    const { state, check } = harness(async () => {
      if (!answers) throw new Error("connection refused");
    }, 5_000);
    state.stalled = true;
    for (let i = 0; i < 20; i++) expect(await check.brokenFor()).toBeNull();
    expect(state.probes).toBe(1);
    state.now += 4_999;
    answers = false;
    await check.brokenFor();
    expect(state.probes).toBe(1);
    state.now += 1;
    expect(await check.brokenFor()).toBeNull();
    expect(state.probes).toBe(2);
    // The failure stands for the window too: an answer right after it doesn't start the grace.
    answers = true;
    await check.brokenFor();
    expect(state.probes).toBe(2);
    state.now += 5_000;
    expect(await check.brokenFor()).toBeNull();
    expect(state.probes).toBe(3);
    state.now += 180_000;
    expect(await check.brokenFor()).toBe(180_000);
    expect(state.probes).toBe(4);
  });

  test("a new stall doesn't reuse a probe from before the reader recovered", async () => {
    const { state, check } = harness(async () => undefined, 5_000);
    state.stalled = true;
    await check.brokenFor();
    state.stalled = false;
    await check.brokenFor();
    state.stalled = true;
    await check.brokenFor();
    expect(state.probes).toBe(2);
  });

  test("a probe still running is joined, not counted as reusable, until it finishes", async () => {
    const gate = deferred();
    const { state, check } = harness(() => gate.promise, 5_000);
    state.stalled = true;
    // Past the 20 ms guard: no answer, which counts as the database; the probe keeps running.
    expect(await check.brokenFor()).toBeNull();
    expect(await check.brokenFor()).toBeNull();
    expect(state.probes).toBe(1);
    gate.resolve();
    await Bun.sleep(0);
    state.now += 4_000;
    await check.brokenFor();
    expect(state.probes).toBe(1);
  });

  test("a probe finishing after the reader recovered isn't reused by the next stall", async () => {
    const gate = deferred();
    const { state, check } = harness(() => gate.promise, 5_000);
    state.stalled = true;
    await check.brokenFor(); // past the guard; the probe keeps running
    state.stalled = false;
    await check.brokenFor();
    gate.resolve();
    await Bun.sleep(0);
    state.stalled = true;
    await check.brokenFor();
    expect(state.probes).toBe(2);
  });

  test("a probe from an earlier stall finishing during the next one isn't kept for it", async () => {
    const gate = deferred();
    const { state, check } = harness(() => gate.promise, 5_000);
    state.stalled = true;
    await check.brokenFor(); // stall A's probe, still running
    state.stalled = false;
    await check.brokenFor(); // A is over
    state.stalled = true; // B starts; A's probe finishes during it
    gate.resolve();
    await Bun.sleep(0);
    await check.brokenFor();
    expect(state.probes).toBe(2);
  });

  test("a reader that recovers while the probe runs is healthy", async () => {
    const state = { stalled: true };
    const check = new StalledReaderCheck({
      isStalled: () => state.stalled,
      probe: async () => {
        state.stalled = false; // the reader's read went through while the probe ran
      },
      unhealthyAfterMs: 0,
    });
    expect(await quietly(() => check.brokenFor())).toBeNull();
  });
});

describe("controlPlaneVersion", () => {
  test("is the image's EASIER_VERSION (set by the Deploy workflow from cp_version)", () => {
    expect(controlPlaneVersion({ EASIER_VERSION: "0.1.65" })).toBe("0.1.65");
  });

  test("falls back to package.json's version when it is unset or empty (a local run, a build without the arg)", () => {
    expect(controlPlaneVersion({})).toBe(pkg.version);
    expect(controlPlaneVersion({ EASIER_VERSION: "" })).toBe(pkg.version);
    expect(controlPlaneVersion({ EASIER_VERSION: "  " })).toBe(pkg.version);
  });
});

describe("GET /healthz", () => {
  async function setup(databaseUrl?: string) {
    const dir = mkdtempSync(join(tmpdir(), "easier-health-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: join(dir, "storage") });
    if (store.db.kind === "postgres") cleanups.push(() => (store.db as PostgresAdapter).close());
    return store;
  }

  /** A hub reading `db`; after `hangReads()` its outbox reads hang (a broken task) while all else goes to `db`. */
  function hubOver(db: DbAdapter) {
    let hung = false;
    const reader: DbAdapter = {
      kind: db.kind,
      exec: (sql) => db.exec(sql),
      get: (sql, ...params) => db.get(sql, ...params),
      all: (sql, ...params) => (hung ? new Promise(() => {}) : db.all(sql, ...params)),
      run: (sql, ...params) => db.run(sql, ...params),
      transaction: (fn) => db.transaction(fn),
    };
    const sse = new IapSseHub(reader, { stallResyncMs: 50 });
    cleanups.push(() => sse.stop(10));
    return { sse, hangReads: () => (hung = true) };
  }

  function client(store: ControlPlaneStore, sse: IapSseHub) {
    const handle = createControlPlaneHandler(store, sse, {
      iapPort: 8080,
      webOrigin: "http://localhost:3000",
      stalledReaderUnhealthyMs: 100,
    });
    return async () => {
      const res = await handle(new Request("http://localhost:4000/healthz"));
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
  }

  /** Checks `/healthz` for `ms` (well past the 100 ms grace): every answer must be 200. */
  async function staysHealthy(healthz: () => Promise<{ status: number }>, ms: number): Promise<number> {
    const end = Date.now() + ms;
    let checks = 0;
    while (Date.now() < end || checks < 3) {
      expect((await healthz()).status).toBe(200);
      checks += 1;
      await Bun.sleep(20);
    }
    return checks;
  }

  test("503 once the reader has stayed stalled with the database answering for the limit", async () => {
    const store = await setup();
    const { sse, hangReads } = hubOver(store.db);
    const healthz = client(store, sse);
    expect(await healthz()).toMatchObject({
      status: 200,
      body: { ok: true, db: "sqlite", version: controlPlaneVersion() },
    });
    await quietly(async () => {
      await sse.start();
      hangReads();
      await until(() => sse.isStalled());
      let last = await healthz();
      await until(async () => (last = await healthz()).status !== 200);
      expect(last).toMatchObject({ status: 503, body: { ok: false, error: "outbox_reader_stalled" } });
    });
  });

  test("stays 200 while the reader is stalled because the database doesn't answer", async () => {
    const store = await setup();
    const { sse, hangReads } = hubOver(store.db);
    const healthz = client(store, sse);
    await quietly(async () => {
      await sse.start();
      hangReads();
      (store.db as { get: DbAdapter["get"] }).get = () => Promise.reject(new Error("connection refused"));
      await until(() => sse.isStalled());
      await staysHealthy(healthz, 600);
    });
  });

  describe.skipIf(!databaseUrl)("on Postgres", () => {
    async function emptySchema(): Promise<void> {
      const admin = new SQL(databaseUrl!);
      await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
      await admin.close();
    }

    test("stays 200 while a lock on the outbox blocks every reader, this task's and the probe's", async () => {
      await emptySchema();
      const store = await setup(databaseUrl);
      const { sse } = hubOver(store.db);
      const healthz = client(store, sse);
      const admin = new SQL(databaseUrl!);
      cleanups.push(() => admin.close());
      await quietly(async () => {
        await sse.start();
        const locked = deferred();
        const release = deferred();
        const holder = admin.begin(async (tx) => {
          await tx.unsafe("LOCK TABLE iap_events IN ACCESS EXCLUSIVE MODE");
          locked.resolve();
          await release.promise;
        });
        cleanups.push(async () => {
          release.resolve();
          await holder;
        });
        await locked.promise;
        await until(() => sse.isStalled());
        // Each probe waits for the lock until its own 2 s limit.
        expect(await staysHealthy(healthz, 600)).toBeGreaterThanOrEqual(3);
      });
    }, 30_000);

    test("503 after the limit when the task's pool is stuck but a fresh connection answers", async () => {
      await emptySchema();
      const store = await setup(databaseUrl);
      const { sse } = hubOver(store.db);
      const healthz = client(store, sse);
      await quietly(async () => {
        await sse.start();
        // Every pooled query hangs from now on (half-open sockets, say).
        const stuck = () => new Promise<never>(() => {});
        Object.assign(store.db, { get: stuck, all: stuck, run: stuck, exec: stuck });
        await until(() => sse.isStalled());
        let last = await healthz();
        await until(async () => (last = await healthz()).status !== 200);
        expect(last).toMatchObject({ status: 503, body: { error: "outbox_reader_stalled" } });
      });
    }, 30_000);
  });
});
