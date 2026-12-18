import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { ControlPlaneStore } from "./index.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test

/**
 * An app that holds a reserved name (made before the list existed) keeps it, and a rename to the name it has is no
 * change. Once it has moved away the name is released for good: a second rename of the same app that read the old
 * name before the first committed must not take it back.
 */
describe.skipIf(!process.env["EASIER_TEST_DATABASE_URL"])("reserved names and concurrent renames, on Postgres", () => {
  const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];
  let dir: string;
  let stores: [ControlPlaneStore, ControlPlaneStore];
  let monitor: SQL;
  beforeAll(async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    monitor = new SQL(databaseUrl!);
    dir = mkdtempSync(join(tmpdir(), "easier-pg-reserved-race-"));
    const open = () => ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
    stores = [await open(), await open()];
  });
  afterAll(async () => {
    await monitor.close();
    await Promise.all(stores.map((s) => (s.db as PostgresAdapter).close()));
    rmSync(dir, { recursive: true, force: true });
  });

  async function waitUntilSomeoneWaits(): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const [row] = (await monitor.unsafe(
        "SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      )) as Array<{ n: number | string }>;
      if (Number(row?.n ?? 0) > 0) return;
      if (Date.now() > deadline) throw new Error("nothing waited for a lock");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  test("a rename back to a reserved name, started before the rename away committed, is refused", async () => {
    const [store, other] = stores;
    const owner = await store.users.upsert(`legacy-${Math.random().toString(36).slice(2, 8)}@acme.com`);
    const { app } = await store.apps.createOrGet(owner, `was-support-${Math.random().toString(36).slice(2, 8)}`);
    // As an older release named it.
    await store.db.run("UPDATE apps SET slug = 'support', hostname = 'support.localhost' WHERE id = ?", app.id);

    let back: Promise<unknown> | undefined;
    await store.db.transaction(async (tx) => {
      // The rename away holds the owner's lock; the one back reads the app (still `support`) and queues behind it.
      await store.apps.rename(app.id, "customer-help", owner, tx);
      back = other.apps.rename(app.id, "support", owner);
      back.catch(() => {});
      await waitUntilSomeoneWaits();
    });
    await expect(back!).rejects.toMatchObject({ code: "name_reserved", status: 400 });
    expect(await store.apps.getById(app.id)).toMatchObject({ slug: "customer-help" });
    expect(await store.apps.getBySlug("support")).toBeNull();
  });
});
