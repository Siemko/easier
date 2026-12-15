import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { deletedAppNameCases } from "./deleted-app-name.cases.ts";
import { ControlPlaneStore } from "./index.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("a deleted app's name on Postgres", () => {
  let dir: string;
  let stores: [ControlPlaneStore, ControlPlaneStore];
  /** A connection of its own, to see which backends wait on a lock. */
  let monitor: SQL;
  beforeAll(async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    monitor = new SQL(databaseUrl!);
    dir = mkdtempSync(join(tmpdir(), "easier-pg-deleted-name-"));
    // Two stores: two connection pools, like two control-plane processes.
    const open = () => ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
    stores = [await open(), await open()];
  });
  afterAll(async () => {
    await monitor.close();
    await Promise.all(stores.map((s) => (s.db as PostgresAdapter).close()));
    rmSync(dir, { recursive: true, force: true });
  });

  deletedAppNameCases("pg", () => ({ stores }));

  /**
   * Lock order (store/deploy-fence.ts): the owner's `users` row, then the environment's `app_domains` row. A preview's
   * claim takes them in that order (its PR row, the owner's row, then `createOrGet`'s domain lock), and so must a rename
   * and a create. The holder below is a claim (or any owner-first transaction) in the middle of its work: it has the
   * owner's row and next asks for the domain's. A rename or a create that took the domain first would hold it while
   * waiting for the owner's row: a cycle, which Postgres ends by failing one of the two (40P01).
   */
  let n = 0;
  const unique = (name: string) => `${name}-pg-order-${++n}-${Math.random().toString(36).slice(2, 6)}`;

  /** Waits until a backend of this database is blocked on a lock (the transaction under test, waiting for the holder). */
  async function waitUntilSomeoneWaits(): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const [row] = (await monitor.unsafe(
        "SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      )) as Array<{ n: number | string }>;
      if (Number(row?.n ?? 0) > 0) return;
      if (Date.now() > deadline) throw new Error("nothing waited for the owner's row");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /**
   * Runs `work` (another connection's transaction) against a holder with the owner's row, which then asks for the
   * environment's app domain: it must get it while `work` waits (holding nothing), and `work` then completes.
   */
  async function againstOwnerFirstHolder<T>(
    ownerId: string,
    envId: string,
    work: (other: ControlPlaneStore) => Promise<T>,
  ): Promise<T> {
    const [holder, other] = stores;
    let started: Promise<T> | undefined;
    await holder.db.transaction(async (tx) => {
      await holder.quotas.lock(tx, ownerId);
      started = work(other);
      started.catch(() => {});
      await waitUntilSomeoneWaits();
      await tx.run("SELECT app_domain FROM app_domains WHERE env_id = ? FOR UPDATE", envId);
    });
    return started!;
  }

  test("a rename takes the owner's row before the app domain's: it can't deadlock with a preview's claim", async () => {
    const [store] = stores;
    const alice = await store.users.upsert(`${unique("alice")}@acme.com`);
    const { app } = await store.apps.createOrGet(alice, unique("renaming"));
    const to = unique("renamed");
    const renamed = await againstOwnerFirstHolder(alice.id, app.env_id, (other) => other.apps.rename(app.id, to, alice));
    expect(renamed.slug).toBe(to);
  });

  test("a rename that takes a deleted app's name takes the owner's row first too", async () => {
    const [store] = stores;
    const alice = await store.users.upsert(`${unique("alice")}@acme.com`);
    const name = unique("gone");
    const { app: gone } = await store.apps.createOrGet(alice, name);
    await store.apps.delete(gone.id, alice);
    const { app } = await store.apps.createOrGet(alice, unique("taking"));
    const renamed = await againstOwnerFirstHolder(alice.id, app.env_id, (other) => other.apps.rename(app.id, name, alice));
    expect(renamed.slug).toBe(name);
    expect((await store.apps.getById(gone.id))!.state).toBe("deleted");
  });

  test("a hold that lands while a rename waits for the owner's row is respected (the hold is read under that lock)", async () => {
    const [store, other] = stores;
    const alice = await store.users.upsert(`${unique("alice")}@acme.com`);
    const name = unique("racing");
    const { app } = await store.apps.createOrGet(alice, name);
    let started: Promise<unknown> | undefined;
    // An operator's quarantine holds the owner's row, then writes the app's row: the rename queues behind it.
    await store.db.transaction(async (tx) => {
      await store.quotas.lock(tx, alice.id);
      started = other.apps.rename(app.id, unique("escape"), alice);
      started.catch(() => {});
      await waitUntilSomeoneWaits();
      await tx.run("UPDATE apps SET state = 'quarantined', operator_quarantined = 1 WHERE id = ?", app.id);
    });
    await expect(started!).rejects.toMatchObject({ code: "held_for_review", status: 409 });
    expect(await store.apps.getById(app.id)).toMatchObject({ slug: name, operator_quarantined: true });
  });

  test("creating an app (POST /v1/apps) takes the owner's row before the app domain's", async () => {
    const [store] = stores;
    const alice = await store.users.upsert(`${unique("alice")}@acme.com`);
    const { app: first } = await store.apps.createOrGet(alice, unique("first"));
    const name = unique("created");
    const result = await againstOwnerFirstHolder(alice.id, first.env_id, (other) => other.apps.createOrGet(alice, name));
    expect(result).toMatchObject({ created: true, app: { slug: name } });
  });

  test("renames and preview claims of one owner, at once on two connections, never deadlock", async () => {
    const [first, second] = stores;
    for (let round = 0; round < 8; round++) {
      // An owner a round: the free plan allows five open previews.
      const alice = await first.users.upsert(`${unique("alice")}@acme.com`);
      const { app: parent } = await first.apps.createOrGet(alice, unique("tool"));
      const { app: renaming } = await first.apps.createOrGet(alice, unique("rn"));
      const key = { parentAppId: parent.id, repo: `github:${unique("repo")}`, prNumber: round + 1 };
      const { generation } = await first.prPreviews.record(key, alice, { action: "opened", at: 1_000 });
      const results = await Promise.all([
        first.apps.rename(renaming.id, unique("renamed"), alice),
        second.prPreviews.claim(key, alice, unique("pr"), generation),
        second.apps.rename(renaming.id, unique("renamed-again"), alice),
      ]);
      expect(results[1]).toMatchObject({ kind: "ready" });
    }
  });
});
