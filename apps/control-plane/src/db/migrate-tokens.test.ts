import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "../store/index.ts";
import { hashSecret } from "../store/tokens.ts";
import { SqliteAdapter, type DbAdapter } from "./adapter.ts";
import { ensureColumn } from "./migrate.ts";

const LEGACY_TOKEN = `eas_${"44".repeat(24)}`;

function legacyDb(dbPath: string): void {
  const db = new Database(dbPath);
  const now = new Date().toISOString();
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      org_domain TEXT NOT NULL, session_ver BIGINT NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
    CREATE TABLE tokens (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      actor_type TEXT NOT NULL DEFAULT 'human', created_at TEXT NOT NULL,
      service INTEGER NOT NULL DEFAULT 0, service_generation BIGINT NOT NULL DEFAULT 0);
    CREATE TABLE auth_codes (code TEXT PRIMARY KEY, app_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at BIGINT NOT NULL);
  `);
  db.run("INSERT INTO users VALUES ('usr_a', 'alice@acme.com', 'alice', 'acme.com', 1, ?)", [now]);
  db.run("INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, 'usr_a', 'human', ?)", [
    LEGACY_TOKEN,
    now,
  ]);
  db.close();
}

/** Starts another process opening the same SQLite file; resolves once it reported `ready`. */
function spawnBun(script: string, args: string[]): { ready: Promise<void>; exited: Promise<number>; out: () => string } {
  const proc = Bun.spawn(["bun", "-e", script, ...args], { stdout: "pipe", stderr: "pipe", cwd: import.meta.dir });
  let out = "";
  let markReady!: () => void;
  const ready = new Promise<void>((r) => (markReady = r));
  void (async () => {
    for await (const chunk of proc.stdout) {
      out += new TextDecoder().decode(chunk);
      if (out.includes("ready")) markReady();
    }
  })();
  void new Response(proc.stderr).text().then((t) => (out += t));
  return { ready, exited: proc.exited, out: () => out };
}

describe("token migration on SQLite with another process", () => {
  test("waits for (bounded) another process holding the database instead of failing with SQLITE_BUSY", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-sqlite-busy-"));
    const dbPath = join(dir, "cp.db");
    legacyDb(dbPath);
    // Another process (e.g. a second control plane, an ops script) holds the write lock for 700 ms.
    const holder = spawnBun(
      `const { Database } = require("bun:sqlite");
       const db = new Database(process.argv[1]);
       db.exec("BEGIN IMMEDIATE");
       console.log("ready");
       await Bun.sleep(700);
       db.exec("COMMIT");`,
      [dbPath],
    );
    try {
      await holder.ready;
      const store = await ControlPlaneStore.open({ dbPath, storageDir: join(dir, "storage") });
      expect(await holder.exited).toBe(0);
      expect(await store.sessions.resolveToken(LEGACY_TOKEN)).toMatchObject({ kind: "cli" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The race behind an occasional failure of the test below: both processes saw the column missing, the second ALTER
  // then failed with "duplicate column name".
  test("a column another process added between the check and the ALTER is not an error", async () => {
    const db = new SqliteAdapter(":memory:");
    await db.exec("CREATE TABLE t (id TEXT, extra TEXT)");
    // The check reads the table as it was before the other process's ALTER.
    const stale = {
      kind: "sqlite",
      all: async () => [{ name: "id" }],
      exec: (sql: string) => db.exec(sql),
    } as unknown as DbAdapter;
    await ensureColumn(stale, "t", "extra", "TEXT");
    expect((await db.all<{ name: string }>("PRAGMA table_info(t)")).map((c) => c.name)).toEqual(["id", "extra"]);
    // Anything else still fails.
    await expect(ensureColumn(stale, "missing_table", "extra", "TEXT")).rejects.toThrow("no such table");
  });

  test("two processes starting at once both come up and hash the tokens exactly once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-sqlite-two-"));
    const dbPath = join(dir, "cp.db");
    legacyDb(dbPath);
    const script = `const { ControlPlaneStore } = await import(${JSON.stringify(join(import.meta.dir, "../store/index.ts"))});
      const store = await ControlPlaneStore.open({ dbPath: process.argv[1], storageDir: process.argv[2] });
      console.log(store.db.kind, "ready");`;
    try {
      const procs = [1, 2].map((i) => spawnBun(script, [dbPath, join(dir, `storage${i}`)]));
      const codes = await Promise.all(procs.map((p) => p.exited));
      expect({ codes, out: procs.map((p) => p.out()) }).toMatchObject({ codes: [0, 0] });
      const db = new Database(dbPath);
      expect(db.query("SELECT token_hash FROM tokens").all()).toEqual([{ token_hash: hashSecret(LEGACY_TOKEN) }]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
