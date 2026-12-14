import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { PostgresAdapter } from "./adapter.ts";
import { migrate } from "./migrate.ts";

// Opt-in like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://… bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function emptySchema(): Promise<void> {
  const admin = new SQL(databaseUrl!);
  await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await admin.close();
}

function adapter(options?: ConstructorParameters<typeof PostgresAdapter>[1]): PostgresAdapter {
  const db = new PostgresAdapter(databaseUrl!, options);
  cleanups.push(() => db.close());
  return db;
}

describe.skipIf(!databaseUrl)("migrate on Postgres", () => {
  test("tasks starting together on an empty database all migrate it", async () => {
    // Unserialized, concurrent CREATE TABLE IF NOT EXISTS fails now and then (pg_type_typname_nsp_index): a few rounds.
    for (let round = 0; round < 5; round++) {
      await emptySchema();
      const dbs = [adapter(), adapter(), adapter()];
      const results = await Promise.allSettled(dbs.map((db) => migrate(db, { defaultEnvId: "pg-env" })));
      expect(results.filter((r) => r.status === "rejected")).toEqual([]);
      const trigger = await dbs[0]!.get("SELECT 1 AS present FROM pg_trigger WHERE tgname = 'iap_events_notify'");
      expect(trigger).not.toBeNull();
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    }
  }, 60_000);

  test("a lock held elsewhere fails the migration after its limit, and frees the migration lock", async () => {
    await emptySchema();
    const first = adapter();
    await migrate(first, { defaultEnvId: "pg-env" });
    const admin = new SQL(databaseUrl!);
    cleanups.push(() => admin.close());

    async function whileHeld(
      lockSql: string,
      run: () => Promise<unknown>,
      releaseAfterMs?: number,
    ): Promise<unknown> {
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => (locked = r));
      const holder = admin.begin(async (tx) => {
        await tx.unsafe(lockSql);
        locked();
        await released;
      });
      await lockTaken;
      if (releaseAfterMs !== undefined) setTimeout(() => release(), releaseAfterMs);
      try {
        return await Promise.race([
          run().then(
            () => "migrated",
            (err: unknown) => err,
          ),
          Bun.sleep(15_000).then(() => "still waiting"),
        ]);
      } finally {
        release();
        await holder;
      }
    }

    // An admin's open transaction holding a table the migration alters: the short schema limit, not the long wait.
    const blocked = adapter({ exclusiveWaitMs: 30_000, exclusiveLockTimeoutMs: 300 });
    const started = Date.now();
    const tableLock = await whileHeld("LOCK TABLE users IN ACCESS EXCLUSIVE MODE", () =>
      migrate(blocked, { defaultEnvId: "pg-env" }),
    );
    expect(tableLock).toMatchObject({ errno: "55P03" });
    expect(Date.now() - started).toBeLessThan(5_000);
    // Its migration lock went with it: the next run goes through.
    await migrate(blocked, { defaultEnvId: "pg-env" });

    // Another task's run holding the migration lock past the schema limit: waited for.
    const waited = await whileHeld(
      "SELECT pg_advisory_xact_lock(hashtext('easier.migrate'))",
      () => migrate(blocked, { defaultEnvId: "pg-env" }),
      1_000,
    );
    expect(waited).toBe("migrated");

    // The migration lock held by a task stuck elsewhere: fails after the wait.
    const impatient = adapter({ exclusiveWaitMs: 300, exclusiveLockTimeoutMs: 30_000 });
    const waiting = await whileHeld("SELECT pg_advisory_xact_lock(hashtext('easier.migrate'))", () =>
      migrate(impatient, { defaultEnvId: "pg-env" }),
    );
    expect(waiting).toMatchObject({ errno: "55P03" });
  }, 60_000);

  test("the migration's connection (no statement timeout) is closed, not pooled, and its lock released", async () => {
    await emptySchema();
    const db = new PostgresAdapter(databaseUrl!, { statementTimeoutMs: 1_234 });
    cleanups.push(() => db.close());
    await migrate(db, { defaultEnvId: "pg-env" });
    expect(await db.get("SELECT 1 AS held FROM pg_locks WHERE locktype = 'advisory' AND granted")).toBeNull();
    // An idle session shows its last statement: the migration's unlock, while its connection is still open.
    const migrationSessions = () =>
      db.all(
        "SELECT pid FROM pg_stat_activity WHERE query LIKE 'SELECT pg_advisory_unlock%' AND pid <> pg_backend_pid()",
      );
    for (let i = 0; i < 40 && (await migrationSessions()).length > 0; i++) await Bun.sleep(50);
    expect(await migrationSessions()).toEqual([]);
    const setting = await db.get<{ t: string }>("SELECT current_setting('statement_timeout') AS t");
    expect(setting?.t).toBe("1234ms");
  });
});
