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

const tokenCount = async () => Number((await store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tokens"))!.n);

describe("Sessions.ensureServiceToken", () => {
  test("creates the user and a human token, and is idempotent", async () => {
    const first = await store.sessions.ensureServiceToken("smoke@easier.sh", TOKEN);
    const second = await store.sessions.ensureServiceToken("smoke@easier.sh", TOKEN);

    expect(second.id).toBe(first.id);
    expect(first.email).toBe("smoke@easier.sh");
    expect(await tokenCount()).toBe(1);
    const resolved = await store.sessions.resolveToken(TOKEN);
    expect(resolved?.user.id).toBe(first.id);
    expect(resolved?.actorType).toBe("human");
  });

  test("reuses an existing user", async () => {
    const existing = await store.users.upsert("smoke@easier.sh");
    const user = await store.sessions.ensureServiceToken("smoke@easier.sh", TOKEN);
    expect(user.id).toBe(existing.id);
  });

  test("upgrades the user's own agent token to human", async () => {
    const user = await store.users.upsert("smoke@easier.sh");
    await store.db.run(
      "INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, ?, 'agent', ?)",
      TOKEN,
      user.id,
      new Date().toISOString(),
    );
    await store.sessions.ensureServiceToken("smoke@easier.sh", TOKEN);
    expect((await store.sessions.resolveToken(TOKEN))?.actorType).toBe("human");
  });

  test("refuses a token that belongs to another user, without leaking it", async () => {
    const other = await store.users.upsert("someone@acme.com");
    await store.db.run(
      "INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, ?, 'human', ?)",
      TOKEN,
      other.id,
      new Date().toISOString(),
    );

    const err = await store.sessions.ensureServiceToken("smoke@easier.sh", TOKEN).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("another user");
    expect((err as Error).message).not.toContain(TOKEN);
    expect((await store.sessions.resolveToken(TOKEN))?.user.id).toBe(other.id);
  });

  test("rejects malformed tokens", async () => {
    for (const bad of ["", "eas_short", `tok_${"ab".repeat(24)}`, `eas_${"zz".repeat(24)}`]) {
      const err = await store.sessions.ensureServiceToken("smoke@easier.sh", bad).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
    }
    expect(await tokenCount()).toBe(0);
  });
});
