import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuotaOverrides } from "../plans.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";

const BASE = "http://localhost:4000";
let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;
let n = 0;

beforeAll(async () => {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  dir = mkdtempSync(join(tmpdir(), "easier-quota-routes-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "http://localhost:3000" });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  delete process.env["EASIER_UPGRADE_URL"];
});

type Body = Record<string, unknown>;

/** A signed-in account (human, or agent) with `overrides` of its free plan. */
async function signIn(overrides: QuotaOverrides = {}, actorType: "human" | "agent" = "human") {
  const email = `quota-${++n}@acme.com`;
  const login = await handle(
    new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email, actor_type: actorType }) }),
  );
  const { token, user } = (await login.json()) as { token: string; user: { id: string } };
  if (Object.keys(overrides).length > 0) await store.quotas.setOverrides(user.id, overrides, "ops@easier.test", "test");
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await handle(
      new Request(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { res, body: (await res.json()) as Body };
  };
  return { email, userId: user.id, call };
}

const site = { files: { "index.html": "<h1>hi</h1>" } };

describe("quota refusals over the API", () => {
  test("creating an app over the active-apps limit: 402 with the structured error agents explain", async () => {
    const { call } = await signIn({ active_apps: 1 });
    expect((await call("POST", "/v1/apps", { name: `one-${n}` })).res.status).toBe(201);
    process.env["EASIER_UPGRADE_URL"] = "https://www.easier.sh/billing";
    const { res, body } = await call("POST", "/v1/apps", { name: `two-${n}` });
    expect(res.status).toBe(402);
    expect(body).toEqual({
      error: "quota_exceeded",
      limit: "active_apps",
      used: 1,
      max: 1,
      plan: "free",
      upgrade_url: "https://www.easier.sh/billing",
      message:
        "You have 1 of 1 active app on the Free plan. Delete an app you no longer need first. To raise the limit, upgrade your plan: https://www.easier.sh/billing",
    });
  });

  test("deploys over the daily limit: 429 with Retry-After, from every deploy endpoint", async () => {
    const { call } = await signIn({ deploys_per_day: 1 });
    const { body: created } = await call("POST", "/v1/apps", { name: `daily-${n}` });
    const id = (created["app"] as { id: string }).id;
    expect((await call("POST", `/v1/apps/${id}/deploy`, site)).res.status).toBe(200);
    for (const path of [`/v1/apps/${id}/deploy`, `/v1/apps/${id}/deploy-static`]) {
      const { res, body } = await call("POST", path, site);
      expect(res.status).toBe(429);
      expect(body).toMatchObject({ error: "quota_exceeded", limit: "deploys_per_day", used: 1, max: 1, plan: "free" });
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(23 * 3600);
      expect(body["upgrade_url"]).toBeUndefined();
      expect(String(body["message"])).toContain("To raise the limit, ask the Easier team.");
    }
  });

  test("storage: a deploy that would go over is refused with 402", async () => {
    const { call } = await signIn({ storage_bytes: 15 });
    const { body: created } = await call("POST", "/v1/apps", { name: `bytes-${n}` });
    const id = (created["app"] as { id: string }).id;
    expect((await call("POST", `/v1/apps/${id}/deploy`, site)).res.status).toBe(200);
    const { res, body } = await call("POST", `/v1/apps/${id}/deploy`, site);
    expect(res.status).toBe(402);
    expect(body).toMatchObject({ limit: "storage_bytes", used: 11, max: 15, requested: 11 });
  });

  test("making an app public over the limit: 402; an agent hears it before any approval is requested", async () => {
    const owner = await signIn({ public_apps: 1 });
    const ids: string[] = [];
    for (const name of ["pa", "pb"]) {
      const { body } = await owner.call("POST", "/v1/apps", { name: `${name}-${n}` });
      ids.push((body["app"] as { id: string }).id);
    }
    expect((await owner.call("PUT", `/v1/apps/${ids[0]}/shares`, { visibility: "public" })).res.status).toBe(200);
    const human = await owner.call("PUT", `/v1/apps/${ids[1]}/shares`, { visibility: "public" });
    expect(human.res.status).toBe(402);
    expect(human.body).toMatchObject({ error: "quota_exceeded", limit: "public_apps", used: 1, max: 1 });
    // Org-wide sharing isn't limited.
    expect((await owner.call("PUT", `/v1/apps/${ids[1]}/shares`, { visibility: "org" })).res.status).toBe(200);

    const agentLogin = await handle(
      new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email: owner.email, actor_type: "agent" }) }),
    );
    const agentToken = ((await agentLogin.json()) as { token: string }).token;
    const res = await handle(
      new Request(`${BASE}/v1/apps/${ids[1]}/shares`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: "public" }),
      }),
    );
    expect(res.status).toBe(402);
    expect((await owner.call("GET", "/v1/approvals")).body["approvals"]).toEqual([]);
  });

  test("GET /v1/me/usage reports every limit's used and max", async () => {
    const { call } = await signIn({ active_apps: 4 });
    const { body: created } = await call("POST", "/v1/apps", { name: `usage-${n}` });
    await call("POST", `/v1/apps/${(created["app"] as { id: string }).id}/deploy`, site);
    const { res, body } = await call("GET", "/v1/me/usage");
    expect(res.status).toBe(200);
    expect(body["plan"]).toEqual({ id: "free", name: "Free" });
    const limits = body["limits"] as Array<Body>;
    expect(limits.map((l) => [l["name"], l["used"], l["max"]])).toEqual([
      ["active_apps", 1, 4],
      ["deploys_per_day", 1, 50],
      ["build_minutes_per_month", 0, 120],
      ["storage_bytes", 11, 1024 ** 3],
      ["public_apps", 0, 3],
      ["awake_containers", 0, 3],
    ]);
    expect(limits[0]).toMatchObject({ label: "Active apps", unit: "count", overridden: true, window: null });
    expect((await handle(new Request(`${BASE}/v1/me/usage`))).status).toBe(401);
  });
});
