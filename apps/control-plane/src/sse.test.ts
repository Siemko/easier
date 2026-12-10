import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IapSnapshot, IapSyncEvent } from "@easier/schema";
import type { DbAdapter } from "./db/adapter.ts";
import { IapSseHub, OutboxCursor, type OutboxRow } from "./sse.ts";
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
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function openStore(dir: string, databaseUrl?: string): Promise<ControlPlaneStore> {
  return ControlPlaneStore.open({ dbPath: join(dir, "cp.db"), databaseUrl, storageDir: join(dir, "storage") });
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

  test("delivers rows committed out of order once, and remembers gaps until they fill", () => {
    const cursor = new OutboxCursor(0, 2_000);
    expect(seqs(cursor.accept([row(1), row(3)], 0))).toEqual([1, 3]);
    expect(cursor.position).toBe(3);
    expect(cursor.pendingGaps()).toEqual([2]);
    expect(seqs(cursor.accept([], 1_000))).toEqual([]);
    expect(cursor.pendingGaps()).toEqual([2]);
    // Re-read of the gap plus new rows, including a duplicate of something already delivered.
    expect(seqs(cursor.accept([row(4), row(2), row(3)], 1_500))).toEqual([2, 4]);
    expect(cursor.pendingGaps()).toEqual([]);
    expect(seqs(cursor.accept([row(2), row(4)], 1_600))).toEqual([]);
  });

  test("gives up on a gap only after the grace period", () => {
    const cursor = new OutboxCursor(10, 2_000);
    expect(seqs(cursor.accept([row(13)], 5_000))).toEqual([13]);
    expect(cursor.pendingGaps().sort()).toEqual([11, 12]);
    expect(seqs(cursor.accept([row(12)], 6_999))).toEqual([12]);
    expect(cursor.pendingGaps()).toEqual([11]);
    cursor.accept([], 7_000);
    expect(cursor.pendingGaps()).toEqual([]);
    expect(seqs(cursor.accept([row(11)], 7_100))).toEqual([]);
  });

  test("bounds the number of tracked gaps after a large sequence jump", () => {
    const cursor = new OutboxCursor(0, 2_000);
    cursor.accept([row(1_000_000)], 0);
    expect(cursor.pendingGaps()).toHaveLength(1_000);
    expect(Math.min(...cursor.pendingGaps())).toBe(999_000);
  });
});

describe("IapSseHub outbox", () => {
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
    await Promise.all(
      Array.from({ length: n }, (_, i) => (i % 2 ? hubA : hubB).broadcast(del(`app_${i}`), "env-a")),
    );
    while (await hubA.poll());
    await sub.until((f) => f.length === n + 1);

    const ids = sub.events().map((f) => f.id!);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(n);
    const expected = Array.from({ length: n }, (_, i) => `app_${i}`);
    expect(new Set(sub.events().map((f) => f.data.app_id))).toEqual(new Set(expected));
    // Each process inserts its own events in call order.
    const fromB = sub.events().map((f) => Number(f.data.app_id!.slice(4))).filter((i) => i % 2 === 0);
    expect(fromB).toEqual([...fromB].sort((a, b) => a - b));
    await sub.cancel();
  });

  test("a lower seq that becomes visible after a higher one is still delivered", async () => {
    const store = await openStore(tempDir());
    const h = hub(store.db, { gapGraceMs: 60_000 });
    await h.poll();
    const sub = sseReader(h.subscribe("env-a", emptySnapshot("env-a")));
    await sub.until((f) => f.length === 1);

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
    await h.poll();
    await sub.until((f) => f.length === 4);
    expect(sub.events().map((f) => [f.id, f.data.app_id])).toEqual([
      [3, "three"],
      [5, "five"],
      [4, "four"],
    ]);
    await sub.cancel();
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
    const ages = [["ancient", 2 * 3_600_000], ["stale", 3_600_001], ["recent", 60_000], ["fresh", 0]] as const;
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

    // The poller prunes too, at most once per interval.
    await store.db.run(
      "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
      "env-a",
      "{}",
      now - 2 * 3_600_000,
    );
    const polling = hub(store.db, { pruneIntervalMs: 60_000 });
    await polling.poll();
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
    };
    const h = new IapSseHub(counting, { pollIntervalMs: 5 });
    await h.start();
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

  test("a failed publish is logged, not thrown", async () => {
    const store = await openStore(tempDir());
    await store.db.exec("DROP TABLE iap_events");
    const h = hub(store.db);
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

    // A transaction holds a lower seq uncommitted while a higher one commits and is delivered first.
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
    await envA.until((f) => f.length === 23);
    const [fast, slow] = envA.events().slice(-2);
    expect([fast!.data.app_id, slow!.data.app_id]).toEqual(["fast", "slow"]);
    expect(slow!.id).toBeLessThan(fast!.id!);

    await hubA.stop();
    await envA.end();
    await envB.end();
  });
});
