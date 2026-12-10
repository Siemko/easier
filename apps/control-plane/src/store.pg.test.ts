import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore, type UserRecord } from "./store/index.ts";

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
      const open = () => ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
      const store = await open();
      await open(); // re-running migrations must be a no-op

      const alice = await store.users.upsert("alice@acme.com");
      const again = await Promise.all([store.users.upsert("Alice@acme.com"), store.users.upsert("alice@acme.com")]);
      expect(again.map((u) => u.id)).toEqual([alice.id, alice.id]);

      const { app } = await store.apps.createOrGet(alice, "pg-app");
      expect(app.env_id).toBe("pg-env");

      const code = await store.sessions.createAuthCode(app.id, alice.id);
      const consumed = await Promise.all([
        store.sessions.consumeAuthCode(code, app.id),
        store.sessions.consumeAuthCode(code, app.id),
      ]);
      expect(consumed.filter(Boolean)).toHaveLength(1);

      const files = { "index.html": new TextEncoder().encode("hi") };
      const releases = await Promise.all(
        Array.from({ length: 20 }, () => store.releases.create(app, alice, files, { actorType: "human" })),
      );
      expect(releases.map((r) => Number(r.seq_num)).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1),
      );
      const updated = await store.releases.activate(app, releases[0]!, alice, "human", "deployed");
      expect(updated.active_release_id).toBe(releases[0]!.id);

      const bob = await store.users.upsert("bob@acme.com");
      const apr = await store.approvals.createAccessRequest(app, bob);
      const decisions = await Promise.allSettled([
        store.approvals.decide(apr.id, alice, "approved"),
        store.approvals.decide(apr.id, alice, "approved"),
      ]);
      expect(decisions.filter((d) => d.status === "fulfilled")).toHaveLength(1);

      const snapshot = await store.dataplane.snapshot("pg-env");
      expect(snapshot.routes.map((r) => r.app_id)).toEqual([app.id]);
      expect(snapshot.acls[0]!.grants.map((g) => g.principal_id)).toEqual(["alice@acme.com", "bob@acme.com"]);
      expect((await store.dataplane.snapshot("other")).routes).toHaveLength(0);

      // listForUser's SQL visibility filter must agree with roleOf evaluated app by app.
      const carol = await store.users.upsert("carol@other.org");
      const { app: orgApp } = await store.apps.createOrGet(carol, "pg-org");
      await store.apps.updateSharing(orgApp.id, carol, { visibility: "org" });
      const { app: publicApp } = await store.apps.createOrGet(carol, "pg-public");
      await store.apps.updateSharing(publicApp.id, carol, { visibility: "public" });
      const { app: sharedApp } = await store.apps.createOrGet(carol, "pg-shared");
      await store.apps.updateSharing(sharedApp.id, carol, { upsertGrant: { email: "BOB@acme.com", role: "editor" } });
      await store.apps.createOrGet(carol, "pg-private");
      const { app: gone } = await store.apps.createOrGet(carol, "pg-gone");
      await store.apps.updateSharing(gone.id, carol, { visibility: "public" });
      await store.apps.delete(gone.id, carol);

      const expectedFor = async (user: UserRecord) => {
        const rows = await store.db.all<{ id: string }>("SELECT id FROM apps WHERE state != 'deleted'");
        const out: Array<[string, string]> = [];
        for (const { id } of rows) {
          const role = await store.apps.roleOf((await store.apps.getById(id))!, user);
          if (role) out.push([id, role]);
        }
        return out.sort(([a], [b]) => a.localeCompare(b));
      };
      for (const user of [alice, bob, carol, await store.users.upsert("dave@acme.com")]) {
        const listed = await store.apps.listForUser(user);
        expect(listed.map((a): [string, string] => [a.id, a.role]).sort(([a], [b]) => a.localeCompare(b))).toEqual(
          await expectedFor(user),
        );
        for (const a of listed) expect(a.grants).toEqual(await store.apps.grants(a.id));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
