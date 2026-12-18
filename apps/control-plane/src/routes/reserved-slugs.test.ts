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
let token: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-reserved-slug-routes-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "http://localhost:3000" });
  const alice = await store.users.upsert("alice@acme.com");
  token = (await store.sessions.createToken(alice.id, "session")).token;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const api = (method: string, path: string, body?: unknown) =>
  handle(
    new Request(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

describe("reserved app names over the API", () => {
  test("creating an app named like a sign-in page is refused with name_reserved", async () => {
    for (const body of [{ name: "login" }, { slug: "Auth" }, { name: "sign in" }, { name: "API" }]) {
      const res = await api("POST", "/v1/apps", body);
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: string; message: string };
      expect(json).toMatchObject({ error: "name_reserved" });
      // The CLI and MCP default the name to the directory (`api/`, `docs/`, …): say how to pick another.
      expect(json.message).toContain("--name");
      expect(json.message).toContain("easier.toml");
    }
    expect(await store.apps.getBySlug("login")).toBeNull();
    expect((await api("POST", "/v1/apps", { name: "login-helper" })).status).toBe(201);
  });

  test("so is a rename; the app keeps its name", async () => {
    const created = (await (await api("POST", "/v1/apps", { name: "plain-app" })).json()) as { app: { id: string } };
    const res = await api("PATCH", `/v1/apps/${created.app.id}`, { slug: "admin" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "name_reserved" });
    expect((await store.apps.getById(created.app.id))!.slug).toBe("plain-app");
  });
});
