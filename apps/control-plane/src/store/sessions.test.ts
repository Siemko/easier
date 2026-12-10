import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "./index.ts";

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

const tokensOf = async (userId: string) =>
  (await store.db.all<{ token: string }>("SELECT token FROM tokens WHERE user_id = ?", userId)).map((r) => r.token);

describe("Sessions.ensureServiceToken", () => {
  test("creates the user and a token of the requested type, idempotently (also concurrently)", async () => {
    const [a, b] = await Promise.all([
      store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent"),
      store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent"),
    ]);
    expect(a.id).toBe(b.id);
    expect(await tokensOf(a.id)).toEqual([TOKEN]);
    expect(await store.sessions.resolveToken(TOKEN)).toMatchObject({ user: { email: EMAIL }, actorType: "agent" });
  });

  test("the configured token becomes the only credential: rotation revokes the old one and anything minted", async () => {
    const user = await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent");
    const minted = await store.sessions.createToken(user.id, "human");
    await store.sessions.ensureServiceToken(EMAIL, ROTATED, "agent");
    expect(await tokensOf(user.id)).toEqual([ROTATED]);
    expect(await store.sessions.resolveToken(TOKEN)).toBeNull();
    expect(await store.sessions.resolveToken(minted)).toBeNull();
  });

  test("concurrent startups holding different tokens (mid-rotation) never leave the account without a token", async () => {
    for (let i = 0; i < 20; i++) {
      const email = `race${i}@svc.invalid`;
      const hex = (n: number) => `eas_${n.toString(16).padStart(2, "0").repeat(24)}`;
      await Promise.all([
        store.sessions.ensureServiceToken(email, hex(i), "agent"),
        store.sessions.ensureServiceToken(email, hex(i + 100), "agent"),
      ]);
      const user = (await store.users.getByEmail(email))!;
      expect(await tokensOf(user.id)).toHaveLength(1);
    }
  });

  test("an existing token of the account is set to the requested actor type", async () => {
    const user = await store.users.upsert(EMAIL);
    await store.db.run(
      "INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, ?, 'human', ?)",
      TOKEN,
      user.id,
      new Date().toISOString(),
    );
    await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent");
    expect((await store.sessions.resolveToken(TOKEN))?.actorType).toBe("agent");
  });

  test("refuses a token that belongs to another user, without echoing it", async () => {
    const other = await store.users.upsert("alice@acme.com");
    await store.db.run(
      "INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, ?, 'human', ?)",
      TOKEN,
      other.id,
      new Date().toISOString(),
    );
    const err = await store.sessions.ensureServiceToken(EMAIL, TOKEN, "agent").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(TOKEN);
    expect(await tokensOf(other.id)).toEqual([TOKEN]);
  });

  test("rejects malformed tokens", async () => {
    for (const bad of ["", "eas_short", `xyz_${"ab".repeat(24)}`, `eas_${"AB".repeat(24)}`]) {
      await expect(store.sessions.ensureServiceToken(EMAIL, bad, "agent")).rejects.toThrow(/eas_/);
    }
  });

  test("revokeAllForUser removes every token of that user only", async () => {
    const user = await store.users.upsert(EMAIL);
    const other = await store.users.upsert("alice@acme.com");
    await store.sessions.createToken(user.id, "human");
    await store.sessions.createToken(user.id, "agent");
    const keep = await store.sessions.createToken(other.id, "human");
    expect(await store.sessions.revokeAllForUser(user.id)).toBe(2);
    expect(await tokensOf(user.id)).toEqual([]);
    expect(await tokensOf(other.id)).toEqual([keep]);
  });
});
