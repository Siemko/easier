import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "./index.ts";
import { hashSecret } from "./tokens.ts";

let dir: string;
let store: ControlPlaneStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-sessions-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const TOKEN = `eas_${"ab".repeat(24)}`;
const ROTATED = `eas_${"cd".repeat(24)}`;
const EMAIL = "svc@svc.invalid";
const tok = (n: number) => `eas_${n.toString(16).padStart(2, "0").repeat(24)}`;

/** The user's stored token hashes, mapped back to the test's raw tokens where known (the database only has hashes). */
const KNOWN = [TOKEN, ROTATED, ...Array.from({ length: 256 }, (_, i) => tok(i))];
const tokensOf = async (userId: string) =>
  (await store.db.all<{ token_hash: string }>("SELECT token_hash FROM tokens WHERE user_id = ?", userId)).map(
    (r) => KNOWN.find((t) => hashSecret(t) === r.token_hash) ?? r.token_hash,
  );
const insertToken = (raw: string, userId: string) =>
  store.db.run(
    "INSERT INTO tokens (token_hash, user_id, actor_type, kind, created_at) VALUES (?, ?, 'human', 'cli', ?)",
    hashSecret(raw),
    userId,
    new Date().toISOString(),
  );
const userId = async () => (await store.users.getByEmail(EMAIL))!.id;

describe("Sessions.ensureServiceToken", () => {
  test("creates the user and a token of the requested type, idempotently (also concurrently)", async () => {
    const [a, b] = await Promise.all([
      store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1),
      store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1),
    ]);
    expect(a.user.id).toBe(b.user.id);
    expect([a.active, b.active]).toEqual([true, true]);
    expect(await tokensOf(a.user.id)).toEqual([TOKEN]);
    expect(await store.sessions.resolveToken(TOKEN)).toMatchObject({ user: { email: EMAIL }, actorType: "agent" });
  });

  test("rotation (higher generation) revokes the old token and anything minted", async () => {
    const { user } = await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1);
    const minted = (await store.sessions.createToken(user.id, "cli")).token;
    await store.sessions.ensureServiceToken(EMAIL, ROTATED, "agent", 2);
    expect(await tokensOf(user.id)).toEqual([ROTATED]);
    expect(await store.sessions.resolveToken(TOKEN)).toBeNull();
    expect(await store.sessions.resolveToken(minted)).toBeNull();
  });

  test("a delayed startup with stale configuration can't restore a revoked token", async () => {
    await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1);
    await store.sessions.ensureServiceToken(EMAIL, ROTATED, "agent", 2);
    const late = await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1); // old task bootstrapping late
    expect(late.active).toBe(false);
    expect(await tokensOf(await userId())).toEqual([ROTATED]);
  });

  test("disabling keeps the fence: stale configuration can't re-enable, a higher generation can", async () => {
    await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1);
    await store.sessions.ensureServiceToken(EMAIL, ROTATED, "agent", 2);
    await store.sessions.disableServiceAccount(EMAIL);
    expect(await tokensOf(await userId())).toEqual([]);
    for (const [t, g] of [
      [TOKEN, 1],
      [ROTATED, 2],
    ] as const) {
      expect((await store.sessions.ensureServiceToken(EMAIL, t, "agent", g)).active).toBe(false);
      expect(await tokensOf(await userId())).toEqual([]);
    }
    const fresh = tok(7);
    expect((await store.sessions.ensureServiceToken(EMAIL, fresh, "agent", 3)).active).toBe(true);
    expect(await tokensOf(await userId())).toEqual([fresh]);
  });

  test("disable racing a first-time install still revokes the install's token", async () => {
    // Deterministic interleaving: the install commits right before the disable transaction takes the account lock
    // (with the user lookup done outside the transaction, the token would survive).
    const realTransaction = store.db.transaction.bind(store.db);
    let injected = false;
    store.db.transaction = (async (fn: Parameters<typeof realTransaction>[0]) => {
      if (!injected) {
        injected = true;
        await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1);
      }
      return realTransaction(fn);
    }) as typeof store.db.transaction;
    try {
      await store.sessions.disableServiceAccount(EMAIL);
    } finally {
      store.db.transaction = realTransaction;
    }
    expect(injected).toBe(true);
    expect(await tokensOf(await userId())).toEqual([]);
    expect(await store.sessions.resolveToken(TOKEN)).toBeNull();
  });

  test("a token/generation pair straddling a rotation (old token, new generation) can't revive the old token", async () => {
    await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1);
    await store.sessions.ensureServiceToken(EMAIL, ROTATED, "agent", 2);
    // Same generation, different token: exactly one survives and the loser learns it isn't active.
    const mixed = await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 2);
    const tokens = await tokensOf(await userId());
    expect(tokens).toHaveLength(1);
    expect(mixed.active).toBe(tokens[0] === TOKEN);
  });

  test("concurrent startups with different generations always converge to the newest one", async () => {
    for (let i = 0; i < 20; i++) {
      const email = `race${i}@svc.invalid`;
      const [older, newer] = [tok(i), tok(i + 100)];
      await Promise.all(
        (i % 2
          ? [
              [older, 1],
              [newer, 2],
            ]
          : [
              [newer, 2],
              [older, 1],
            ]
        ).map(([t, g]) => store.sessions.ensureServiceToken(email, t as string, "agent", g as number)),
      );
      const user = (await store.users.getByEmail(email))!;
      expect(await tokensOf(user.id)).toEqual([newer]);
    }
  });

  test("an existing token of the account is set to the requested actor type", async () => {
    const user = await store.users.upsert(EMAIL);
    await insertToken(TOKEN, user.id);
    await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1);
    expect((await store.sessions.resolveToken(TOKEN))?.actorType).toBe("agent");
  });

  test("refuses a token that belongs to another user, without echoing it", async () => {
    const other = await store.users.upsert("alice@acme.com");
    await insertToken(TOKEN, other.id);
    const err = await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", 1).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(TOKEN);
    expect(await tokensOf(other.id)).toEqual([TOKEN]);
    // The failed install is rolled back as a whole: the generation claim didn't stick either.
    expect(
      await store.db.get<{ generation: unknown }>("SELECT generation FROM service_accounts WHERE email = ?", EMAIL),
    ).toMatchObject({ generation: 0 });
  });

  test("rejects malformed tokens and generations", async () => {
    for (const bad of ["", "eas_short", `xyz_${"ab".repeat(24)}`, `eas_${"AB".repeat(24)}`]) {
      await expect(store.sessions.ensureServiceToken(EMAIL, bad, "agent", 1)).rejects.toThrow(/eas_/);
    }
    for (const gen of [0, -1, 1.5, Number.NaN]) {
      await expect(store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent", gen)).rejects.toThrow(/generation/);
    }
  });

  test("revokeAllForUser removes every token of that user only", async () => {
    const user = await store.users.upsert(EMAIL);
    const other = await store.users.upsert("alice@acme.com");
    await store.sessions.createToken(user.id, "cli");
    await store.sessions.createToken(user.id, "agent");
    const keep = await store.sessions.createToken(other.id, "cli");
    expect(await store.sessions.revokeAllForUser(user.id)).toBe(2);
    expect(await tokensOf(user.id)).toEqual([]);
    expect(await tokensOf(other.id)).toEqual([hashSecret(keep.token)]);
  });
});
