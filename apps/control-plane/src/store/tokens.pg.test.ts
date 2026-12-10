import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresAdapter } from "../db/adapter.ts";
import { migrateTokens } from "../db/migrate-tokens.ts";
import { ControlPlaneStore } from "./index.ts";
import { hashSecret } from "./tokens.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("token hygiene on Postgres", () => {
  test("concurrent startups hash legacy plaintext tokens once; tokens keep working; sign-out everywhere", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const now = new Date().toISOString();
    const human = `eas_${"11".repeat(24)}`;
    const agent = `eas_${"22".repeat(24)}`;
    await admin.unsafe(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
        org_domain TEXT NOT NULL, session_ver BIGINT NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
      CREATE TABLE tokens (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        actor_type TEXT NOT NULL DEFAULT 'human', created_at TEXT NOT NULL,
        service INTEGER NOT NULL DEFAULT 0, service_generation BIGINT NOT NULL DEFAULT 0);
      CREATE TABLE auth_codes (code TEXT PRIMARY KEY, app_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at BIGINT NOT NULL);
      INSERT INTO users VALUES ('usr_a', 'alice@acme.com', 'alice', 'acme.com', 2, '${now}');
      INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES ('${human}', 'usr_a', 'human', '${now}');
      INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES ('${agent}', 'usr_a', 'agent', '${now}');
      INSERT INTO auth_codes VALUES ('code_legacy', 'app_x', 'usr_a', ${Date.now() + 30_000});
    `);
    await admin.close();

    const dir = mkdtempSync(join(tmpdir(), "easier-pg-tokens-"));
    const stores: ControlPlaneStore[] = [];
    try {
      // Three control-plane tasks starting at once: the table lock makes exactly one of them convert the rows.
      const racers = [1, 2, 3].map(() => new PostgresAdapter(databaseUrl!));
      await Promise.all(racers.map((db) => migrateTokens(db)));
      await Promise.all(racers.map((db) => db.close()));
      const open = () => ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
      for (let i = 0; i < 3; i++) stores.push(await open());
      const store = stores[0]!;

      const rows = await store.db.all<Record<string, unknown>>(
        "SELECT token_hash, kind, session_ver FROM tokens ORDER BY token_prefix",
      );
      expect(rows.map((r) => [r["token_hash"], r["kind"], Number(r["session_ver"])])).toEqual([
        [hashSecret(human), "cli", 2],
        [hashSecret(agent), "agent", 2],
      ]);
      expect(await store.sessions.resolveToken(human)).toMatchObject({ kind: "cli", user: { id: "usr_a" } });
      expect(await store.sessions.resolveToken(agent)).toMatchObject({ kind: "agent" });
      expect((await store.sessions.consumeAuthCode("code_legacy", "app_x"))?.id).toBe("usr_a");

      // Renewal under concurrency writes once.
      const cli = await store.sessions.createToken("usr_a", "cli", { now: Date.now() - 2 * 60 * 60 * 1000 });
      const renewals = await Promise.all(stores.map((s) => s.sessions.authenticate(cli.token)));
      expect(renewals.filter((r) => r.ok && r.token.renewed)).toHaveLength(1);

      const { app } = await store.apps.createOrGet((await store.users.getById("usr_a"))!, "pg-tokens");
      const out = await store.sessions.signOutEverywhere("usr_a", {
        publish: async (tx, ver) => {
          await tx.run(
            "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
            app.env_id,
            JSON.stringify({ type: "user.revoked", user_id: "usr_a", min_session_ver: ver }),
            Date.now(),
          );
        },
      });
      expect(out).toEqual({ sessionVer: 3, revoked: 2 });
      expect(await store.sessions.resolveToken(human)).toBeNull();
      expect(await store.sessions.resolveToken(cli.token)).toBeNull();
      expect(await store.sessions.resolveToken(agent)).not.toBeNull();
      expect((await store.dataplane.snapshot(app.env_id)).revoked_users).toEqual({ usr_a: 3 });
      expect(await store.dataplane.envIds()).toEqual([app.env_id]);
    } finally {
      for (const s of stores) await (s.db as PostgresAdapter).close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
