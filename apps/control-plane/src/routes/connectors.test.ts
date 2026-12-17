import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";
import { connectorsAvailable } from "./connectors.ts";

describe("connectorsAvailable", () => {
  test("off on a production deployment unless EASIER_CONNECTORS=true; on elsewhere unless false", () => {
    expect(connectorsAvailable({ NODE_ENV: "production" })).toBe(false);
    expect(connectorsAvailable({ NODE_ENV: "production", EASIER_CONNECTORS: "true" })).toBe(true);
    expect(connectorsAvailable({ NODE_ENV: "production", EASIER_CONNECTORS: " true " })).toBe(true);
    expect(connectorsAvailable({})).toBe(true);
    expect(connectorsAvailable({ NODE_ENV: "development", EASIER_CONNECTORS: "false" })).toBe(false);
    // Anything else leaves the default: a typo doesn't turn them on in production.
    expect(connectorsAvailable({ NODE_ENV: "production", EASIER_CONNECTORS: "yes" })).toBe(false);
  });
});

describe("the connector routes", () => {
  const BASE = "http://localhost:4000";
  let dir: string;
  let handle: (req: Request) => Promise<Response>;
  let token: string;
  const saved = process.env["EASIER_CONNECTORS"];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "easier-connector-routes-"));
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
    handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "http://localhost:3000" });
    const alice = await store.users.upsert("alice@acme.com");
    token = (await store.sessions.createToken(alice.id, "cli")).token;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env["EASIER_CONNECTORS"];
    else process.env["EASIER_CONNECTORS"] = saved;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await handle(
      new Request(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  test("available: created, listed, revoked and enabled as before", async () => {
    delete process.env["EASIER_CONNECTORS"];
    const created = await call("POST", "/v1/connectors", { name: "linear", target_base_url: "https://api.linear.app" });
    expect(created.status).toBe(201);
    const listed = await call("GET", "/v1/connectors");
    expect(listed.body).toMatchObject({ available: true, connectors: [{ name: "linear" }] });
    expect((await call("POST", "/v1/connectors/linear/revoke")).status).toBe(200);
    expect((await call("POST", "/v1/connectors/linear/enable")).status).toBe(200);
  });

  test("coming soon: nothing listed (not even one made before), nothing created or changed", async () => {
    process.env["EASIER_CONNECTORS"] = "false";
    const listed = await call("GET", "/v1/connectors");
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ available: false, connectors: [] });
    expect(listed.body["message"]).toContain("coming soon");
    for (const [method, path, body] of [
      ["POST", "/v1/connectors", { name: "github", target_base_url: "https://api.github.com", secret_value: "ghp_x" }],
      ["POST", "/v1/connectors/linear/revoke", undefined],
      ["POST", "/v1/connectors/linear/enable", undefined],
    ] as const) {
      const res = await call(method, path, body);
      expect([res.status, res.body["error"]]).toEqual([404, "connectors_coming_soon"]);
    }
    // Turned back on, the store is as it was: nothing was written while they were off.
    delete process.env["EASIER_CONNECTORS"];
    expect((await call("GET", "/v1/connectors")).body["connectors"]).toEqual([expect.objectContaining({ name: "linear" })]);
  });
});
