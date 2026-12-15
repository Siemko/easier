import { afterAll, beforeAll, describe } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { ControlPlaneStore } from "./index.ts";
import { releasePruningCases } from "../release-pruning.cases.ts";
import { quotaCases } from "./quotas.cases.ts";
import { billingCases } from "../billing.cases.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("quotas, billing and release pruning on Postgres", () => {
  let dir: string;
  let stores: [ControlPlaneStore, ControlPlaneStore];
  beforeAll(async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    dir = mkdtempSync(join(tmpdir(), "easier-pg-quotas-"));
    // Two stores: two connection pools, like two control-plane processes.
    const open = () => ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
    stores = [await open(), await open()];
  });
  afterAll(async () => {
    await Promise.all(stores.map((s) => (s.db as PostgresAdapter).close()));
    rmSync(dir, { recursive: true, force: true });
  });

  quotaCases("pg", () => ({ stores }));
  billingCases("pg", () => ({ stores }));
  releasePruningCases("pg", () => stores[0]);
});
