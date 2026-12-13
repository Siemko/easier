import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbAdapter } from "../db/adapter.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";
import { StalledReaderCheck } from "./health.ts";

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

describe("StalledReaderCheck", () => {
  function harness(ping: () => Promise<unknown> = async () => undefined) {
    const state = { stalled: false, now: 0, pings: 0 };
    const check = new StalledReaderCheck({
      isStalled: () => state.stalled,
      ping: () => {
        state.pings += 1;
        return ping();
      },
      unhealthyAfterMs: 180_000,
      pingTimeoutMs: 50,
      now: () => state.now,
    });
    return { state, check };
  }

  test("healthy without querying the database while the reader isn't stalled, or not for long", async () => {
    const { state, check } = harness();
    expect(await check.brokenFor()).toBeNull();
    state.stalled = true;
    expect(await check.brokenFor()).toBeNull();
    state.now += 179_000;
    expect(await check.brokenFor()).toBeNull();
    expect(state.pings).toBe(0);
  });

  test("unhealthy once stalled for the limit while the database answers", async () => {
    const { state, check } = harness();
    state.stalled = true;
    await check.brokenFor();
    state.now += 180_000;
    expect(await quietly(() => check.brokenFor())).toBe(180_000);
    expect(state.pings).toBe(1);
  });

  test("healthy during a database outage: the ping fails or hangs", async () => {
    const failing = harness(() => Promise.reject(new Error("connection refused")));
    failing.state.stalled = true;
    await failing.check.brokenFor();
    failing.state.now += 600_000;
    expect(await quietly(() => failing.check.brokenFor())).toBeNull();

    const hung = harness(() => new Promise(() => {}));
    hung.state.stalled = true;
    await hung.check.brokenFor();
    hung.state.now += 600_000;
    const started = Date.now();
    expect(await quietly(() => hung.check.brokenFor())).toBeNull();
    expect(await quietly(() => hung.check.brokenFor())).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(hung.state.pings).toBe(1); // the hung ping isn't joined by another
  });

  test("a recovered reader starts a later stall's grace over", async () => {
    const { state, check } = harness();
    state.stalled = true;
    await check.brokenFor();
    state.now += 170_000;
    state.stalled = false;
    expect(await check.brokenFor()).toBeNull();
    state.stalled = true;
    state.now += 10_000;
    expect(await check.brokenFor()).toBeNull();
    expect(state.pings).toBe(0);
  });
});

describe("GET /healthz", () => {
  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), "easier-health-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
    // The reader's outbox reads hang; everything else (the pool's SELECT 1 included) works.
    const hungReader: DbAdapter = {
      kind: store.db.kind,
      exec: (sql) => store.db.exec(sql),
      get: (sql, ...params) => store.db.get(sql, ...params),
      all: () => new Promise(() => {}),
      run: (sql, ...params) => store.db.run(sql, ...params),
      transaction: (fn) => store.db.transaction(fn),
    };
    const sse = new IapSseHub(hungReader, { stallResyncMs: 40 });
    cleanups.push(() => sse.stop(10));
    const handle = createControlPlaneHandler(store, sse, {
      iapPort: 8080,
      webOrigin: "http://localhost:3000",
      stalledReaderUnhealthyMs: 100,
    });
    const healthz = async () => {
      const res = await handle(new Request("http://localhost:4000/healthz"));
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    return { store, sse, healthz };
  }

  test("200 while the reader works; 503 once it has been stalled for the limit while the database answers", async () => {
    const { sse, healthz } = await setup();
    expect(await healthz()).toMatchObject({ status: 200, body: { ok: true, db: "sqlite" } });
    await quietly(async () => {
      await sse.start();
      await Bun.sleep(80); // the reader is stalled now
      expect(sse.isStalled()).toBe(true);
      expect((await healthz()).status).toBe(200); // first seen stalled: grace
      await Bun.sleep(120);
      expect(await healthz()).toMatchObject({
        status: 503,
        body: { ok: false, error: "outbox_reader_stalled" },
      });
    });
  });

  test("stays 200 while the reader is stalled because the database doesn't answer", async () => {
    const { store, sse, healthz } = await setup();
    await quietly(async () => {
      await sse.start();
      (store.db as { get: DbAdapter["get"] }).get = () => Promise.reject(new Error("connection refused"));
      await Bun.sleep(80);
      expect(sse.isStalled()).toBe(true);
      await healthz();
      await Bun.sleep(120);
      expect(await healthz()).toMatchObject({ status: 200, body: { ok: true } });
    });
  });
});
