import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVAL_EMAIL, syncEvalAccount, syncEvalAccountFromEnv } from "./eval-account.ts";
import { createControlPlaneHandler } from "./server.ts";
import { syncSmokeAccount } from "./smoke-account.ts";
import { IapSseHub } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";

const TOKEN = `eas_${"ef".repeat(24)}`;
const ROTATED = `eas_${"01".repeat(24)}`;
const SMOKE = `eas_${"ab".repeat(24)}`;

let dir: string;
let store: ControlPlaneStore;
let sse: IapSseHub;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-eval-account-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
  sse = new IapSseHub(store.db);
});
afterEach(async () => {
  await sse.stop(10);
  rmSync(dir, { recursive: true, force: true });
});

const call = (
  handle: (req: Request) => Promise<Response>,
  token: string,
  method: string,
  path: string,
  body?: unknown,
) =>
  handle(
    new Request(`http://localhost:4000${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

describe("syncEvalAccount", () => {
  test("provisions an isolated agent account on the internal plan, with no app", async () => {
    expect(await syncEvalAccount(store, { token: TOKEN, generation: 1 })).toEqual({ enabled: true, active: true });
    expect(await syncEvalAccount(store, { token: TOKEN, generation: 1 })).toEqual({ enabled: true, active: true });
    const session = await store.sessions.resolveToken(TOKEN);
    expect(session).toMatchObject({ actorType: "agent", user: { email: EVAL_EMAIL, org_domain: "eval.invalid" } });
    expect((await store.quotas.account(session!.user.id)).plan).toBe("internal");
    expect(await store.apps.listForUser(session!.user)).toEqual([]);
  });

  test("the eval token deploys like an agent, and may delete only its own apps", async () => {
    await syncEvalAccount(store, { token: TOKEN, generation: 1 });
    await syncSmokeAccount(store, sse, { token: SMOKE, generation: 1 });
    const handle = createControlPlaneHandler(store, sse);

    const created = await call(handle, TOKEN, "POST", "/v1/apps", { name: "eval-hello" });
    expect(created.status).toBe(201);
    const { app } = (await created.json()) as { app: { id: string } };
    expect((await call(handle, TOKEN, "POST", `/v1/apps/${app.id}/deploy-static`, { files: { "index.html": "hi" } })).status).toBe(200);
    // Still an agent everywhere else: no tokens, no secrets, sharing wider than private needs a human.
    expect((await call(handle, TOKEN, "POST", "/v1/auth/agent-tokens")).status).toBe(403);
    expect((await call(handle, TOKEN, "POST", `/v1/apps/${app.id}/secrets`, { secrets: { A: "b" } })).status).toBe(403);
    expect((await call(handle, TOKEN, "PATCH", `/v1/apps/${app.id}`, { slug: "eval-renamed" })).status).toBe(403);
    const shared = await call(handle, TOKEN, "PUT", `/v1/apps/${app.id}/shares`, {
      grant: { email: "anna@example.com", role: "user" },
    });
    expect(shared.status).toBe(202);

    // Someone else's app: the owner check still applies (the smoke app is public, so the eval account sees it).
    const smokeApp = (await store.apps.getBySlug("easier-smoke"))!;
    expect((await call(handle, TOKEN, "DELETE", `/v1/apps/${smokeApp.id}`)).status).toBe(403);
    // The smoke account's agent token still can't delete anything.
    expect((await call(handle, SMOKE, "DELETE", `/v1/apps/${smokeApp.id}`)).status).toBe(403);

    const deleted = await call(handle, TOKEN, "DELETE", `/v1/apps/${app.id}`);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true, deleted_app_id: app.id });
  });

  test("a minted agent token of the same account can't delete (only the configured service token)", async () => {
    await syncEvalAccount(store, { token: TOKEN, generation: 1 });
    const user = (await store.sessions.resolveToken(TOKEN))!.user;
    const app = (await store.apps.createOrGet(user, "eval-minted")).app;
    const minted = await store.sessions.createToken(user.id, "agent");
    const handle = createControlPlaneHandler(store, sse);
    expect((await call(handle, minted.token, "DELETE", `/v1/apps/${app.id}`)).status).toBe(403);
  });

  test("rotating the token revokes the old one; removing it revokes everything", async () => {
    await syncEvalAccount(store, { token: TOKEN, generation: 1 });
    await syncEvalAccount(store, { token: ROTATED, generation: 2 });
    expect(await store.sessions.resolveToken(TOKEN)).toBeNull();
    expect(await store.sessions.resolveToken(ROTATED)).not.toBeNull();

    expect(await syncEvalAccount(store, undefined)).toEqual({ enabled: false, active: false });
    expect(await store.sessions.resolveToken(ROTATED)).toBeNull();
  });

  test("a malformed credential warns and disables the account instead of stopping the control plane", async () => {
    await syncEvalAccount(store, { token: TOKEN, generation: 1 });
    for (const raw of ["not json", '{"generation":2}', '{"token":"eas_short","generation":2}', `{"token":"${ROTATED}","generation":0}`]) {
      const warnings: string[] = [];
      expect(await syncEvalAccountFromEnv(store, raw, (m) => warnings.push(m))).toEqual({ enabled: false, active: false });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("eval account is disabled");
    }
    expect(await store.sessions.resolveToken(TOKEN)).toBeNull();

    // A good one (a higher generation) brings it back; unset disables it without a warning.
    const warnings: string[] = [];
    const good = JSON.stringify({ token: ROTATED, generation: 3 });
    expect(await syncEvalAccountFromEnv(store, good, (m) => warnings.push(m))).toEqual({ enabled: true, active: true });
    expect(await syncEvalAccountFromEnv(store, undefined, (m) => warnings.push(m))).toEqual({ enabled: false, active: false });
    expect(warnings).toEqual([]);
  });
});
