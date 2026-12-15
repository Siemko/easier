import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresAdapter } from "../db/adapter.ts";
import { ControlPlaneStore } from "./index.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

const flow = (state: string) => ({
  provider: "google" as const,
  state,
  nonce: "n",
  codeVerifier: "v",
  appId: "",
  returnTo: "/",
  iapState: "",
});

describe.skipIf(!databaseUrl)("Google sign-in on Postgres", () => {
  test("flows are single use under concurrent callbacks; concurrent first sign-ins link one user", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-identities-"));
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
    try {
      const handle = await store.identities.createFlow(flow("st"));
      const taken = await Promise.all([1, 2, 3, 4].map(() => store.identities.consumeFlow(handle, "st")));
      expect(taken.filter(Boolean)).toHaveLength(1);

      // A callback with another state leaves the flow for its own callback.
      const kept = await store.identities.createFlow(flow("st2"));
      expect(await store.identities.consumeFlow(kept, "wrong")).toBeNull();
      expect(await store.identities.consumeFlow(kept, "st2")).not.toBeNull();

      const expired = await store.identities.createFlow(flow("st3"), Date.now() - 11 * 60_000);
      expect(await store.identities.consumeFlow(expired, "st3")).toBeNull();
      await store.identities.createFlow(flow("old"), Date.now() - 11 * 60_000);
      expect(await store.identities.cleanupExpired()).toBe(1);

      const claims = { sub: "g-1", email: "alice@acme.com", email_verified: true, hd: "acme.com" };
      const results = await Promise.all([1, 2, 3].map(() => store.identities.signInWithGoogle(claims)));
      const ids = new Set(results.map((r) => (r.ok ? r.user.id : "refused")));
      expect(ids.size).toBe(1);
      // The link is recorded (and audited) once.
      expect(results.filter((r) => r.ok && r.linked)).toHaveLength(1);
      expect([...ids][0]).not.toBe("refused");
      const rows = await store.db.all("SELECT * FROM user_identities WHERE subject = 'g-1'");
      expect(rows).toHaveLength(1);
      expect(await store.identities.workspaceDomain([...ids][0]!)).toBe("acme.com");

      const created = await store.sessions.createMagicLink("bob@acme.com", { appId: "app_1", iapState: "s".repeat(20) });
      if ("rateLimited" in created) throw new Error("rate limited");
      expect((await store.sessions.consumeMagicLink(created.rawToken))?.iap_state).toBe("s".repeat(20));
    } finally {
      await (store.db as PostgresAdapter).close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
