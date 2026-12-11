import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresAdapter } from "../db/adapter.ts";
import { dataPlaneToken, parseDataPlaneTokenArgs, type DataPlaneTokenArgs } from "../ops/dataplane-token.ts";
import { ControlPlaneStore } from "./index.ts";
import { hashSecret } from "./tokens.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];
const OPERATOR = { operator: "oncall@easier.sh", reason: "pg test" };
const OPS = ["--operator", "oncall@easier.sh", "--reason", "pg test"];

function args(...argv: string[]): DataPlaneTokenArgs {
  const parsed = parseDataPlaneTokenArgs(argv);
  if (typeof parsed === "string") throw new Error(parsed);
  return parsed;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe.skipIf(!databaseUrl)("data-plane tokens on Postgres", () => {
  test("token lifecycle operations are serialized per environment across processes, the secret write included", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-dp-tokens-"));
    const stores: ControlPlaneStore[] = [];
    try {
      // Three control-plane processes (the tables are created once, whoever starts first).
      for (let i = 0; i < 3; i++) {
        stores.push(await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir }));
      }
      const [a, b, c] = stores as [ControlPlaneStore, ControlPlaneStore, ControlPlaneStore];

      // Six operators rotate at once; the first holds the lock through its (slow) secret write.
      const written: string[] = [];
      const gate = deferred();
      const slowWrite = async (_id: string, value: string) => {
        await gate.promise;
        written.push(value);
        return `v${written.length}`;
      };
      const rotate = args("--env", "hosted-dev", "--rotate", ...OPS);
      const racing = [a, b, c, a, b, c].map((s, i) =>
        dataPlaneToken(s, rotate, { production: true, writeSecret: slowWrite, holder: `op-${i}` }),
      );
      await Bun.sleep(200);
      gate.resolve();
      const results = await Promise.all(racing);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok).every((r) => r.message.includes("in progress"))).toBe(true);
      expect(written).toHaveLength(1);
      // Whatever is in the secret is the newest active token.
      const [current] = await a.dataplaneTokens.list("hosted-dev");
      expect(current!.token_prefix).toBe(written[0]!.slice(0, 12));

      // Rotation: the next token; any process resolves both to the environment, by hash.
      expect((await dataPlaneToken(b, rotate, { production: true, writeSecret: slowWrite })).ok).toBe(true);
      expect((await dataPlaneToken(c, rotate, { production: true, writeSecret: slowWrite })).message).toContain(
        "already has 2 active tokens",
      );
      for (const token of written) {
        expect(await c.dataplaneTokens.authenticate(token)).toEqual({
          envId: "hosted-dev",
          prefix: token.slice(0, 12),
        });
      }
      const stored = await a.db.all<{ token_hash: string }>(
        "SELECT token_hash FROM dataplane_tokens WHERE env_id = 'hosted-dev'",
      );
      expect(new Set(stored.map((r) => r.token_hash))).toEqual(new Set(written.map(hashSecret)));

      // While another operation holds the environment's lock, a finish and a revoke are refused, not interleaved.
      const hold = deferred();
      const holding = a.dataplaneTokens.withEnvLock("hosted-dev", "someone-else", () => hold.promise);
      await Bun.sleep(50);
      const finish = args("--env", "hosted-dev", "--finish", "--force", ...OPS);
      const revoke = args("--env", "hosted-dev", "--revoke", written[1]!.slice(0, 12), ...OPS);
      for (const [store, action] of [
        [b, finish],
        [c, revoke],
      ] as const) {
        const refused = await dataPlaneToken(store, action, { production: true });
        expect(refused.ok).toBe(false);
        expect(refused.message).toContain("in progress (someone-else;");
      }
      hold.resolve();
      expect((await holding).ok).toBe(true);
      // Released: the finish goes through and keeps the newest (the one in the secret).
      expect((await dataPlaneToken(b, finish, { production: true })).ok).toBe(true);
      const active = (await a.dataplaneTokens.list("hosted-dev")).filter((t) => !t.revoked_at);
      expect(active.map((t) => t.token_prefix)).toEqual([written[1]!.slice(0, 12)]);
      expect(await a.db.get("SELECT * FROM dataplane_token_locks")).toBeNull();

      const audits = await a.db.all<{ event_type: string }>(
        "SELECT event_type FROM audit_events WHERE app_id = 'env:hosted-dev' ORDER BY created_at",
      );
      expect(audits.map((x) => x.event_type)).toEqual([
        "dataplane_token.issued",
        "dataplane_token.secret_written",
        "dataplane_token.issued",
        "dataplane_token.secret_written",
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

  test("an expired lease fences its holder: its changes are refused once another operation took the lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-dp-lease-"));
    const a = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
    const b = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
    try {
      const outcome = await a.dataplaneTokens.withEnvLock(
        "lease-env",
        "slow",
        async (lock) => {
          await Bun.sleep(30);
          // Another operation takes the expired lock meanwhile.
          const other = await b.dataplaneTokens.withEnvLock("lease-env", "fast", (fast) =>
            b.dataplaneTokens.issue(fast, OPERATOR),
          );
          expect(other).toMatchObject({ ok: true, value: { ok: true } });
          return a.dataplaneTokens.issue(lock, OPERATOR);
        },
        10,
      );
      expect(outcome).toEqual({ ok: true, value: { ok: false, error: "lock_lost", active: 0 } });

      // Renewal (the heartbeat during a secret write) works from any process for the holder only, and never revives
      // a lease another operation took over.
      const renewed = await a.dataplaneTokens.withEnvLock(
        "lease-env",
        "renewer",
        async (lock) => {
          await Bun.sleep(120);
          const kept = await b.dataplaneTokens.renew(lock); // before it expired
          await Bun.sleep(120); // past the original lease
          const busy = await b.dataplaneTokens.withEnvLock("lease-env", "intruder", async () => "ran");
          const stolen = await a.dataplaneTokens.renew({ ...lock, holder: "intruder" });
          return { kept, busy: busy.ok, stolen, still: await a.dataplaneTokens.holds(lock) };
        },
        200,
      );
      expect(renewed).toEqual({ ok: true, value: { kept: true, busy: false, stolen: false, still: true } });
      expect((await a.dataplaneTokens.list("lease-env")).length).toBe(1);
    } finally {
      for (const s of [a, b]) await (s.db as PostgresAdapter).close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
