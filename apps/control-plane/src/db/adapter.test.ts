import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresAdapter, SqliteAdapter, type DbAdapter } from "./adapter.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function transactionContract(db: DbAdapter) {
  await db.exec("DROP TABLE IF EXISTS tx_test");
  await db.exec("CREATE TABLE tx_test (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");

  // Rollback on throw.
  await expect(
    db.transaction(async (tx) => {
      await tx.run("INSERT INTO tx_test (k, v) VALUES (?, ?)", "a", 1);
      throw new Error("boom");
    }),
  ).rejects.toThrow("boom");
  expect(await db.get("SELECT * FROM tx_test WHERE k = ?", "a")).toBeNull();

  // Commit, and serialization: a second transaction updating the same row waits for the first to finish.
  await db.run("INSERT INTO tx_test (k, v) VALUES (?, ?)", "c", 0);
  const hold = deferred();
  const entered = deferred();
  const order: string[] = [];
  const first = db.transaction(async (tx) => {
    await tx.run("UPDATE tx_test SET v = v + 1 WHERE k = ?", "c");
    entered.resolve();
    await hold.promise;
    order.push("first");
  });
  await entered.promise;
  const second = db.transaction(async (tx) => {
    await tx.run("UPDATE tx_test SET v = v + 10 WHERE k = ?", "c");
    order.push("second");
  });
  await Bun.sleep(50);
  expect(order).toEqual([]);
  hold.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual(["first", "second"]);
  expect(Number((await db.get<{ v: unknown }>("SELECT v FROM tx_test WHERE k = ?", "c"))?.v)).toBe(11);

  // Using the adapter itself inside a transaction fails fast; so does nesting.
  await expect(db.transaction(() => db.run("UPDATE tx_test SET v = 0"))).rejects.toThrow(/transaction handle/);
  await expect(db.transaction(() => db.transaction(async () => 1))).rejects.toThrow(/transaction handle|reentrant/);

  // Async work started inside a transaction but running after it ended may use the adapter normally.
  const later = deferred();
  let background: Promise<unknown> | undefined;
  await db.transaction(async () => {
    background = later.promise.then(() => db.get("SELECT v FROM tx_test WHERE k = ?", "c"));
  });
  later.resolve();
  expect(Number(((await background) as { v: unknown }).v)).toBe(11);
}

describe("SqliteAdapter.transaction", () => {
  test("rolls back on throw and serializes concurrent transactions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-db-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    await transactionContract(new SqliteAdapter(join(dir, "t.db")));
  });

  test("using the adapter itself inside a transaction fails fast instead of hanging", async () => {
    const db = new SqliteAdapter(":memory:");
    await db.exec("CREATE TABLE t (v INTEGER)");
    await expect(db.transaction(() => db.run("INSERT INTO t (v) VALUES (1)"))).rejects.toThrow(/transaction handle/);
    await expect(db.transaction(() => db.transaction(async () => 1))).rejects.toThrow(/transaction handle|reentrant/);
    // The failed transactions released the gate.
    await db.run("INSERT INTO t (v) VALUES (2)");
    expect(await db.all<{ v: number }>("SELECT v FROM t")).toEqual([{ v: 2 }]);
  });

  test("plain operations wait for an open transaction instead of joining it", async () => {
    const db = new SqliteAdapter(":memory:");
    await db.exec("CREATE TABLE t (v INTEGER)");
    const hold = deferred();
    const tx = db.transaction(async (q) => {
      await q.run("INSERT INTO t (v) VALUES (1)");
      await hold.promise;
      throw new Error("rollback");
    });
    await Bun.sleep(0);
    const outside = db.run("INSERT INTO t (v) VALUES (2)");
    hold.resolve();
    await expect(tx).rejects.toThrow("rollback");
    await outside;
    expect(await db.all<{ v: number }>("SELECT v FROM t")).toEqual([{ v: 2 }]);
  });
});

const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("PostgresAdapter.transaction", () => {
  test("rolls back on throw and serializes concurrent transactions on the same row", async () => {
    const admin = new SQL(databaseUrl!);
    cleanups.push(() => admin.close());
    await transactionContract(new PostgresAdapter(databaseUrl!));
  });
});
