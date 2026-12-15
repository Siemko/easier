import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The form → SQLite template's access rules, run for real (`bun server.ts`): only an explicit local-dev run makes a
 * request without Easier's headers the owner. Behind Easier (EASIER_APP_ID and EASIER_DB_PATH set) such a request is
 * an anonymous visitor, and so it is anywhere the flag isn't set.
 */
const SERVER = join(import.meta.dir, "..", "files", "form-sqlite", "server.ts");
const dirs: string[] = [];
const procs: ReturnType<typeof Bun.spawn>[] = [];

afterAll(() => {
  for (const p of procs) p.kill();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = s.port;
  s.stop(true);
  return port!;
}

/** Starts the template in a fresh folder with exactly `env` (plus PATH/HOME/PORT); returns its base URL. */
async function start(env: Record<string, string>): Promise<{ url: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "form-sqlite-"));
  dirs.push(dir);
  copyFileSync(SERVER, join(dir, "server.ts"));
  const port = freePort();
  const envWithDb = { ...env };
  if (envWithDb["EASIER_DB_PATH"] === "<dir>") envWithDb["EASIER_DB_PATH"] = join(dir, "app.db");
  const proc = Bun.spawn([process.execPath, "server.ts"], {
    cwd: dir,
    env: { PATH: process.env["PATH"] ?? "", HOME: dir, PORT: String(port), ...envWithDb },
    stdout: "pipe",
    stderr: "inherit",
  });
  procs.push(proc);
  const reader = proc.stdout.getReader();
  let out = "";
  while (!out.includes("listening")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return { url: `http://127.0.0.1:${port}`, dir };
}

async function post(url: string, headers: Record<string, string> = {}): Promise<number> {
  const res = await fetch(`${url}/answers`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: "topic=Idea&message=hello+there",
  });
  return res.status;
}

describe("form-sqlite template: who sees the answers", () => {
  test("behind Easier, a request without identity headers is anonymous: no table, 403 on the CSV", async () => {
    // EASIER_LOCAL_DEV=1 too: on Easier the flag does nothing.
    const { url } = await start({ EASIER_APP_ID: "app_form", EASIER_DB_PATH: "<dir>", EASIER_LOCAL_DEV: "1" });
    expect(await post(url)).toBe(303);

    const page = await (await fetch(url)).text();
    expect(page).toContain("saved as anonymous");
    expect(page).not.toContain("Download all as CSV");
    expect(page).not.toContain("<table>");
    expect(page).not.toContain("hello there");
    expect((await fetch(`${url}/answers.csv`)).status).toBe(403);

    // The owner (headers naming this app) sees the answer, saved as anonymous.
    const owner = { "x-easier-app-id": "app_form", "x-easier-user-email": "owner@example.com", "x-easier-user-role": "owner" };
    const csv = await fetch(`${url}/answers.csv`, { headers: owner });
    expect(csv.status).toBe(200);
    const text = await csv.text();
    expect(text).toContain('"anonymous"');
    expect(text).toContain("hello there");
    expect(await (await fetch(url, { headers: owner })).text()).toContain("Download all as CSV");

    // A user role, or an owner role for another app, sees nothing.
    expect((await fetch(`${url}/answers.csv`, { headers: { ...owner, "x-easier-user-role": "user" } })).status).toBe(403);
    expect((await fetch(`${url}/answers.csv`, { headers: { ...owner, "x-easier-app-id": "app_other" } })).status).toBe(403);
  });

  test("without the local-dev flag, a request without headers is anonymous too (fails closed)", async () => {
    const { url } = await start({});
    expect((await fetch(`${url}/answers.csv`)).status).toBe(403);
    expect(await (await fetch(url)).text()).not.toContain("Download all as CSV");
  });

  test("EASIER_LOCAL_DEV=1 (and not on Easier): you're the owner", async () => {
    const { url } = await start({ EASIER_LOCAL_DEV: "1" });
    expect(await post(url)).toBe(303);
    const page = await (await fetch(url)).text();
    expect(page).toContain("Signed in as local@example.com");
    expect(page).toContain("Download all as CSV");
    expect(page).toContain("hello there");
    const csv = await fetch(`${url}/answers.csv`);
    expect(csv.status).toBe(200);
    expect(await csv.text()).toContain('"local@example.com"');
  });
});
