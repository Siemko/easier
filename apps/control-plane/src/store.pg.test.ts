import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "./store.ts";

// Opt-in: runs the store against a disposable Postgres, e.g.
//   EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("ControlPlaneStore on Postgres", () => {
  test("migrations are idempotent and atomic operations behave like on SQLite", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();

    const dir = mkdtempSync(join(tmpdir(), "easier-pg-test-"));
    try {
      const open = () => new ControlPlaneStore({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
      const store = open();
      await store.waitReady();
      await open().waitReady(); // re-running migrations must be a no-op

      const alice = await store.upsertUser("alice@acme.com");
      const again = await Promise.all([store.upsertUser("Alice@acme.com"), store.upsertUser("alice@acme.com")]);
      expect(again.map((u) => u.id)).toEqual([alice.id, alice.id]);

      const { app } = await store.createOrGetApp(alice, "pg-app");
      expect(app.env_id).toBe("pg-env");

      const code = await store.createAuthCode(app.id, alice.id);
      const consumed = await Promise.all([store.consumeAuthCode(code, app.id), store.consumeAuthCode(code, app.id)]);
      expect(consumed.filter(Boolean)).toHaveLength(1);

      const files = { "index.html": new TextEncoder().encode("hi") };
      const releases = await Promise.all(
        Array.from({ length: 20 }, () => store.createRelease(app, alice, files, { actorType: "human" })),
      );
      expect(releases.map((r) => Number(r.seq_num)).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1),
      );
      const updated = await store.activateRelease(app, releases[0]!, alice, "human", "deployed");
      expect(updated.active_release_id).toBe(releases[0]!.id);

      const bob = await store.upsertUser("bob@acme.com");
      const apr = await store.createAccessRequest(app, bob);
      const decisions = await Promise.allSettled([
        store.decideApproval(apr.id, alice, "approved"),
        store.decideApproval(apr.id, alice, "approved"),
      ]);
      expect(decisions.filter((d) => d.status === "fulfilled")).toHaveLength(1);

      const snapshot = await store.buildIapSnapshot("pg-env");
      expect(snapshot.routes.map((r) => r.app_id)).toEqual([app.id]);
      expect((await store.buildIapSnapshot("other")).routes).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
