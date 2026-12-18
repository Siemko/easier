import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync, type Subprocess } from "bun";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2E_EMAIL, E2E_VIEWER_EMAIL, serverApp, signWebhook, sqliteApp, staticSite, wrongAccount, type Files } from "./journey.ts";

// The journey deploys these fixtures to production; here they run on the local Node to prove they behave as the
// journey's checks expect, so a failure in production is the platform's, not the fixture's.
const node = Bun.which("node");
const hasNodeSqlite = node !== null && spawnSync([node, "-e", "require('node:sqlite')"]).exitCode === 0;

let proc: Subprocess | null = null;
let dir = "";
afterEach(() => {
  proc?.kill();
  proc = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

async function start(files: Files, env: Record<string, string> = {}): Promise<string> {
  dir = mkdtempSync(join(tmpdir(), "journey-fixture-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  proc = Bun.spawn([node!, "server.js"], {
    cwd: dir,
    env: { PATH: process.env["PATH"] ?? "", PORT: String(port), ...env },
    stdout: "ignore",
    stderr: "inherit",
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(base);
      return base;
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error("fixture server didn't start");
}

describe("journey fixtures", () => {
  test("the static site carries the nonce on both pages", () => {
    const site = staticSite("n1");
    expect(site["index.html"]).toContain("journey static n1");
    expect(site["about.html"]).toContain("about n1");
  });

  test("the server app's easier.toml declares the cron and the signed webhook", () => {
    const manifest = Bun.TOML.parse(serverApp("n1", "v1")["easier.toml"]!) as {
      crons: Array<{ name: string; path: string }>;
      webhooks: Array<{ path: string; methods: string[]; verify: { type: string; secret_env: string } }>;
    };
    expect(manifest.crons).toEqual([expect.objectContaining({ name: "tick", path: "/cron/tick" })]);
    expect(manifest.webhooks[0]).toMatchObject({
      path: "/hooks/test",
      methods: ["POST"],
      verify: { type: "hmac-sha256", secret_env: "WEBHOOK_SECRET" },
    });
  });

  test("the SQLite app has a marker that sends it to the container tier", () => {
    expect(sqliteApp("v1")["server.js"]).toContain("node:sqlite");
    expect(sqliteApp("v1")["server.js"]).toContain("EASIER_DB_PATH");
    expect(serverApp("n", "v1")["server.js"]).not.toMatch(/sqlite|EASIER_DB_PATH/);
  });

  test("webhook signatures are GitHub-style hex HMAC-SHA256", () => {
    // RFC 4231 test case 2.
    expect(signWebhook("Jefe", "what do ya want for nothing?")).toBe(
      "sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });

  test.skipIf(node === null)("the server app answers its routes exactly and never echoes a secret", async () => {
    const base = await start(serverApp("n1", "v1"), { GREETING: "hello", SECRET_TOKEN: "abc123" });
    expect(await (await fetch(`${base}/`)).text()).toBe("journey server v1 n1");
    // A stray "?" (the #88 bug) is not "/": the journey's exact-route check would catch it.
    expect((await fetch(`${base}/?`)).status).toBe(404);
    expect(await (await fetch(`${base}/health?probe=1`)).text()).toBe("ok /health?probe=1");
    const env = await (await fetch(`${base}/env`, { headers: { "X-Easier-User-Email": "a@b.c" } })).text();
    expect(JSON.parse(env)).toEqual({ greeting: "hello", secret_set: true, secret_length: 6, user: "a@b.c" });
    expect(env).not.toContain("abc123");
    const hook = await fetch(`${base}/hooks/test`, { method: "POST", body: "12345", headers: { "X-Easier-Actor-Type": "webhook" } });
    expect(await hook.text()).toBe("hook received 5 bytes, actor=webhook");
    expect(await (await fetch(`${base}/cron/tick`, { method: "POST" })).text()).toBe("tick n1");
  });

  test.skipIf(!hasNodeSqlite)("the SQLite app stores values and lists them after a restart", async () => {
    const files = sqliteApp("v1");
    const db = join(tmpdir(), `journey-${crypto.randomUUID()}.db`);
    try {
      let base = await start(files, { EASIER_DB_PATH: db });
      expect(await (await fetch(`${base}/add?v=one`)).text()).toBe("added");
      proc!.kill();
      await proc!.exited;
      rmSync(dir, { recursive: true, force: true });
      base = await start(sqliteApp("v2"), { EASIER_DB_PATH: db });
      expect(await (await fetch(`${base}/list`)).text()).toBe("v2 one");
    } finally {
      rmSync(db, { force: true });
    }
  });
});

describe("the accounts", () => {
  test("only the e2e service accounts' tokens are accepted (the journey deletes apps)", () => {
    expect(wrongAccount("EASIER_E2E_TOKEN", E2E_EMAIL)).toBeNull();
    expect(wrongAccount("EASIER_E2E_VIEWER_TOKEN", E2E_VIEWER_EMAIL)).toBeNull();
    expect(wrongAccount("EASIER_E2E_TOKEN", "alice@example.com")).toContain("belongs to alice@example.com, not e2e@e2e.invalid");
    // Swapped tokens: the viewer's can't stand in for the owner's, nor the other way round.
    expect(wrongAccount("EASIER_E2E_TOKEN", E2E_VIEWER_EMAIL)).not.toBeNull();
    expect(wrongAccount("EASIER_E2E_VIEWER_TOKEN", E2E_EMAIL)).not.toBeNull();
  });

  test("are the ones the control plane provisions", () => {
    const source = readFileSync(join(import.meta.dir, "../../apps/control-plane/src/e2e-account.ts"), "utf8");
    expect(source).toContain(`export const E2E_EMAIL = "${E2E_EMAIL}";`);
    expect(source).toContain(`export const E2E_VIEWER_EMAIL = "${E2E_VIEWER_EMAIL}";`);
  });
});
