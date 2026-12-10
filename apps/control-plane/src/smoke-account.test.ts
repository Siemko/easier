import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler } from "./server.ts";
import { parseSmokeCredential, SMOKE_APP_SLUG, SMOKE_EMAIL, syncSmokeAccount } from "./smoke-account.ts";
import { IapSseHub } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";

const TOKEN = `eas_${"ab".repeat(24)}`;
const ROTATED = `eas_${"cd".repeat(24)}`;

let dir: string;
let store: ControlPlaneStore;
let sse: IapSseHub;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-smoke-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
  sse = new IapSseHub(store.db);
});
afterEach(async () => {
  await sse.stop(10);
  rmSync(dir, { recursive: true, force: true });
});

const call = (handle: (req: Request) => Promise<Response>, method: string, path: string, body?: unknown) =>
  handle(
    new Request(`http://localhost:4000${path}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

describe("parseSmokeCredential", () => {
  test("parses the whole secret JSON and rejects anything else without echoing it", () => {
    expect(parseSmokeCredential(undefined)).toBeUndefined();
    expect(parseSmokeCredential(JSON.stringify({ token: TOKEN, generation: 3 }))).toEqual({
      token: TOKEN,
      generation: 3,
    });
    expect(() => parseSmokeCredential(TOKEN)).toThrow(/expected JSON/);
    expect(() => parseSmokeCredential("{}")).toThrow(/missing token/);
  });
});

describe("syncSmokeAccount", () => {
  test("provisions an isolated agent account with a public smoke app", async () => {
    await syncSmokeAccount(store, sse, { token: TOKEN, generation: 1 });
    await syncSmokeAccount(store, sse, { token: TOKEN, generation: 1 }); // idempotent
    const session = await store.sessions.resolveToken(TOKEN);
    expect(session).toMatchObject({ actorType: "agent", user: { email: SMOKE_EMAIL, org_domain: "smoke.invalid" } });
    const app = await store.apps.getBySlug(SMOKE_APP_SLUG);
    expect(app).toMatchObject({ owner_user_id: session!.user.id, visibility: "public" });
  });

  test("the smoke token can deploy its app but can't mint tokens, write secrets or delete apps", async () => {
    await syncSmokeAccount(store, sse, { token: TOKEN, generation: 1 });
    const handle = createControlPlaneHandler(store, sse);
    const app = (await store.apps.getBySlug(SMOKE_APP_SLUG))!;

    expect((await call(handle, "POST", "/v1/apps", { name: SMOKE_APP_SLUG })).status).toBe(200);
    expect((await call(handle, "POST", `/v1/apps/${app.id}/deploy`, { files: { "index.html": "ok" } })).status).toBe(
      200,
    );
    expect((await call(handle, "POST", "/v1/auth/cli-tokens")).status).toBe(403);
    expect((await call(handle, "POST", "/v1/auth/agent-tokens")).status).toBe(403);
    expect((await call(handle, "POST", `/v1/apps/${app.id}/secrets`, { secrets: { A: "b" } })).status).toBe(403);
    expect((await call(handle, "DELETE", `/v1/apps/${app.id}`)).status).toBe(403);
  });

  test("rotating the token revokes the old one; removing it revokes everything", async () => {
    await syncSmokeAccount(store, sse, { token: TOKEN, generation: 1 });
    await syncSmokeAccount(store, sse, { token: ROTATED, generation: 2 });
    expect(await store.sessions.resolveToken(TOKEN)).toBeNull();
    expect(await store.sessions.resolveToken(ROTATED)).not.toBeNull();

    expect(await syncSmokeAccount(store, sse, undefined)).toEqual({ enabled: false, appReady: false });
    expect(await store.sessions.resolveToken(ROTATED)).toBeNull();
  });

  test("a squatted smoke slug never blocks startup (the smoke test fails instead)", async () => {
    const mallory = await store.users.upsert("mallory@evil.example");
    await store.apps.createOrGet(mallory, SMOKE_APP_SLUG);
    const original = console.warn;
    console.warn = () => {};
    try {
      expect(await syncSmokeAccount(store, sse, { token: TOKEN, generation: 1 })).toEqual({
        enabled: true,
        appReady: false,
      });
    } finally {
      console.warn = original;
    }
    expect((await store.apps.getBySlug(SMOKE_APP_SLUG))?.owner_user_id).toBe(mallory.id);
  });

  test("the smoke token can't rename its app away (which would free the slug for squatting)", async () => {
    await syncSmokeAccount(store, sse, { token: TOKEN, generation: 1 });
    const handle = createControlPlaneHandler(store, sse);
    const app = (await store.apps.getBySlug(SMOKE_APP_SLUG))!;
    expect((await call(handle, "PATCH", `/v1/apps/${app.id}`, { slug: "login" })).status).toBe(403);
  });

  test("concurrent first-time bootstraps provision exactly one app", async () => {
    await Promise.all([
      syncSmokeAccount(store, sse, { token: TOKEN, generation: 1 }),
      syncSmokeAccount(store, sse, { token: TOKEN, generation: 1 }),
    ]);
    const app = await store.apps.getBySlug(SMOKE_APP_SLUG);
    expect(app?.visibility).toBe("public");
    const session = await store.sessions.resolveToken(TOKEN);
    expect(app?.owner_user_id).toBe(session!.user.id);
  });
});
