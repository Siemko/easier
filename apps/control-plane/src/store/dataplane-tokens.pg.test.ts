import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresAdapter } from "../db/adapter.ts";
import { ControlPlaneStore } from "./index.ts";
import { MAX_ACTIVE_DATAPLANE_TOKENS } from "./dataplane-tokens.ts";
import { hashSecret } from "./tokens.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];
const OPERATOR = { operator: "oncall@easier.sh", reason: "pg test" };

describe.skipIf(!databaseUrl)("data-plane tokens on Postgres", () => {
  test("concurrent issues never exceed two active tokens; revocation is audited and resyncs the env", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-dp-tokens-"));
    const stores: ControlPlaneStore[] = [];
    try {
      // Three control-plane processes (the table is created once, whoever starts first).
      for (let i = 0; i < 3; i++) {
        stores.push(await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir }));
      }
      const [a, b, c] = stores as [ControlPlaneStore, ControlPlaneStore, ControlPlaneStore];

      // Operators racing: the table lock serializes them, so exactly two tokens get issued.
      const results = await Promise.all([a, b, c, a, b, c].map((s) => s.dataplaneTokens.issue("hosted-dev", OPERATOR)));
      const issued = results.flatMap((r) => (r.ok ? [r.token] : []));
      expect(issued).toHaveLength(MAX_ACTIVE_DATAPLANE_TOKENS);
      expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.error === "too_many_active_tokens")).toBe(true);
      expect(await a.dataplaneTokens.issue("other-env", OPERATOR)).toMatchObject({ ok: true, active: 1 });

      // Any process resolves either token to its environment, by hash; use is recorded.
      for (const token of issued) {
        expect(await b.dataplaneTokens.authenticate(token)).toEqual({
          envId: "hosted-dev",
          prefix: token.slice(0, 12),
        });
      }
      const stored = await a.db.all<{ token_hash: string; last_used_at: unknown }>(
        "SELECT token_hash, last_used_at FROM dataplane_tokens WHERE env_id = 'hosted-dev' ORDER BY created_at",
      );
      expect(new Set(stored.map((r) => r.token_hash))).toEqual(new Set(issued.map(hashSecret)));
      expect(stored.every((r) => Number(r.last_used_at) > 0)).toBe(true);

      const list = await c.dataplaneTokens.list("hosted-dev");
      const [older, newer] = list as [(typeof list)[0], (typeof list)[0]];
      // Concurrent finishes: one revokes, the other finds nothing left to finish.
      const finishes = await Promise.all([
        a.dataplaneTokens.revokeAllButNewest("hosted-dev", OPERATOR),
        b.dataplaneTokens.revokeAllButNewest("hosted-dev", OPERATOR),
      ]);
      expect(finishes.filter((f) => f.ok)).toEqual([{ ok: true, revoked: [older.token_prefix] }]);
      expect(finishes.filter((f) => !f.ok)).toEqual([{ ok: false, error: "not_found" }]);
      const oldToken = issued.find((t) => t.startsWith(older.token_prefix))!;
      const newToken = issued.find((t) => t.startsWith(newer.token_prefix))!;
      expect(await c.dataplaneTokens.authenticate(oldToken)).toBeNull();
      expect((await c.dataplaneTokens.authenticate(newToken))?.envId).toBe("hosted-dev");

      const audits = await a.db.all<{ event_type: string; app_id: string }>(
        "SELECT event_type, app_id FROM audit_events WHERE app_id = 'env:hosted-dev' ORDER BY created_at",
      );
      expect(audits.map((x) => x.event_type)).toEqual([
        "dataplane_token.issued",
        "dataplane_token.issued",
        "dataplane_token.revoked",
      ]);
      const markers = await a.db.all<{ env_id: string; event_json: string }>(
        "SELECT env_id, event_json FROM iap_events",
      );
      expect(markers.map((m) => [m.env_id, JSON.parse(m.event_json).type])).toEqual([["hosted-dev", "control.resync"]]);
    } finally {
      for (const s of stores) await (s.db as PostgresAdapter).close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
