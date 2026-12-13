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

function adapter(): PostgresAdapter {
  const db = new PostgresAdapter(databaseUrl!);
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

  test("the migration's connection (no statement timeout) is closed, not pooled, and its lock released", async () => {
    await emptySchema();
    const db = new PostgresAdapter(databaseUrl!, { statementTimeoutMs: 1_234 });
    cleanups.push(() => db.close());
    await migrate(db, { defaultEnvId: "pg-env" });
    expect(await db.get("SELECT 1 AS held FROM pg_locks WHERE locktype = 'advisory' AND granted")).toBeNull();
    // An idle session shows its last statement: the migration's unlock, while its connection is still open.
    const migrationSessions = () =>
      db.all("SELECT pid FROM pg_stat_activity WHERE query LIKE 'SELECT pg_advisory_unlock%' AND pid <> pg_backend_pid()");
    for (let i = 0; i < 40 && (await migrationSessions()).length > 0; i++) await Bun.sleep(50);
    expect(await migrationSessions()).toEqual([]);
    const setting = await db.get<{ t: string }>("SELECT current_setting('statement_timeout') AS t");
    expect(setting?.t).toBe("1234ms");
  });
});
