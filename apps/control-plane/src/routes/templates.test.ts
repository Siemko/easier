import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEMPLATE_IDS } from "@easier/templates";
import { DomainError } from "../errors.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";
import { unavailableReason } from "./templates.ts";

const BASE = "http://localhost:4000";
let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;
let n = 0;

beforeAll(async () => {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  dir = mkdtempSync(join(tmpdir(), "easier-template-routes-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "http://localhost:3000" });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Body = Record<string, any>;

async function signIn(handler = handle, actorType: "human" | "agent" = "human") {
  const email = `maker-${++n}@acme.com`;
  const res = await handler(
    new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email, actor_type: actorType }) }),
  );
  const { token } = (await res.json()) as { token: string };
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await handler(
      new Request(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Body };
  };
  return { email, api };
}

describe("templates (issue #14)", () => {
  test("the list has every template, without its files' contents, available in dev", async () => {
    const { api } = await signIn();
    const res = await api("GET", "/v1/templates");
    expect(res.status).toBe(200);
    expect(res.body["templates"].map((t: Body) => t["id"])).toEqual([...TEMPLATE_IDS]);
    const prototype = res.body["templates"][0];
    expect(prototype).toMatchObject({ id: "prototype", runtime: "static", available: true, unavailable_reason: null });
    expect(prototype["files"]).toEqual(["index.html"]);
    // One template's files on request.
    const one = await api("GET", "/v1/templates/csv-dashboard");
    expect(Object.keys(one.body["template"]["files"]).sort()).toEqual(["data.csv", "index.html"]);
    expect((await api("GET", "/v1/templates/nope")).status).toBe(404);
  });

  test("deploying one creates a new private app with a fresh name and makes it live", async () => {
    const { api, email } = await signIn();
    const res = await api("POST", "/v1/templates/prototype/deploy", {});
    expect(res.status).toBe(201);
    const app = res.body["app"];
    expect(app["slug"]).toMatch(/^prototype-[0-9a-f]{4}$/);
    expect(app).toMatchObject({ visibility: "restricted", runtime_tier: "static", owner_email: email });
    expect(app["active_release_id"]).toBe(res.body["release"]["id"]);
    expect(res.body["template"]["id"]).toBe("prototype");
    // Twice: two apps, never a redeploy over the first.
    const again = await api("POST", "/v1/templates/prototype/deploy");
    expect(again.status).toBe(201);
    expect(again.body["app"]["id"]).not.toBe(app["id"]);
    const listed = (await api("GET", "/v1/apps")).body["apps"].map((a: Body) => a["id"]);
    expect(listed).toEqual(expect.arrayContaining([app["id"], again.body["app"]["id"]]));
  });

  test("every template passes the deploy checks (secret scan, phishing scan, manifest) and goes live", async () => {
    const { api } = await signIn();
    for (const id of TEMPLATE_IDS) {
      const res = await api("POST", `/v1/templates/${id}/deploy`);
      expect({ id, status: res.status, error: res.body["error"] }).toEqual({ id, status: 201, error: undefined });
      expect(res.body["missing_required_env"]).toEqual([]);
      expect(res.body["app"]["content_flagged_at"] ?? 0).toBe(0);
    }
  });

  test("the webhook logger's manifest opens only its signed webhook path", async () => {
    const { api } = await signIn();
    const res = await api("POST", "/v1/templates/webhook-logger/deploy");
    const status = await api("GET", `/v1/apps/${res.body["app"]["id"]}/status`);
    expect(status.body["webhooks"]).toEqual([
      {
        path: "/hooks/incoming",
        methods: ["POST"],
        verify: { type: "hmac-sha256", header: "X-Hub-Signature-256", secret_env: "WEBHOOK_SECRET", prefix: "sha256=" },
      },
    ]);
  });

  test("a chosen name is used, and a taken one is refused without creating anything", async () => {
    const { api } = await signIn();
    const name = `my-form-${n}`;
    const res = await api("POST", "/v1/templates/form-sqlite/deploy", { name });
    expect(res.status).toBe(201);
    expect(res.body["app"]["slug"]).toBe(name);
    const before = (await api("GET", "/v1/apps")).body["apps"].length;
    const taken = await api("POST", "/v1/templates/prototype/deploy", { name });
    expect(taken.status).toBe(409);
    expect(taken.body["error"]).toBe("app_slug_taken");
    expect((await api("GET", "/v1/apps")).body["apps"].length).toBe(before);
    expect((await api("POST", "/v1/templates/prototype/deploy", { name: 42 })).status).toBe(400);
    expect((await api("POST", "/v1/templates/nope/deploy")).status).toBe(404);
  });

  /** The app lifecycle events audited as `email` (created, deleted). */
  const lifecycle = async (email: string) =>
    (
      await store.db.all<{ event_type: string; actor_type: string }>(
        `SELECT event_type, actor_type FROM audit_events
         WHERE actor_email = ? AND event_type IN ('app.created', 'app.deleted') ORDER BY created_at, id`,
        email,
      )
    ).map((e) => `${e.event_type}:${e.actor_type}`);

  test("over the daily deploy quota, the deploy is refused before any app is created (no create-then-delete)", async () => {
    const { api, email } = await signIn();
    const user = (await store.users.getByEmail(email))!;
    await store.quotas.setOverrides(user.id, { deploys_per_day: 1 }, "ops@easier.test", "test");
    expect((await api("POST", "/v1/templates/prototype/deploy")).status).toBe(201);
    const refused = await api("POST", "/v1/templates/csv-dashboard/deploy");
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ error: "quota_exceeded", limit: "deploys_per_day" });
    const apps = (await api("GET", "/v1/apps")).body["apps"] as Body[];
    expect(apps.map((a) => a["slug"]).filter((s: string) => s.startsWith("csv-dashboard-"))).toEqual([]);
    expect(await lifecycle(email)).toEqual(["app.created:human"]);
  });

  test("over active_apps, the deploy is refused before any app is created", async () => {
    const { api, email } = await signIn();
    const user = (await store.users.getByEmail(email))!;
    await store.quotas.setOverrides(user.id, { active_apps: 1 }, "ops@easier.test", "test");
    expect((await api("POST", "/v1/templates/prototype/deploy")).status).toBe(201);
    const refused = await api("POST", "/v1/templates/prototype/deploy");
    expect(refused.status).toBe(402);
    expect(refused.body).toMatchObject({ error: "quota_exceeded", limit: "active_apps" });
    expect((await api("GET", "/v1/apps")).body["apps"]).toHaveLength(1);
    expect(await lifecycle(email)).toEqual(["app.created:human"]);
  });

  test("an agent's deploy_template refused after the app exists (a scan) removes the app, audited as the agent", async () => {
    const { api, email } = await signIn(handle, "agent");
    // The scans run on the release; refuse the next one as the secret scan does.
    const create = store.releases.create;
    store.releases.create = (async () => {
      throw new DomainError("secret_detected", 422, "Hardcoded secrets detected.");
    }) as typeof create;
    let refused: Awaited<ReturnType<typeof api>>;
    try {
      refused = await api("POST", "/v1/templates/prototype/deploy");
    } finally {
      store.releases.create = create;
    }
    expect(refused.status).toBe(422);
    expect(refused.body["error"]).toBe("secret_detected");
    expect((await api("GET", "/v1/apps")).body["apps"]).toEqual([]);
    // (app.created is always audited as a person, by Apps.createOrGet; the removal is the agent's.)
    expect((await lifecycle(email)).sort()).toEqual(["app.created:human", "app.deleted:agent"]);
    // The agent's next deploy works as usual.
    const ok = await api("POST", "/v1/templates/prototype/deploy");
    expect(ok.status).toBe(201);
    expect(ok.body["release"]["actor_type"]).toBe("agent");
  });

  test("where server apps can't run, server templates are listed as unavailable and refused before any app exists", async () => {
    const prev = { node: process.env["NODE_ENV"], dyn: process.env["EASIER_DYNAMIC_RUNTIME"] };
    process.env["NODE_ENV"] = "production";
    delete process.env["EASIER_DYNAMIC_RUNTIME"];
    let prodHandle: typeof handle;
    try {
      prodHandle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "http://localhost:3000" });
    } finally {
      process.env["NODE_ENV"] = prev.node;
      if (prev.dyn !== undefined) process.env["EASIER_DYNAMIC_RUNTIME"] = prev.dyn;
    }
    const { api } = await signIn(prodHandle);
    const listed = (await api("GET", "/v1/templates")).body["templates"] as Body[];
    expect(Object.fromEntries(listed.map((t) => [t["id"], t["available"]]))).toEqual({
      prototype: true,
      "csv-dashboard": true,
      "form-sqlite": false,
      "webhook-logger": false,
    });
    expect(listed.find((t) => t["id"] === "form-sqlite")!["unavailable_reason"]).toContain("database");
    const refused = await api("POST", "/v1/templates/form-sqlite/deploy");
    expect(refused.status).toBe(422);
    expect(refused.body["error"]).toBe("template_unavailable");
    expect((await api("GET", "/v1/apps")).body["apps"]).toEqual([]);
  });

  test("first-run: sign-up time, then the first visit by someone else to one of the user's apps", async () => {
    const { api } = await signIn();
    const empty = await api("GET", "/v1/me/first-run");
    expect(empty.status).toBe(200);
    expect(Date.parse(empty.body["signed_up_at"])).not.toBeNaN();
    expect(empty.body["first_viewer_visit"]).toBeNull();
    expect(empty.body).toMatchObject({ first_deploy_at: null, first_share_at: null });
    const app = (await api("POST", "/v1/templates/prototype/deploy")).body["app"];
    const at = Date.now() - 5_000;
    const envId = (await store.apps.getById(app["id"]))!.env_id;
    await store.activation.noteVisits(envId, { [app["id"]]: { viewer: 1, anonymous: 0, firstAt: at } }, Date.now());
    const visited = (await api("GET", "/v1/me/first-run")).body;
    expect(visited["first_viewer_visit"]).toEqual({ app_id: app["id"], at: new Date(at).toISOString() });
  });

  test("first-run: the first deploy and first share, as the funnel counts them, stay after unsharing and deleting", async () => {
    const { api, email } = await signIn();
    const app = (await api("POST", "/v1/templates/prototype/deploy")).body["app"];
    const deployed = (await api("GET", "/v1/me/first-run")).body;
    expect(Date.parse(deployed["first_deploy_at"])).not.toBeNaN();
    expect(deployed["first_share_at"]).toBeNull();
    // Narrowing (restricted) or granting the owner isn't a share.
    expect((await api("PUT", `/v1/apps/${app["id"]}/shares`, { visibility: "restricted" })).status).toBe(200);
    expect((await api("PUT", `/v1/apps/${app["id"]}/shares`, { grant: { email, role: "editor" } })).status).toBeLessThan(500);
    expect((await api("GET", "/v1/me/first-run")).body["first_share_at"]).toBeNull();
    // Widening is.
    expect((await api("PUT", `/v1/apps/${app["id"]}/shares`, { visibility: "org" })).status).toBe(200);
    const shared = (await api("GET", "/v1/me/first-run")).body;
    expect(Date.parse(shared["first_share_at"])).not.toBeNaN();
    // Unshared, then deleted: both milestones stay.
    expect((await api("PUT", `/v1/apps/${app["id"]}/shares`, { visibility: "restricted" })).status).toBe(200);
    expect((await api("DELETE", `/v1/apps/${app["id"]}`)).status).toBe(200);
    expect((await api("GET", "/v1/apps")).body["apps"]).toEqual([]);
    const after = (await api("GET", "/v1/me/first-run")).body;
    expect(after).toMatchObject({ first_deploy_at: deployed["first_deploy_at"], first_share_at: shared["first_share_at"] });
  });

  test("unavailableReason", () => {
    expect(unavailableReason({ runtime: "static" }, { server: false, sqlite: false, websockets: false })).toBeNull();
    expect(unavailableReason({ runtime: "server" }, { server: true, sqlite: false, websockets: false })).toBeNull();
    expect(unavailableReason({ runtime: "server" }, { server: false, sqlite: false, websockets: false })).toContain("Server apps");
    expect(unavailableReason({ runtime: "sqlite" }, { server: true, sqlite: false, websockets: false })).toContain("database");
  });
});
