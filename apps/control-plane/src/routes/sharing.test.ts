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
let n = 0;

beforeAll(async () => {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  dir = mkdtempSync(join(tmpdir(), "easier-sharing-routes-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "http://localhost:3000" });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Body = Record<string, unknown>;

async function login(email: string, actorType: "human" | "agent") {
  const res = await handle(
    new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email, actor_type: actorType }) }),
  );
  const { token } = (await res.json()) as { token: string };
  return async (method: string, path: string, body?: unknown) => {
    const res = await handle(
      new Request(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
}

/** An owner (human and agent sessions), an app, and a PR's preview of it. */
async function withPreview() {
  const email = `sharing-${++n}@acme.com`;
  const human = await login(email, "human");
  const agent = await login(email, "agent");
  const parent = (await human("POST", "/v1/apps", { name: `parent-${n}` })).body["app"] as { id: string; slug: string };
  const user = (await store.users.getByEmail(email))!;
  const key = { parentAppId: parent.id, repo: `github:sharing/${n}`, prNumber: 1 };
  const { generation } = await store.prPreviews.record(key, user, { action: "opened", at: 1_000 });
  const claim = await store.prPreviews.claim(key, user, `pr-1-parent-${n}`, generation);
  if (claim.kind !== "ready") throw new Error(claim.kind);
  return { human, agent, parent: { id: parent.id, slug: parent.slug }, preview: claim.app };
}

describe("sharing a PR preview (issue #24)", () => {
  test("app payloads say which app a preview belongs to", async () => {
    const { human, parent, preview } = await withPreview();
    const apps = (await human("GET", "/v1/apps")).body["apps"] as { id: string; preview_of: unknown }[];
    expect(apps.find((a) => a.id === preview.id)).toMatchObject({ is_preview: true, preview_of: parent });
    expect(apps.find((a) => a.id === parent.id)).toMatchObject({ is_preview: false, preview_of: null });
    expect((await human("GET", `/v1/apps/${preview.id}/status`)).body["app"]).toMatchObject({ preview_of: parent });
    expect((await human("GET", `/v1/apps/${preview.id}/shares`)).body["preview_of"]).toEqual(parent);
    expect((await human("GET", `/v1/apps/${parent.id}/shares`)).body["preview_of"]).toBeNull();
  });

  test("someone who can't see the parent isn't told which app it is", async () => {
    const { parent, preview } = await withPreview();
    // A preview made public on its own before #24, its parent still restricted.
    await store.db.run("UPDATE apps SET visibility = 'public' WHERE id = ?", preview.id);
    const stranger = await login(`stranger-${++n}@elsewhere.org`, "human");
    const apps = (await stranger("GET", "/v1/apps")).body["apps"] as { id: string; preview_of: unknown }[];
    expect(apps.find((a) => a.id === preview.id)).toMatchObject({ is_preview: true, preview_of: null });
    const status = await stranger("GET", `/v1/apps/${preview.id}/status`);
    expect(status.body["app"]).toMatchObject({ is_preview: true, preview_of: null });
    expect(JSON.stringify([apps, status.body])).not.toContain(parent.id);
  });

  test("a sharing change on a preview: 409 preview_follows_parent, and an agent gets no approval request", async () => {
    const { human, agent, parent, preview } = await withPreview();
    for (const call of [human, agent]) {
      for (const body of [{ grant: { email: "bob@acme.com", role: "user" } }, { visibility: "org" }, { remove_email: "x@acme.com" }]) {
        const res = await call("PUT", `/v1/apps/${preview.id}/shares`, body);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: "preview_follows_parent", parent });
        expect(String(res.body["message"])).toContain(`Change the sharing of '${parent.slug}' instead`);
      }
    }
    expect((await human("GET", "/v1/approvals")).body["approvals"]).toEqual([]);
    // The parent's sharing changes as before.
    expect((await human("PUT", `/v1/apps/${parent.id}/shares`, { visibility: "org" })).status).toBe(200);
  });
});
