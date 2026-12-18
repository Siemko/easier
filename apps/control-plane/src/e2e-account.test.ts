import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2E_EMAIL, E2E_VIEWER_EMAIL, parseE2eCredential, syncE2eAccounts, syncE2eAccountsFromEnv } from "./e2e-account.ts";
import { createControlPlaneHandler } from "./server.ts";
import { IapSseHub } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";

const OWNER = `eas_${"c1".repeat(24)}`;
const VIEWER = `eas_${"d2".repeat(24)}`;
const OWNER_ROTATED = `eas_${"e3".repeat(24)}`;
const VIEWER_ROTATED = `eas_${"f4".repeat(24)}`;
const CREDENTIAL = { token: OWNER, viewerToken: VIEWER, generation: 1 };

let dir: string;
let store: ControlPlaneStore;
let sse: IapSseHub;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-e2e-account-test-"));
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

describe("parseE2eCredential", () => {
  test("reads both tokens and the generation from one secret value", () => {
    expect(parseE2eCredential(undefined)).toBeUndefined();
    expect(parseE2eCredential(JSON.stringify({ token: OWNER, viewer_token: VIEWER, generation: 2 }))).toEqual({
      token: OWNER,
      viewerToken: VIEWER,
      generation: 2,
    });
  });

  test("refuses a credential without both tokens, or with the same token twice", () => {
    expect(() => parseE2eCredential("nope")).toThrow("expected JSON");
    expect(() => parseE2eCredential(JSON.stringify({ viewer_token: VIEWER, generation: 1 }))).toThrow("missing token");
    expect(() => parseE2eCredential(JSON.stringify({ token: OWNER, generation: 1 }))).toThrow("missing viewer_token");
    expect(() => parseE2eCredential(JSON.stringify({ token: OWNER, viewer_token: OWNER, generation: 1 }))).toThrow(
      "must differ",
    );
  });
});

describe("syncE2eAccounts", () => {
  test("provisions a human owner on the internal plan and an agent viewer, each an org of its own", async () => {
    expect(await syncE2eAccounts(store, CREDENTIAL)).toEqual({ enabled: true, active: true });
    expect(await syncE2eAccounts(store, CREDENTIAL)).toEqual({ enabled: true, active: true });
    const owner = await store.sessions.resolveToken(OWNER);
    expect(owner).toMatchObject({ actorType: "human", kind: "service", user: { email: E2E_EMAIL, org_domain: "e2e.invalid" } });
    expect((await store.quotas.account(owner!.user.id)).plan).toBe("internal");
    const viewer = await store.sessions.resolveToken(VIEWER);
    expect(viewer).toMatchObject({
      actorType: "agent",
      kind: "service",
      user: { email: E2E_VIEWER_EMAIL, org_domain: "e2e-viewer.invalid" },
    });
    expect((await store.quotas.account(viewer!.user.id)).plan).toBe("free");
  });

  test("the owner's token does what a person does, but can't mint tokens or use operator endpoints", async () => {
    await syncE2eAccounts(store, CREDENTIAL);
    const handle = createControlPlaneHandler(store, sse);

    const me = (await (await call(handle, OWNER, "GET", "/v1/me")).json()) as {
      actor_type: string;
      public_sharing: { allowed: boolean };
    };
    expect(me).toMatchObject({ actor_type: "human", public_sharing: { allowed: true } });

    const created = await call(handle, OWNER, "POST", "/v1/apps", { name: "e2e-run-static" });
    expect(created.status).toBe(201);
    const { app } = (await created.json()) as { app: { id: string } };
    expect((await call(handle, OWNER, "POST", `/v1/apps/${app.id}/secrets`, { secrets: { A: "b" } })).status).toBe(200);
    expect(
      (await call(handle, OWNER, "PUT", `/v1/apps/${app.id}/shares`, { grant: { email: E2E_VIEWER_EMAIL, role: "user" } }))
        .status,
    ).toBe(200);
    expect((await call(handle, OWNER, "PUT", `/v1/apps/${app.id}/shares`, { visibility: "public" })).status).toBe(200);

    // A leaked token can't outlive its rotation through tokens minted from it.
    expect((await call(handle, OWNER, "POST", "/v1/auth/cli-tokens")).status).toBe(401);
    expect((await call(handle, OWNER, "POST", "/v1/auth/agent-tokens", {})).status).toBe(401);
    expect((await call(handle, OWNER, "GET", "/v1/ops/funnel")).status).toBe(403);

    expect((await call(handle, OWNER, "DELETE", `/v1/apps/${app.id}`)).status).toBe(200);
  });

  test("the viewer's agent token can't change anyone's sharing or delete apps", async () => {
    await syncE2eAccounts(store, CREDENTIAL);
    const handle = createControlPlaneHandler(store, sse);
    const owner = (await store.sessions.resolveToken(OWNER))!.user;
    const app = (await store.apps.createOrGet(owner, "e2e-owned")).app;
    expect((await call(handle, VIEWER, "DELETE", `/v1/apps/${app.id}`)).status).toBe(403);
    expect((await call(handle, VIEWER, "POST", "/v1/auth/agent-tokens", {})).status).toBe(403);
  });

  test("rotating revokes the old tokens; removing the credential revokes everything", async () => {
    await syncE2eAccounts(store, CREDENTIAL);
    expect(await syncE2eAccounts(store, { token: OWNER_ROTATED, viewerToken: VIEWER_ROTATED, generation: 2 })).toEqual({
      enabled: true,
      active: true,
    });
    expect(await store.sessions.resolveToken(OWNER)).toBeNull();
    expect(await store.sessions.resolveToken(VIEWER)).toBeNull();

    // A task starting late with the old secret version can't bring the old tokens back.
    expect(await syncE2eAccounts(store, CREDENTIAL)).toEqual({ enabled: true, active: false });
    expect(await store.sessions.resolveToken(OWNER)).toBeNull();

    expect(await syncE2eAccounts(store, undefined)).toEqual({ enabled: false, active: false });
    expect(await store.sessions.resolveToken(OWNER_ROTATED)).toBeNull();
    expect(await store.sessions.resolveToken(VIEWER_ROTATED)).toBeNull();
  });

  test("a malformed credential warns and disables both accounts instead of stopping the control plane", async () => {
    await syncE2eAccounts(store, CREDENTIAL);
    for (const raw of [
      "not json",
      JSON.stringify({ token: OWNER_ROTATED, generation: 2 }),
      JSON.stringify({ token: OWNER_ROTATED, viewer_token: "eas_short", generation: 2 }),
      JSON.stringify({ token: OWNER_ROTATED, viewer_token: VIEWER_ROTATED, generation: 0 }),
    ]) {
      const warnings: string[] = [];
      expect(await syncE2eAccountsFromEnv(store, raw, (m) => warnings.push(m))).toEqual({ enabled: false, active: false });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("e2e accounts are disabled");
    }
    expect(await store.sessions.resolveToken(OWNER)).toBeNull();
    expect(await store.sessions.resolveToken(VIEWER)).toBeNull();

    const warnings: string[] = [];
    const good = JSON.stringify({ token: OWNER_ROTATED, viewer_token: VIEWER_ROTATED, generation: 3 });
    expect(await syncE2eAccountsFromEnv(store, good, (m) => warnings.push(m))).toEqual({ enabled: true, active: true });
    expect(await syncE2eAccountsFromEnv(store, undefined, (m) => warnings.push(m))).toEqual({ enabled: false, active: false });
    expect(warnings).toEqual([]);
  });

  test("swapped tokens (one account's token for the other) disable both accounts", async () => {
    await syncE2eAccounts(store, CREDENTIAL);
    const warnings: string[] = [];
    const swapped = JSON.stringify({ token: VIEWER, viewer_token: OWNER, generation: 2 });
    expect(await syncE2eAccountsFromEnv(store, swapped, (m) => warnings.push(m))).toEqual({ enabled: false, active: false });
    expect(warnings[0]).toContain("already assigned to another user");
    expect(await store.sessions.resolveToken(OWNER)).toBeNull();
    expect(await store.sessions.resolveToken(VIEWER)).toBeNull();
  });
});
