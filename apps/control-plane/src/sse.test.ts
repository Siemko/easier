import { afterEach, describe, expect, jest, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IapSnapshot, IapSyncEvent } from "@easier/schema";
import type { DbAdapter, PostgresAdapter } from "./db/adapter.ts";
import { appendResyncMarker, IapSseHub, OutboxCursor, type OutboxRow } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";

interface Frame {
  readonly id?: number;
  readonly event: string;
  readonly data: { readonly type?: string; readonly app_id?: string };
}

function emptySnapshot(envId: string): () => Promise<IapSnapshot> {
  return async () => ({ env_id: envId, routes: [], acls: [], revoked_users: {} });
}

function del(appId: string): IapSyncEvent {
  return { type: "route.delete", app_id: appId };
}

function sseReader(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buf = "";
  let ended = false;
  let inflight: ReturnType<typeof reader.read> | null = null;

  const readOnce = async (deadline: number): Promise<void> => {
    inflight ??= reader.read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((r) => (timer = setTimeout(() => r(null), Math.max(0, deadline - Date.now()))));
    const res = await Promise.race([inflight, timeout]);
    clearTimeout(timer);
    if (!res) throw new Error(`timed out waiting for SSE frames; got ${JSON.stringify(frames)}`);
    inflight = null;
    if (res.done) {
      ended = true;
      return;
    }
    buf += decoder.decode(res.value, { stream: true });
    for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
      const lines = buf.slice(0, i).split("\n");
      buf = buf.slice(i + 2);
      const field = (name: string) => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
      const event = field("event");
      if (!event) continue;
      const id = field("id");
      frames.push({ event, data: JSON.parse(field("data")!), ...(id === undefined ? {} : { id: Number(id) }) });
    }
  };

  return {
    frames,
    events: () => frames.filter((f) => f.event !== "snapshot"),
    async until(pred: (frames: readonly Frame[]) => boolean, timeoutMs = 3_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (!pred(frames)) {
        if (ended) throw new Error(`stream ended; got ${JSON.stringify(frames)}`);
        await readOnce(deadline);
      }
    },
    async end(timeoutMs = 3_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (!ended) await readOnce(deadline);
    },
    cancel: () => reader.cancel(),
  };
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  // Real timers first: a hub left running by a failed fake-clock test must stop on the real clock.
  jest.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/**
 * Switches to Bun's fake clock (Date.now, performance.now, setTimeout/setInterval, Bun.sleep), for tests whose
 * assertions are about timing: time moves only when the test moves it, so a loaded machine can't stretch a read or a
 * poll interval, or make the hub see a stall that isn't there. Real timers come back in `afterEach`.
 */
function fakeClock() {
  jest.useFakeTimers();
  // A message is a real macrotask (not faked): awaiting one drains every pending microtask, however deep the chain.
  // Between two timers a hub on SQLite only runs microtasks (bun:sqlite is synchronous), and so do the SSE streams.
  const channel = new MessageChannel();
  cleanups.push(() => channel.port1.close());
  const settle = () =>
    new Promise<void>((resolve) => {
      channel.port1.onmessage = () => resolve();
      channel.port2.postMessage(null);
    });
  const tick = async () => {
    jest.advanceTimersByTime(1);
    await settle();
  };
  return {
    /** Moves the clock `ms` forward, 1 ms at a time, letting what each timer starts settle in between. */
    async advance(ms: number): Promise<void> {
      await settle();
      for (let i = 0; i < ms; i++) await tick();
    },
    /** Moves the clock 1 ms at a time until `p` settles (failing after `maxMs` of fake time); returns its result. */
    async drive<T>(p: Promise<T>, maxMs = 10_000): Promise<T> {
      let settled = false;
      p.then(
        () => (settled = true),
        () => (settled = true),
      );
      await settle();
      for (let ms = 0; !settled; ms++) {
        if (ms >= maxMs) throw new Error(`still pending after ${maxMs} ms of fake time`);
        await tick();
      }
      return p;
    },
  };
}

async function openStore(dir: string, databaseUrl?: string): Promise<ControlPlaneStore> {
  const store = await ControlPlaneStore.open({ dbPath: join(dir, "cp.db"), databaseUrl, storageDir: join(dir, "storage") });
  // A Postgres pool left open holds its connections for the rest of the run (the suites share one server).
  if (databaseUrl) cleanups.push(() => (store.db as PostgresAdapter).close());
  return store;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "easier-sse-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function hub(db: DbAdapter, options?: ConstructorParameters<typeof IapSseHub>[1]): IapSseHub {
  const h = new IapSseHub(db, options);
  cleanups.push(() => h.stop());
  return h;
}

describe("OutboxCursor", () => {
  const row = (seq: number): OutboxRow => ({ seq, env_id: "e", event_json: "{}" });
  const seqs = (rows: readonly OutboxRow[]) => rows.map((r) => r.seq);

  test("in-order rows are delivered; a gap that fills later is reported as late, never replayed", () => {
    const cursor = new OutboxCursor(0, 2_000);
    const first = cursor.accept([row(1), row(3)], 0);
    expect(seqs(first.inOrder)).toEqual([1, 3]);
    expect(cursor.position).toBe(3);
    expect(cursor.pendingGaps()).toEqual([2]);
    expect(seqs(cursor.accept([], 1_000).inOrder)).toEqual([]);
    // Re-read of the gap plus new rows, including a duplicate of something already delivered.
    const second = cursor.accept([row(4), row(2), row(3)], 1_500);
    expect(seqs(second.inOrder)).toEqual([4]);
    expect(seqs(second.late)).toEqual([2]);
    expect(cursor.pendingGaps()).toEqual([]);
    const third = cursor.accept([row(2), row(4)], 1_600);
    expect([...third.inOrder, ...third.late]).toEqual([]);
  });

  test("gaps expire only after the grace period, and are reported", () => {
    const cursor = new OutboxCursor(10, 2_000);
    cursor.accept([row(13)], 5_000);
    expect(cursor.pendingGaps().sort()).toEqual([11, 12]);
    expect(seqs(cursor.accept([row(12)], 6_999).late)).toEqual([12]);
    expect(cursor.accept([], 7_000).expired).toBe(1);
    expect(cursor.pendingGaps()).toEqual([]);
    const after = cursor.accept([row(11)], 7_100);
    expect([...after.inOrder, ...after.late]).toEqual([]);
  });

  test("the gap total is bounded across jumps; overflowing it asks for a full resync", () => {
    const cursor = new OutboxCursor(0, 60_000, 10);
    expect(cursor.accept([row(7)], 0).overflow).toBe(false);
    expect(cursor.pendingGaps()).toHaveLength(6);
    // 6 tracked + 5 new = 11 > 10.
    const jump = cursor.accept([row(13)], 1);
    expect(jump.overflow).toBe(true);
    expect(cursor.pendingGaps()).toEqual([]);
    expect(cursor.position).toBe(13);
    expect(cursor.accept([row(1_000_000)], 2).overflow).toBe(true);
  });

  test("startup holes: one that shows up is late; the rest stay until dropped, outside the gap limit", () => {
    const cursor = new OutboxCursor(10, 2_000, 3);
    cursor.trackStartupHoles([5, 7, 8, 9, 11], 60_000);
    expect(cursor.pendingGaps().sort((a, b) => a - b)).toEqual([5, 7, 8, 9]);
    const first = cursor.accept([row(7), row(14)], 1_000);
    expect(seqs(first.late)).toEqual([7]);
    expect(seqs(first.inOrder)).toEqual([14]);
    expect(first.overflow).toBe(false); // 3 new gaps fit, whatever the startup holes
    // Past the regular grace the ordinary gaps 11–13 expire (3); the startup holes stay, due only at 60 s.
    const later = cursor.accept([], 3_000);
    expect(later.expired).toBe(3);
    expect(cursor.pendingGaps().sort((a, b) => a - b)).toEqual([5, 8, 9]);
    expect(cursor.startupGapsDue(59_999)).toBe(false);
    expect(cursor.startupGapsDue(60_000)).toBe(true);
    cursor.dropStartupGaps();
    expect(cursor.pendingGaps()).toEqual([]);
    expect(cursor.startupGapsDue(60_000)).toBe(false);
    expect(cursor.accept([row(5)], 60_100).late).toEqual([]);
  });
});

describe("IapSseHub outbox", () => {
  test("subscribeAuthorized registers before it checks: a revocation's resync during the check is never missed", async () => {
    const store = await openStore(tempDir());
    const h = hub(store.db);
    await h.poll();

    // Refused: nothing stays subscribed.
    expect(await h.subscribeAuthorized("env-a", async () => false, emptySnapshot("env-a"))).toBeNull();
    expect(h.subscriberCount()).toBe(0);

    // A resync for the env (a revocation) is delivered while the check runs: the check runs again, and its new
    // answer decides (here: revoked).
    let checks = 0;
    let revoked = false;
    const authorize = async () => {
      checks += 1;
      if (checks === 1) {
        expect(h.subscriberCount()).toBe(1); // the placeholder is already there
        await appendResyncMarker(store.db, "env-a");
        revoked = true;
        await h.poll();
        return true; // read before the revocation committed
      }
      return !revoked;
    };
    expect(await h.subscribeAuthorized("env-a", authorize, emptySnapshot("env-a"))).toBeNull();
    expect(checks).toBe(2);
    expect(h.subscriberCount()).toBe(0);

    // Another env's resync doesn't matter; a valid credential gets a live stream that later resyncs close.
    checks = 0;
    const res = await h.subscribeAuthorized(
      "env-a",
      async () => {
        checks += 1;
        await appendResyncMarker(store.db, "env-b");
        await h.poll();
        return true;
      },
      emptySnapshot("env-a"),
    );
    expect(checks).toBe(1);
    const sub = sseReader(res!);
    await sub.until((f) => f.length === 1);
    expect(h.subscriberCount()).toBe(1);
    await appendResyncMarker(store.db, "env-a");
    await h.poll();
    await sub.end();
    expect(h.subscriberCount()).toBe(0);
  });

  test("a subscriber on one process receives events published by another, filtered by env", async () => {
    const dir = tempDir();
    const [storeA, storeB] = [await openStore(dir), await openStore(dir)];
    const hubA = hub(storeA.db, { pollIntervalMs: 10 });
    const hubB = hub(storeB.db, { pollIntervalMs: 10 });
    await Promise.all([hubA.start(), hubB.start()]);

    const envA = sseReader(hubA.subscribe("env-a", emptySnapshot("env-a")));
    const envB = sseReader(hubA.subscribe("env-b", emptySnapshot("env-b")));
    await envA.until((f) => f.length === 1);
    await envB.until((f) => f.length === 1);
    expect(hubA.subscriberCount()).toBe(2);

    await hubB.broadcast(del("app_a"), "env-a");
    await hubB.broadcast(del("app_b"), "env-b");
    await envA.until((f) => f.length === 2);
    await envB.until((f) => f.length === 2);

    expect(envA.frames[0]).toEqual({ event: "snapshot", data: expect.anything() });
    expect(envA.events().map((f) => f.data.app_id)).toEqual(["app_a"]);
    expect(envB.events().map((f) => f.data.app_id)).toEqual(["app_b"]);
    expect(envA.events()[0]!.id).toBeLessThan(envB.events()[0]!.id!);
    await envA.cancel();
    await envB.cancel();
  });

  test("events published concurrently arrive exactly once, in seq order", async () => {
    const dir = tempDir();
    const [storeA, storeB] = [await openStore(dir), await openStore(dir)];
    const hubA = hub(storeA.db, { batchSize: 7 });
    const hubB = hub(storeB.db);
    await hubA.poll();
    const sub = sseReader(hubA.subscribe("env-a", emptySnapshot("env-a")));
    await sub.until((f) => f.length === 1);

    const n = 60;
    await Promise.all(Array.from({ length: n }, (_, i) => (i % 2 ? hubA : hubB).broadcast(del(`app_${i}`), "env-a")));
    while (await hubA.poll());
    await sub.until((f) => f.length === n + 1);

    const ids = sub.events().map((f) => f.id!);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(n);
    const expected = Array.from({ length: n }, (_, i) => `app_${i}`);
    expect(new Set(sub.events().map((f) => f.data.app_id))).toEqual(new Set(expected));
    // Each process inserts its own events in call order.
    const fromB = sub
      .events()
      .map((f) => Number(f.data.app_id!.slice(4)))
      .filter((i) => i % 2 === 0);
    expect(fromB).toEqual([...fromB].sort((a, b) => a - b));
    await sub.cancel();
  });

  test("a lower seq that becomes visible after a higher one forces a resync instead of a stale replay", async () => {
    const store = await openStore(tempDir());
    const h = hub(store.db, { gapGraceMs: 60_000 });
    await h.poll();
    const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    const other = sseReader(h.subscribe("env-b", emptySnapshot("env-b")));
    await sub.until((f) => f.length === 1);
    await other.until((f) => f.length === 1);

    const insert = (seq: number, appId: string) =>
      store.db.run(
        "INSERT INTO iap_events (seq, env_id, event_json, created_at) VALUES (?, ?, ?, ?)",
        seq,
        "env-a",
        JSON.stringify(del(appId)),
        Date.now(),
      );
    await insert(3, "three");
    await insert(5, "five");
    await h.poll();
    await insert(4, "four");
    await h.poll();
    await sub.end();
    expect(sub.events().map((f) => [f.id, f.data.app_id])).toEqual([
      [3, "three"],
      [5, "five"],
    ]);
    // Only the affected env resyncs.
    expect(h.subscriberCount()).toBe(1);
    await other.cancel();
  });

  test("an expired gap resyncs every stream", async () => {
    const store = await openStore(tempDir());
    const h = hub(store.db, { gapGraceMs: 0 });
    await h.poll();
    const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    await sub.until((f) => f.length === 1);
    await store.db.run(
      "INSERT INTO iap_events (seq, env_id, event_json, created_at) VALUES (?, ?, ?, ?)",
      9,
      "env-b",
      JSON.stringify(del("x")),
      Date.now(),
    );
    await h.poll();
    await h.poll();
    await sub.end();
  });

  test("a poller stall resyncs every stream once polling recovers", async () => {
    const store = await openStore(tempDir());
    const h = hub(store.db, { stallResyncMs: 50 });
    await h.poll();
    const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    await sub.until((f) => f.length === 1);
    await h.poll();
    await Bun.sleep(80);
    await h.poll();
    await sub.end();
  });

  test("a publish that keeps failing resyncs the env everywhere once the database recovers", async () => {
    const dir = tempDir();
    const [storeA, storeB] = [await openStore(dir), await openStore(dir)];
    const hubA = hub(storeA.db);
    const hubB = hub(storeB.db, { resyncRetryWindowMs: 0, publishBackoffMs: 0 });
    await hubA.poll();
    await hubB.poll();
    const remote = sseReader(hubA.subscribe("env-a", emptySnapshot("env-a")));
    const local = sseReader(hubB.subscribe("env-a", emptySnapshot("env-a")));
    await remote.until((f) => f.length === 1);
    await local.until((f) => f.length === 1);

    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      await storeA.db.exec("ALTER TABLE iap_events RENAME TO iap_events_offline");
      await hubB.broadcast(del("lost"), "env-a");
      // The publishing process's own streams resync immediately.
      await local.end();
      await storeA.db.exec("ALTER TABLE iap_events_offline RENAME TO iap_events");
    } finally {
      console.error = original;
    }
    expect(errors).toHaveLength(1);

    // Once writes work again a resync marker reaches the other process, whose stream then resyncs too.
    await hubB.poll();
    await hubB.flush();
    await hubA.poll();
    await remote.end();
    expect(remote.events()).toEqual([]);
  });

  test("starts from the end of the outbox", async () => {
    const store = await openStore(tempDir());
    const h = hub(store.db);
    await h.broadcast(del("old"), "env-a");
    await h.poll();
    const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    await h.broadcast(del("new"), "env-a");
    await h.poll();
    await sub.until((f) => f.length === 2);
    expect(sub.events().map((f) => f.data.app_id)).toEqual(["new"]);
    await sub.cancel();
  });

  test("pruning deletes only rows past the retention period", async () => {
    const store = await openStore(tempDir());
    const now = Date.now();
    const ages = [
      ["ancient", 2 * 3_600_000],
      ["stale", 3_600_001],
      ["recent", 60_000],
      ["fresh", 0],
    ] as const;
    for (const [appId, age] of ages) {
      await store.db.run(
        "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
        "env-a",
        JSON.stringify(del(appId)),
        now - age,
      );
    }
    const h = hub(store.db);
    expect(await h.prune(now)).toBe(2);
    const left = await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq");
    expect(left.map((r) => (JSON.parse(r.event_json) as { app_id: string }).app_id)).toEqual(["recent", "fresh"]);

    // The poller prunes too, at most once per interval, off the read path (stop() waits for it).
    await store.db.run(
      "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
      "env-a",
      "{}",
      now - 2 * 3_600_000,
    );
    const polling = hub(store.db, { pruneIntervalMs: 60_000 });
    await polling.poll();
    await polling.stop();
    expect(await store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM iap_events")).toEqual({ n: 2 });
  });

  test("stop() closes open streams and stops polling", async () => {
    const store = await openStore(tempDir());
    let queries = 0;
    const counting: DbAdapter = {
      kind: store.db.kind,
      exec: (sql) => store.db.exec(sql),
      get: (sql, ...params) => (queries++, store.db.get(sql, ...params)),
      all: (sql, ...params) => (queries++, store.db.all(sql, ...params)),
      run: (sql, ...params) => store.db.run(sql, ...params),
      transaction: (fn) => store.db.transaction(fn),
    };
    const h = new IapSseHub(counting, { pollIntervalMs: 5 });
    await h.start();
    expect(h.isListening()).toBe(false); // SQLite: polled
    const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    await sub.until((f) => f.length === 1);
    await Bun.sleep(30);
    expect(queries).toBeGreaterThan(1);

    await h.stop();
    await sub.end();
    expect(h.subscriberCount()).toBe(0);
    const after = queries;
    await Bun.sleep(30);
    expect(queries).toBe(after);

    // Streams opened after stop() get their snapshot and end.
    const late = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    await late.end();
    expect(late.frames.map((f) => f.event)).toEqual(["snapshot"]);
    expect(h.subscriberCount()).toBe(0);
  });

  /** `store.db` with delays, and a listener that subscribes but never delivers a notification (silently dead). */
  function silentListener(
    db: DbAdapter,
    delays: {
      readonly read?: number;
      readonly prune?: number;
      readonly hang?: () => boolean | Promise<void>;
      /** Delay of `get` (the cursor's initialization). */
      readonly init?: () => number;
      /** Runs right before each prune's DELETE (e.g. a row committing at that moment). */
      readonly beforePrune?: () => Promise<void>;
      readonly prunes?: { started: number; active: number };
      /** Runs as each `all` (an outbox read) starts. */
      readonly onRead?: () => void;
    },
  ): DbAdapter {
    return {
      kind: db.kind,
      exec: (sql) => db.exec(sql),
      get: async (sql, ...params) => {
        await Bun.sleep(delays.init?.() ?? 0);
        return db.get(sql, ...params);
      },
      all: async (sql, ...params) => {
        delays.onRead?.();
        const hang = delays.hang?.();
        if (hang === true) return new Promise(() => {});
        if (hang) await hang;
        await Bun.sleep(delays.read ?? 0);
        return db.all(sql, ...params);
      },
      run: async (sql, ...params) => {
        if (!/^DELETE FROM iap_events/.test(sql)) return db.run(sql, ...params);
        if (delays.prunes) {
          delays.prunes.started += 1;
          delays.prunes.active += 1;
        }
        try {
          await delays.beforePrune?.();
          await Bun.sleep(delays.prune ?? 0);
          return await db.run(sql, ...params);
        } finally {
          if (delays.prunes) delays.prunes.active -= 1;
        }
      },
      transaction: (fn) => db.transaction(fn),
      listen: async (_channel, _onNotify, onListen) => {
        onListen();
        return { unlisten: async () => {} };
      },
    };
  }

  test("with a silent listener a row waits at most one interval plus one read: start to start, pruning off the read path", async () => {
    const store = await openStore(tempDir());
    const interval = 150;
    const read = 40;
    // The first prune doesn't end until the test lets it: a read that waited for it would deliver nothing meanwhile.
    let endPrune!: () => void;
    const pruneHeld = new Promise<void>((resolve) => (endPrune = resolve));
    const prunes = { started: 0, active: 0 };
    const readStarts: number[] = [];
    const h = hub(
      silentListener(store.db, { read, beforePrune: () => pruneHeld, prunes, onRead: () => readStarts.push(Date.now()) }),
      { pollIntervalMs: interval, safetyPollIntervalMs: interval, pruneIntervalMs: 0 },
    );
    const original = console.warn;
    console.warn = () => {};
    try {
      // Fake time: a read takes exactly `read` ms and a row's wait is measured exactly, however loaded the machine.
      const clock = fakeClock();
      await clock.drive(h.start());
      const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
      await clock.drive(sub.until((f) => f.length === 1));
      const latencies: number[] = [];
      for (let i = 0; i < 8; i++) {
        // Inserted at different points of the read cycle; right after a delivery (0) is the worst case.
        await clock.advance((i * 37) % interval);
        const at = Date.now();
        await store.db.run(
          "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
          "env-a",
          JSON.stringify(del(`app_${i}`)),
          Date.now(),
        );
        await clock.drive(sub.until((f) => f.length === i + 2));
        latencies.push(Date.now() - at);
      }
      expect(Math.max(...latencies)).toBeLessThanOrEqual(interval + read);
      // Start to start: each read starts one interval after the previous one started, not after it ended (that would
      // be interval + read apart) nor after the prune it started. The first read is left out: the listener's
      // subscription woke it during start(), and it queued behind the initialization's read.
      const reads = readStarts.slice(1);
      const gaps = reads.slice(1).map((at, i) => at - reads[i]!);
      expect(gaps.length).toBeGreaterThanOrEqual(6); // each of the 8 rows needed its own read
      expect(new Set(gaps)).toEqual(new Set([interval]));
      // Every row was delivered while the first prune was still running, and no second one started meanwhile.
      expect(prunes).toEqual({ started: 1, active: 1 });

      await sub.cancel();
      endPrune();
      await clock.drive(h.stop());
      expect(prunes.active).toBe(0);
    } finally {
      console.warn = original;
    }
  });

  test("a read that hangs resyncs every stream after stallResyncMs, without waiting for it to return", async () => {
    const store = await openStore(tempDir());
    let hang = false;
    const pollIntervalMs = 20;
    const stallResyncMs = 100;
    const h = new IapSseHub(silentListener(store.db, { hang: () => hang }), {
      pollIntervalMs,
      safetyPollIntervalMs: pollIntervalMs,
      stallResyncMs,
    });
    // Fake time: on a loaded machine real polls can be > stallResyncMs apart, a stall the hub rightly reports.
    const clock = fakeClock();
    await clock.drive(h.start());
    const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    await clock.drive(sub.until((f) => f.length === 1));
    const original = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args);
    try {
      hang = true;
      const hungAt = Date.now();
      await clock.drive(sub.end(1_000));
      // The last good read ended at most one poll interval before the hang; the stall watch checks every
      // stallResyncMs / 4.
      expect(Date.now() - hungAt).toBeGreaterThan(stallResyncMs - pollIntervalMs);
      expect(Date.now() - hungAt).toBeLessThanOrEqual(stallResyncMs + stallResyncMs / 4);
    } finally {
      console.warn = original;
    }
    expect(warnings.map(String).join("\n")).toContain("outbox poller stalled");
    await clock.drive(h.stop(50));
  });

  test("while the reader is stalled new streams are refused (503); once it reads again they are accepted", async () => {
    const store = await openStore(tempDir());
    let release!: () => void;
    let hang: Promise<void> | false = false;
    const h = hub(silentListener(store.db, { hang: () => hang }), {
      pollIntervalMs: 20,
      safetyPollIntervalMs: 20,
      stallResyncMs: 100,
    });
    // Fake time: on a loaded machine real polls can be > stallResyncMs apart once the reader recovers, and the hub
    // then rightly resyncs (closes) the stream this test reads.
    const clock = fakeClock();
    await clock.drive(h.start());
    const original = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args);
    try {
      hang = new Promise<void>((r) => (release = r));
      await clock.advance(250);
      for (const res of [
        h.subscribe("env-a", emptySnapshot("env-a")),
        (await clock.drive(h.subscribeAuthorized("env-a", async () => true, emptySnapshot("env-a"))))!,
      ]) {
        expect(res.status).toBe(503);
        expect(await clock.drive(res.json())).toEqual({ error: "outbox_stalled" });
      }
      expect(h.subscriberCount()).toBe(0);
      // A snapshot-only request still works (it gets no events to miss).
      const oneshot = sseReader(h.subscribe("env-a", emptySnapshot("env-a"), false));
      await clock.drive(oneshot.end());
      expect(warnings.map(String).join("\n")).toContain("refusing new IAP streams");

      hang = false;
      release();
      const deadline = Date.now() + 1_000;
      let res = h.subscribe("env-a", emptySnapshot("env-a"));
      while (res.status === 503 && Date.now() < deadline) {
        await clock.advance(20);
        res = h.subscribe("env-a", emptySnapshot("env-a"));
      }
      expect(res.status).toBe(200);
      const sub = sseReader(res);
      await clock.drive(sub.until((f) => f.length === 1));
      await clock.drive(h.broadcast(del("after"), "env-a"));
      await clock.drive(sub.until((f) => f.length === 2));
      await sub.cancel();
      await clock.drive(h.stop());
    } finally {
      console.warn = original;
    }
  });

  test("a slow initialization counts from its completion: a stream opened right after it stays open", async () => {
    const store = await openStore(tempDir());
    let initDelay = 300;
    const h = hub(silentListener(store.db, { init: () => initDelay }), {
      pollIntervalMs: 20,
      safetyPollIntervalMs: 20,
      stallResyncMs: 200,
    });
    // Fake time: on a loaded machine real polls can be > stallResyncMs apart, a stall that would close the stream.
    const clock = fakeClock();
    await clock.drive(h.start());
    initDelay = 0;
    const res = h.subscribe("env-a", emptySnapshot("env-a"));
    expect(res.status).toBe(200);
    const sub = sseReader(res);
    await clock.drive(sub.until((f) => f.length === 1));
    await clock.advance(100);
    await clock.drive(h.broadcast(del("x"), "env-a"));
    await clock.drive(sub.until((f) => f.length === 2));
    await sub.cancel();
    await clock.drive(h.stop());
  });

  test("stop() returns only after the read loop ended and its last prune finished; no prune starts after it", async () => {
    const store = await openStore(tempDir());
    const prunes = { started: 0, active: 0 };
    const h = new IapSseHub(silentListener(store.db, { read: 100, prune: 50, prunes }), {
      pollIntervalMs: 20,
      safetyPollIntervalMs: 20,
      pruneIntervalMs: 0,
    });
    await h.start();
    await Bun.sleep(30); // a read is in flight
    await h.stop();
    expect(prunes.active).toBe(0);
    const started = prunes.started;
    await Bun.sleep(150);
    expect(prunes.started).toBe(started);
  });

  test("pruning never deletes a row this hub hasn't read yet: one committing late, or a pending gap's", async () => {
    const store = await openStore(tempDir());
    const old = () => Date.now() - 60_000;
    let beforePrune: (() => Promise<void>) | null = null;
    const h = hub(
      silentListener(store.db, {
        beforePrune: async () => {
          const fn = beforePrune;
          beforePrune = null;
          await fn?.();
        },
      }),
      { retentionMs: 1_000, pruneIntervalMs: 0, gapGraceMs: 50 },
    );
    await h.poll();
    const subA = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    const subB = sseReader(h.subscribe("env-b", emptySnapshot("env-b")));
    await subA.until((f) => f.length === 1);
    await subB.until((f) => f.length === 1);
    const insert = (seq: number | null, envId: string, appId: string, createdAt: number) =>
      seq === null
        ? store.db.run(
            "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
            envId,
            JSON.stringify(del(appId)),
            createdAt,
          )
        : store.db.run(
            "INSERT INTO iap_events (seq, env_id, event_json, created_at) VALUES (?, ?, ?, ?)",
            seq,
            envId,
            JSON.stringify(del(appId)),
            createdAt,
          );

    // A row (from a transaction older than the retention) becomes visible after a read, before that read's prune.
    beforePrune = () => insert(null, "env-a", "late-visible", old()).then(() => undefined);
    await h.poll();
    await Bun.sleep(20); // the prune ran
    await h.poll();
    await subA.until((f) => f.length === 2);
    expect(subA.events().map((f) => f.data.app_id)).toEqual(["late-visible"]);

    // Seq 2 and 4 delivered, 3 pending as a gap; 3 commits (old) just before the next prune.
    await insert(2, "env-b", "two", Date.now());
    await insert(4, "env-b", "four", Date.now());
    beforePrune = () => insert(3, "env-a", "three", old()).then(() => undefined);
    await h.poll();
    await subB.until((f) => f.length === 3);
    await Bun.sleep(60); // past the gap's grace
    await h.poll();
    // Found late: only env-a resyncs; an expired gap would have resynced env-b too.
    await subA.end();
    expect(h.subscriberCount()).toBe(1);
    await subB.cancel();
  });

  test("a failed payload is never retried (a late copy could overtake newer state); a resync marker is written instead", async () => {
    const store = await openStore(tempDir());
    let failNextPayload = true;
    const flaky: DbAdapter = {
      kind: store.db.kind,
      exec: (sql) => store.db.exec(sql),
      get: (sql, ...params) => store.db.get(sql, ...params),
      all: (sql, ...params) => store.db.all(sql, ...params),
      run: (sql, ...params) => {
        if (failNextPayload && String(params[1]).includes("route.delete")) {
          failNextPayload = false;
          return Promise.reject(new Error("connection reset"));
        }
        return store.db.run(sql, ...params);
      },
      transaction: (fn) => store.db.transaction(fn),
    };
    const h = new IapSseHub(flaky, { publishBackoffMs: 0 });
    const original = console.error;
    console.error = () => {};
    try {
      await h.broadcast(del("stale"), "env-a");
    } finally {
      console.error = original;
    }
    const rows = await store.db.all<{ env_id: string; event_json: string }>(
      "SELECT env_id, event_json FROM iap_events ORDER BY seq",
    );
    expect(rows).toEqual([{ env_id: "env-a", event_json: JSON.stringify({ type: "control.resync" }) }]);
  });

  test("flush() during shutdown still writes pending resync markers once the database recovers", async () => {
    const store = await openStore(tempDir());
    const h = new IapSseHub(store.db, { resyncRetryWindowMs: 0, publishBackoffMs: 10 });
    await h.stop(10);
    await store.db.exec("ALTER TABLE iap_events RENAME TO iap_events_offline");
    const original = console.error;
    console.error = () => {};
    try {
      await h.broadcast(del("lost"), "env-a");
    } finally {
      console.error = original;
    }
    setTimeout(() => void store.db.exec("ALTER TABLE iap_events_offline RENAME TO iap_events"), 50);
    await h.flush(2_000);
    const rows = await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events");
    expect(rows.map((r) => JSON.parse(r.event_json).type)).toEqual(["control.resync"]);
  });

  test("stop() is bounded even if the database hangs", async () => {
    const store = await openStore(tempDir());
    const hanging: DbAdapter = {
      kind: store.db.kind,
      exec: (sql) => store.db.exec(sql),
      get: (sql, ...params) => store.db.get(sql, ...params),
      all: () => new Promise(() => {}),
      run: (sql, ...params) => store.db.run(sql, ...params),
      transaction: (fn) => store.db.transaction(fn),
    };
    const h = new IapSseHub(hanging);
    await h.poll(); // positions the cursor (uses get)
    const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    await sub.until((f) => f.length === 1);
    void h.poll(); // never settles
    const started = Date.now();
    await h.stop(50);
    expect(Date.now() - started).toBeLessThan(1_000);
    await sub.end();
  });

  test("a failed publish is logged, not thrown", async () => {
    const store = await openStore(tempDir());
    await store.db.exec("DROP TABLE iap_events");
    const h = hub(store.db, { resyncRetryWindowMs: 0, publishBackoffMs: 0 });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      await expect(h.broadcast(del("x"), "env-a")).resolves.toBeUndefined();
    } finally {
      console.error = original;
    }
    expect(errors).toHaveLength(1);
  });

  test("the cursor starts at the sequence even when pruning emptied the table", async () => {
    const store = await openStore(tempDir());
    const h = hub(store.db);
    for (let i = 0; i < 5; i++) await h.broadcast(del(`old_${i}`), "env-a");
    await store.db.run("DELETE FROM iap_events");
    await h.poll();
    const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    await h.broadcast(del("new"), "env-a");
    await h.poll();
    await sub.until((f) => f.length === 2);
    expect(sub.events()[0]!.id).toBe(6);
    await sub.cancel();
  });
});

// Opt-in, like store.pg.test.ts:
//   EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("IapSseHub outbox on Postgres", () => {
  test("delivers across processes, including rows committed out of seq order", async () => {
    const dir = tempDir();
    const [storeA, storeB] = [await openStore(dir, databaseUrl), await openStore(dir, databaseUrl)];
    const hubA = hub(storeA.db, { pollIntervalMs: 10 });
    const hubB = hub(storeB.db);
    await hubA.start();
    const envA = sseReader(hubA.subscribe("pg-env-a", emptySnapshot("pg-env-a")));
    const envB = sseReader(hubA.subscribe("pg-env-b", emptySnapshot("pg-env-b")));
    await envA.until((f) => f.length === 1);
    await envB.until((f) => f.length === 1);

    await Promise.all(Array.from({ length: 20 }, (_, i) => hubB.broadcast(del(`app_${i}`), "pg-env-a")));
    await hubB.broadcast(del("other"), "pg-env-b");
    await envA.until((f) => f.length === 21);
    await envB.until((f) => f.length === 2);
    expect(envA.events().map((f) => f.data.app_id)).toEqual(Array.from({ length: 20 }, (_, i) => `app_${i}`));
    expect(envB.events().map((f) => f.data.app_id)).toEqual(["other"]);

    // A transaction holds a lower seq uncommitted while a higher one commits and is delivered first; when the lower
    // one becomes visible the env's streams resync rather than replaying the older event.
    const sql = new SQL(databaseUrl!);
    cleanups.push(() => sql.close());
    let inserted!: () => void;
    let commit!: () => void;
    const insertedP = new Promise<void>((r) => (inserted = r));
    const commitP = new Promise<void>((r) => (commit = r));
    const tx = sql.begin(async (tx) => {
      await tx.unsafe("INSERT INTO iap_events (env_id, event_json, created_at) VALUES ($1, $2, $3)", [
        "pg-env-a",
        JSON.stringify(del("slow")),
        Date.now(),
      ]);
      inserted();
      await commitP;
    });
    await insertedP;
    await hubB.broadcast(del("fast"), "pg-env-a");
    await envA.until((f) => f.length === 22);
    commit();
    await tx;
    await envA.end();
    expect(envA.events().map((f) => f.data.app_id)).not.toContain("slow");
    expect(envA.events().at(-1)!.data.app_id).toBe("fast");

    // A fresh hub positions itself from the sequence, not MAX(seq), after the table is emptied.
    await storeA.db.run("DELETE FROM iap_events");
    const fresh = hub(storeA.db);
    await fresh.poll();
    const sub = sseReader(fresh.subscribe("pg-env-a", emptySnapshot("pg-env-a")));
    await fresh.broadcast(del("after-prune"), "pg-env-a");
    await fresh.poll();
    await sub.until((f) => f.length === 2);
    expect(sub.events()[0]!.id).toBeGreaterThan(22);
    await sub.cancel();

    await hubA.stop();
    await envB.end();
  });

  // Polling alone would take a minute (stallResyncMs caps the safety poll at half of it).
  const notifyOnly = { pollIntervalMs: 60_000, safetyPollIntervalMs: 60_000, stallResyncMs: 120_000 };

  async function listenerPids(sql: SQL): Promise<number[]> {
    const rows = (await sql.unsafe(
      `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'LISTEN%'
       AND state = 'idle' AND pid <> pg_backend_pid()`,
    )) as Array<{ pid: number }>;
    return rows.map((r) => r.pid);
  }

  test("a commit's notification wakes the readers of other processes at once; a rollback sends nothing", async () => {
    const dir = tempDir();
    const [storeA, storeB, storeC] = [
      await openStore(dir, databaseUrl),
      await openStore(dir, databaseUrl),
      await openStore(dir, databaseUrl),
    ];
    const hubA = hub(storeA.db, notifyOnly);
    const hubC = hub(storeC.db, notifyOnly);
    const hubB = hub(storeB.db);
    await Promise.all([hubA.start(), hubC.start()]);
    expect([hubA.isListening(), hubC.isListening()]).toEqual([true, true]);
    const onA = sseReader(hubA.subscribe("pg-env-n", emptySnapshot("pg-env-n")));
    const onC = sseReader(hubC.subscribe("pg-env-n", emptySnapshot("pg-env-n")));
    await onA.until((f) => f.length === 1);
    await onC.until((f) => f.length === 1);

    await hubB.broadcast(del("one"), "pg-env-n");
    await onA.until((f) => f.length === 2, 1_000);
    await onC.until((f) => f.length === 2, 1_000);

    // Published inside a transaction: nothing until it commits, then delivered at once (in order after the rest).
    let commit!: () => void;
    const committed = new Promise<void>((r) => (commit = r));
    let inserted!: () => void;
    const insertedP = new Promise<void>((r) => (inserted = r));
    const tx = storeB.db.transaction(async (q) => {
      await hubB.publishInTx(q, del("in-tx"), "pg-env-n");
      inserted();
      await committed;
    });
    await insertedP;
    await expect(onA.until((f) => f.length === 3, 300)).rejects.toThrow(/timed out/);
    commit();
    await tx;
    await onA.until((f) => f.length === 3, 1_000);
    await onC.until((f) => f.length === 3, 1_000);

    // A rolled-back insert notifies nobody: the next event is the next delivered one.
    await storeB.db
      .transaction(async (q) => {
        await hubB.publishInTx(q, del("rolled-back"), "pg-env-n");
        throw new Error("abort");
      })
      .catch(() => undefined);
    await hubB.broadcast(del("two"), "pg-env-n");
    await onA.until((f) => f.length === 4, 1_000);
    await onC.until((f) => f.length === 4, 1_000);
    for (const sub of [onA, onC]) {
      expect(sub.events().map((f) => f.data.app_id)).toEqual(["one", "in-tx", "two"]);
      await sub.cancel();
    }
  });

  test("a missed notification is caught by the safety poll, which then polls fast until notifications return", async () => {
    const dir = tempDir();
    const [storeA, storeB] = [await openStore(dir, databaseUrl), await openStore(dir, databaseUrl)];
    const hubA = hub(storeA.db, { pollIntervalMs: 20, safetyPollIntervalMs: 400 });
    const hubB = hub(storeB.db);
    await hubA.start();
    expect(hubA.isListening()).toBe(true);
    const sub = sseReader(hubA.subscribe("pg-env-m", emptySnapshot("pg-env-m")));
    await sub.until((f) => f.length === 1);

    const original = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args);
    try {
      await storeB.db.exec("ALTER TABLE iap_events DISABLE TRIGGER iap_events_notify");
      try {
        await hubB.broadcast(del("silent"), "pg-env-m");
        await sub.until((f) => f.length === 2, 2_000);
      } finally {
        await storeB.db.exec("ALTER TABLE iap_events ENABLE TRIGGER iap_events_notify");
      }
    } finally {
      console.warn = original;
    }
    expect(warnings.map(String).join("\n")).toContain("without a notification");
    expect(hubA.isListening()).toBe(false);

    // The next notification shows the listener works: back to the slow safety poll.
    await hubB.broadcast(del("loud"), "pg-env-m");
    await sub.until((f) => f.length === 3, 1_000);
    expect(hubA.isListening()).toBe(true);
    expect(sub.events().map((f) => f.data.app_id)).toEqual(["silent", "loud"]);
    await sub.cancel();
  });

  test("a listener whose connection drops resubscribes and reads what was published meanwhile", async () => {
    const dir = tempDir();
    const [storeA, storeB] = [await openStore(dir, databaseUrl), await openStore(dir, databaseUrl)];
    const admin = new SQL(databaseUrl!, { max: 1 });
    cleanups.push(() => admin.close());
    const before = new Set(await listenerPids(admin));
    const hubA = hub(storeA.db, notifyOnly);
    const hubB = hub(storeB.db);
    await hubA.start();
    const sub = sseReader(hubA.subscribe("pg-env-r", emptySnapshot("pg-env-r")));
    await sub.until((f) => f.length === 1);
    const mine = (await listenerPids(admin)).filter((pid) => !before.has(pid));
    expect(mine).toHaveLength(1);

    await admin.unsafe("SELECT pg_terminate_backend($1)", [mine[0]]);
    // Published while nobody listens: read when the listener is back (onlisten), not a minute later.
    await hubB.broadcast(del("during"), "pg-env-r");
    await sub.until((f) => f.length === 2, 10_000);
    const deadline = Date.now() + 10_000;
    let again: number[] = [];
    while (again.length === 0 && Date.now() < deadline) {
      again = (await listenerPids(admin)).filter((pid) => !before.has(pid) && pid !== mine[0]);
      if (again.length === 0) await Bun.sleep(50);
    }
    expect(again).toHaveLength(1);

    await hubB.broadcast(del("after"), "pg-env-r");
    await sub.until((f) => f.length === 3, 1_000);
    expect(sub.events().map((f) => f.data.app_id)).toEqual(["during", "after"]);
    await sub.cancel();
  });

  /** Opens a transaction that inserts one outbox row (reserving its seq) and stays open until `end` is called. */
  async function openOutboxTx(sql: SQL, envId: string, appId: string) {
    let inserted!: () => void;
    let end!: (commit: boolean) => void;
    const insertedP = new Promise<void>((r) => (inserted = r));
    const endP = new Promise<boolean>((r) => (end = r));
    const done = sql
      .begin(async (tx) => {
        await tx.unsafe("INSERT INTO iap_events (env_id, event_json, created_at) VALUES ($1, $2, $3)", [
          envId,
          JSON.stringify(del(appId)),
          Date.now(),
        ]);
        inserted();
        if (!(await endP)) throw new Error("rollback");
      })
      .catch(() => undefined);
    await insertedP;
    return {
      commit: () => (end(true), done),
      rollback: () => (end(false), done),
    };
  }

  test("an event reserved before the hub started and committed after a stream's snapshot resyncs that stream", async () => {
    const store = await openStore(tempDir(), databaseUrl);
    const sql = new SQL(databaseUrl!, { max: 2 });
    cleanups.push(() => sql.close());
    const tx = await openOutboxTx(sql, "pg-env-s", "reserved-before-start");
    const h = hub(store.db, { pollIntervalMs: 20, gapGraceMs: 60_000 });
    await h.start();
    const sub = sseReader(h.subscribe("pg-env-s", emptySnapshot("pg-env-s")));
    const other = sseReader(h.subscribe("pg-env-t", emptySnapshot("pg-env-t")));
    await sub.until((f) => f.length === 1);
    await other.until((f) => f.length === 1);
    await tx.commit();
    // The snapshot predates the commit: the stream must get the event or resync (here: resync, as for any late row).
    await sub.end(2_000);
    expect(sub.events()).toEqual([]);
    expect(h.subscriberCount()).toBe(1);
    await other.cancel();
  });

  /**
   * `db`, with its first `get` (the cursor's position read) delayed, counting the reads that re-query gaps and the
   * checks for transactions older than the start (made once the startup holes are due).
   */
  function instrumented(db: DbAdapter, firstGetDelayMs = 0) {
    let delay = firstGetDelayMs;
    const counts = { gapReads: 0, olderTxChecks: 0 };
    const wrapped: DbAdapter = {
      kind: db.kind,
      exec: (sql) => db.exec(sql),
      get: async (sql, ...params) => {
        const ms = delay;
        delay = 0;
        await Bun.sleep(ms);
        if (/pg_stat_activity/.test(sql)) counts.olderTxChecks += 1;
        return db.get(sql, ...params);
      },
      all: (sql, ...params) => {
        if (/WHERE seq IN \(/.test(sql)) counts.gapReads += 1;
        return db.all(sql, ...params);
      },
      run: (sql, ...params) => db.run(sql, ...params),
      transaction: (fn) => db.transaction(fn),
    };
    return { db: wrapped, counts };
  }

  /** Reads until a read no longer re-queries any gap (all expired), at most `timeoutMs`. */
  async function untilNoGaps(h: IapSseHub, counts: { gapReads: number }, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const before = counts.gapReads;
      await h.poll();
      if (counts.gapReads === before) return;
      if (Date.now() > deadline) throw new Error("gaps still pending");
      await Bun.sleep(20);
    }
  }

  test("a slow initialization doesn't eat the startup holes' grace: a row committing right after it still resyncs", async () => {
    const store = await openStore(tempDir(), databaseUrl);
    const sql = new SQL(databaseUrl!, { max: 2 });
    cleanups.push(() => sql.close());
    const tx = await openOutboxTx(sql, "pg-env-d", "reserved-before-slow-start");
    const { db } = instrumented(store.db, 500);
    const h = hub(db, { pollIntervalMs: 20, gapGraceMs: 200, startupGapGraceMs: 200 });
    await h.poll(); // positions the cursor, 500 ms late
    const sub = sseReader(h.subscribe("pg-env-d", emptySnapshot("pg-env-d")));
    await sub.until((f) => f.length === 1);
    await h.poll();
    await tx.commit();
    await h.poll();
    await sub.end(1_000);
    expect(sub.events()).toEqual([]);
  });

  test("a transaction open across the start that commits after the startup grace still resyncs its env", async () => {
    const store = await openStore(tempDir(), databaseUrl);
    const sql = new SQL(databaseUrl!, { max: 2 });
    cleanups.push(() => sql.close());
    const tx = await openOutboxTx(sql, "pg-env-o", "reserved-long-before");
    const { db, counts } = instrumented(store.db);
    const h = hub(db, { gapGraceMs: 100, startupGapGraceMs: 100 });
    await h.poll();
    const sub = sseReader(h.subscribe("pg-env-o", emptySnapshot("pg-env-o")));
    await sub.until((f) => f.length === 1);
    // Read until the holes are due and two checks found the transaction older than the start still open.
    const deadline = Date.now() + 5_000;
    while (counts.olderTxChecks < 2) {
      if (Date.now() > deadline) throw new Error("the startup holes never became due");
      await h.poll();
      await Bun.sleep(20);
    }
    const gapReads = counts.gapReads;
    await h.poll();
    expect(counts.gapReads).toBe(gapReads + 1); // still tracked
    await tx.commit();
    await h.poll();
    await sub.end(1_000);
    expect(sub.events()).toEqual([]);
  });

  test("startup holes that never commit (rollbacks, pruned rows) expire without resyncing anyone", async () => {
    const store = await openStore(tempDir(), databaseUrl);
    const sql = new SQL(databaseUrl!, { max: 2 });
    cleanups.push(() => sql.close());
    // Earlier rows pruned and a reservation that will roll back: every seq below the start is a hole.
    await store.db.run("DELETE FROM iap_events");
    const tx = await openOutboxTx(sql, "pg-env-u", "rolled-back");
    const { db, counts } = instrumented(store.db);
    const h = hub(db, { gapGraceMs: 100, startupGapGraceMs: 100 });
    await h.poll();
    const sub = sseReader(h.subscribe("pg-env-u", emptySnapshot("pg-env-u")));
    await sub.until((f) => f.length === 1);
    const original = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args);
    try {
      await h.poll();
      expect(counts.gapReads).toBe(1); // the holes are tracked
      await tx.rollback();
      await untilNoGaps(h, counts);
      await h.broadcast(del("after"), "pg-env-u");
      await h.poll();
      await sub.until((f) => f.length === 2, 1_000);
    } finally {
      console.warn = original;
    }
    expect(warnings.map(String).join("\n")).not.toContain("resyncing");
    expect(sub.events().map((f) => f.data.app_id)).toEqual(["after"]);
    expect(h.subscriberCount()).toBe(1);
    await sub.cancel();
  });

  test("stop() unsubscribes the listener", async () => {
    const store = await openStore(tempDir(), databaseUrl);
    const admin = new SQL(databaseUrl!, { max: 1 });
    cleanups.push(() => admin.close());
    const before = (await listenerPids(admin)).length;
    const h = new IapSseHub(store.db, notifyOnly);
    await h.start();
    expect((await listenerPids(admin)).length).toBe(before + 1);
    await h.stop();
    expect(h.isListening()).toBe(false);
    const deadline = Date.now() + 5_000;
    while ((await listenerPids(admin)).length > before && Date.now() < deadline) await Bun.sleep(50);
    expect((await listenerPids(admin)).length).toBe(before);
  });
});
