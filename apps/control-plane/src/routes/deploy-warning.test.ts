import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";

const BASE = "http://localhost:4000";
let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;

beforeAll(async () => {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  dir = mkdtempSync(join(tmpdir(), "easier-deploy-warning-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "http://localhost:3000" });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Body = Record<string, any>;

async function deployStatic(name: string, files: Record<string, string>) {
  const login = await handle(
    new Request(`${BASE}/v1/auth/login`, {
      method: "POST",
      body: JSON.stringify({ email: `${name}@acme.com`, actor_type: "agent" }),
    }),
  );
  const { token } = (await login.json()) as { token: string };
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const created = await handle(new Request(`${BASE}/v1/apps`, { method: "POST", headers, body: JSON.stringify({ name }) }));
  const { app } = (await created.json()) as { app: { id: string } };
  const res = await handle(
    new Request(`${BASE}/v1/apps/${app.id}/deploy-static`, { method: "POST", headers, body: JSON.stringify({ files }) }),
  );
  return { status: res.status, body: (await res.json()) as Body };
}

describe("deploy response warning for a static release that looks like a server app", () => {
  test("a package.json with a start script that runs no file of the release and no server dependency says why it is static", async () => {
    const res = await deployStatic("warn-node", {
      "index.html": "<p>hi</p>",
      "package.json": JSON.stringify({ scripts: { start: "npm run dev" }, dependencies: {} }),
    });
    expect(res.status).toBe(200);
    expect(res.body["release"]["runtime_tier"]).toBe("static");
    expect(res.body["warning"]).toContain("Published as static files");
    expect(res.body["warning"]).toContain("If this is meant to run as a server");
  });

  test("an entry-named Python file that imports no web framework says why it is static", async () => {
    const res = await deployStatic("warn-python", { "README.md": "docs", "main.py": "print('x')\n" });
    expect(res.status).toBe(200);
    expect(res.body["release"]["runtime_tier"]).toBe("static");
    expect(res.body["warning"]).toContain("main.py");
  });

  test("a static site with a static file server's start script, or a docs conf.py, has no warning", async () => {
    const serve = await deployStatic("warn-serve", {
      "index.html": "<p>hi</p>",
      "package.json": JSON.stringify({ scripts: { start: "npx serve ." }, dependencies: {} }),
    });
    expect("warning" in serve.body).toBe(false);
    const conf = await deployStatic("warn-conf", { "index.html": "<p>hi</p>", "conf.py": "project = 'docs'\n" });
    expect("warning" in conf.body).toBe(false);
  });

  test("a plain static site has no warning", async () => {
    const res = await deployStatic("warn-none", { "index.html": "<p>hi</p>" });
    expect(res.status).toBe(200);
    expect("warning" in res.body).toBe(false);
  });
});
