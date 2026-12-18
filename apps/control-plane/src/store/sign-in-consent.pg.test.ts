import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { ControlPlaneStore } from "./index.ts";
import { hashSecret } from "./tokens.ts";
import { signInConsentCases } from "./sign-in-consent.cases.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("sign-in consents on Postgres", () => {
  let dir: string;
  let store: ControlPlaneStore;
  let other: ControlPlaneStore;
  let monitor: SQL;
  beforeAll(async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    monitor = new SQL(databaseUrl!);
    dir = mkdtempSync(join(tmpdir(), "easier-pg-sign-in-consent-"));
    store = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
    other = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
  });
  afterAll(async () => {
    await monitor.close();
    await (store.db as PostgresAdapter).close();
    await (other.db as PostgresAdapter).close();
    rmSync(dir, { recursive: true, force: true });
  });

  signInConsentCases("pg", () => ({ store }));

  /** Waits until a backend of this database is blocked on a lock (the transaction under test, waiting for the holder). */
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

  test("a consent that waits for a sign-out everywhere in flight finds its session gone: no consent, no code", async () => {
    const owner = await store.users.upsert(`owner-race-${Math.random().toString(36).slice(2, 8)}@acme.com`);
    const alice = await store.users.upsert(`alice-race-${Math.random().toString(36).slice(2, 8)}@acme.com`);
    const { app } = await store.apps.createOrGet(owner, `race-${Math.random().toString(36).slice(2, 8)}`);
    const { token } = await store.sessions.createToken(alice.id, "session");

    let consenting: Promise<string | null> | undefined;
    // The sign-out holds the user's row; the consent (its session was valid when the request began) queues behind it.
    await store.sessions.signOutEverywhere(alice.id, {
      inTx: async () => {
        consenting = other.sessions.consentAndCreateAuthCode(alice.id, hashSecret(token), app.id);
        consenting.catch(() => {});
        await waitUntilSomeoneWaits();
      },
    });
    expect(await consenting!).toBeNull();
    expect(await store.sessions.hasSignInConsent(alice.id, app.id)).toBe(false);
    const codes = await store.db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM auth_codes WHERE user_id = ?", alice.id);
    expect(Number(codes!.n)).toBe(0);
  });
});
