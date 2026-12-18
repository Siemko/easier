import { afterAll, beforeAll, describe } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { ControlPlaneStore } from "./index.ts";
import { signInConsentCases } from "./sign-in-consent.cases.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("sign-in consents on Postgres", () => {
  let dir: string;
  let store: ControlPlaneStore;
  beforeAll(async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    dir = mkdtempSync(join(tmpdir(), "easier-pg-sign-in-consent-"));
    store = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
  });
  afterAll(async () => {
    await (store.db as PostgresAdapter).close();
    rmSync(dir, { recursive: true, force: true });
  });

  signInConsentCases("pg", () => ({ store }));
});
