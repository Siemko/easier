import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import type { EnvLock } from "../store/dataplane-tokens.ts";
import { ControlPlaneStore } from "../store/index.ts";
import { hashSecret } from "../store/tokens.ts";

const BASE = "http://localhost:4000";
const OPERATOR = { operator: "oncall@easier.sh", reason: "test" };
const ENV_VARS = ["NODE_ENV", "EASIER_DATAPLANE_TOKEN", "EASIER_LEGACY_DATAPLANE_ENV", "EASIER_DEFAULT_ENV_ID"];

let dir: string;
let store: ControlPlaneStore;
let hub: IapSseHub;
let handle: (req: Request) => Promise<Response>;
let tokenA: string;
let tokenB: string;
let appA: string;
let appB: string;
let saved: Record<string, string | undefined>;

beforeAll(async () => {
  saved = Object.fromEntries(ENV_VARS.map((k) => [k, process.env[k]]));
  for (const k of ENV_VARS) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), "easier-dataplane-auth-"));
  store = await ControlPlaneStore.open({
    dbPath: ":memory:",
    storageDir: join(dir, "storage"),
    appDomain: "localhost",
  });
  hub = new IapSseHub(store.db, { pollIntervalMs: 10 });
  await hub.start();
  handle = createControlPlaneHandler(store, hub, { iapPort: 8080, webOrigin: "http://localhost:3000" });
  const issue = async (env: string) => {
    const issued = await locked(env, (lock) => store.dataplaneTokens.issue(lock, OPERATOR));
    if (!issued.ok) throw new Error(issued.error);
    return issued.token;
  };
  tokenA = await issue("env-a");
  tokenB = await issue("env-b");
  const alice = await store.users.upsert("alice@acme.com");
  appA = (await store.apps.createOrGet(alice, "in-a")).app.id;
  appB = (await store.apps.createOrGet(alice, "in-b")).app.id;
  await store.db.run("UPDATE apps SET env_id = 'env-a' WHERE id = ?", appA);
  await store.db.run("UPDATE apps SET env_id = 'env-b' WHERE id = ?", appB);
});

afterEach(() => {
  for (const k of ENV_VARS) delete process.env[k];
});

afterAll(async () => {
  await hub.stop();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** Runs `fn` holding the environment's token lifecycle lock (as the ops script does). */
async function locked<T>(env: string, fn: (lock: EnvLock) => Promise<T>): Promise<T> {
  const result = await store.dataplaneTokens.withEnvLock(env, "test", fn);
  if (!result.ok) throw new Error(`locked by ${result.holder}`);
  return result.value;
}

const bearer = (token?: string): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {});

function stream(env: string, token?: string, oneshot = true): Promise<Response> {
  return handle(
    new Request(`${BASE}/v1/dataplane/environments/${env}/stream${oneshot ? "?oneshot=1" : ""}`, {
      headers: bearer(token),
    }),
  );
}

function post(path: string, body: unknown, token?: string): Promise<Response> {
  return handle(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...bearer(token) },
      body: JSON.stringify(body),
    }),
  );
}

const report = { task_arn: "arn:aws:ecs:eu-west-1:123456789012:task/easier-env-a/abc123", seq: 1, apps: {} };

async function status(res: Response): Promise<[number, string]> {
  const text = await res.text();
  let error = "";
  try {
    error = (JSON.parse(text) as { error?: string }).error ?? "";
  } catch {
    // an SSE body
  }
  return [res.status, error];
}

describe("per-environment data-plane tokens", () => {
  test("a token acts for its own environment only: every data-plane route refuses another (403)", async () => {
    process.env["NODE_ENV"] = "production";
    expect((await stream("env-a", tokenA)).status).toBe(200);
    expect((await stream("env-b", tokenB)).status).toBe(200);
    expect(await status(await stream("env-b", tokenA))).toEqual([403, "dataplane_env_mismatch"]);
    expect(await status(await post("/v1/dataplane/environments/env-b/activity", report, tokenA))).toEqual([
      403,
      "dataplane_env_mismatch",
    ]);
    const wake = { trigger: "request", anonymous: false, client: "" };
    expect(await status(await post(`/v1/dataplane/environments/env-b/apps/${appB}/wake`, wake, tokenA))).toEqual([
      403,
      "dataplane_env_mismatch",
    ]);
    // Its own environment gets past authentication (no container runtime here: the app is unknown to it).
    expect((await post(`/v1/dataplane/environments/env-a/apps/${appA}/wake`, wake, tokenA)).status).toBe(404);
  });

  test("unknown, malformed, user and missing credentials are 401 in production", async () => {
    process.env["NODE_ENV"] = "production";
    const alice = (await store.users.getByEmail("alice@acme.com"))!;
    const userToken = (await store.sessions.createToken(alice.id, "cli")).token;
    for (const token of [undefined, "edp_" + "0".repeat(48), "nope", userToken, tokenA.toUpperCase()]) {
      expect(await status(await stream("env-a", token))).toEqual([401, "unauthorized_dataplane"]);
    }
  });

  test("auth code exchange: only the app's environment may redeem its codes, and a refusal doesn't burn the code", async () => {
    process.env["NODE_ENV"] = "production";
    const alice = (await store.users.getByEmail("alice@acme.com"))!;
    const code = await store.sessions.createAuthCode(appA, alice.id, alice.session_ver);
    expect(await status(await post("/v1/auth/exchange", { code, app_id: appA }, tokenB))).toEqual([
      403,
      "dataplane_env_mismatch",
    ]);
    const ok = await post("/v1/auth/exchange", { code, app_id: appA }, tokenA);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { email: string }).email).toBe("alice@acme.com");
    expect(await status(await post("/v1/auth/exchange", { code, app_id: appA }, tokenA))).toEqual([
      401,
      "invalid_or_expired_code",
    ]);
  });

  test("two active tokens per environment (rotation); a third is refused; revoked tokens stop working", async () => {
    process.env["NODE_ENV"] = "production";
    const next = await locked("env-a", (lock) => store.dataplaneTokens.issue(lock, OPERATOR));
    if (!next.ok) throw new Error(next.error);
    expect(next.token).toMatch(/^edp_[0-9a-f]{48}$/);
    expect(await locked("env-a", (lock) => store.dataplaneTokens.issue(lock, OPERATOR))).toEqual({
      ok: false,
      error: "too_many_active_tokens",
      active: 2,
    });
    expect((await stream("env-a", tokenA)).status).toBe(200);
    expect((await stream("env-a", next.token)).status).toBe(200);

    const live = await stream("env-a", tokenA, false);
    expect(live.status).toBe(200);
    const reader = live.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: snapshot");

    expect(
      await locked("env-a", (lock) =>
        store.dataplaneTokens.finishRotation(lock, next.prefix, [tokenA.slice(0, 12)], OPERATOR),
      ),
    ).toEqual({
      ok: true,
      revoked: [tokenA.slice(0, 12)],
    });
    // The revocation closes the environment's streams on every process (the IAPs reconnect and authenticate again).
    const ended = await Promise.race([
      (async () => {
        for (;;) if ((await reader.read()).done) return true;
      })(),
      Bun.sleep(3_000).then(() => false),
    ]);
    expect(ended).toBe(true);
    expect(await status(await stream("env-a", tokenA))).toEqual([401, "unauthorized_dataplane"]);
    expect((await stream("env-a", next.token)).status).toBe(200);
    tokenA = next.token;
  });

  test("only hashes and display prefixes are stored; use is recorded; nothing secret is logged", async () => {
    const rows = await store.db.all<Record<string, unknown>>("SELECT * FROM dataplane_tokens WHERE env_id = 'env-b'");
    expect(rows).toHaveLength(1);
    expect(rows[0]!["token_hash"]).toBe(hashSecret(tokenB));
    expect(rows[0]!["token_prefix"]).toBe(tokenB.slice(0, 12));
    expect(JSON.stringify(rows)).not.toContain(tokenB);
    expect(Number(rows[0]!["last_used_at"])).toBeGreaterThan(0);

    const audits = await store.db.all<{ event_type: string; app_id: string; metadata_json: string }>(
      "SELECT event_type, app_id, metadata_json FROM audit_events WHERE event_type LIKE 'dataplane_token.%'",
    );
    expect(audits.map((a) => a.event_type)).toContain("dataplane_token.issued");
    expect(audits.map((a) => a.event_type)).toContain("dataplane_token.revoked");
    expect(JSON.stringify(audits)).not.toMatch(/edp_[0-9a-f]{48}/);

    const warn = spyOn(console, "warn");
    try {
      process.env["NODE_ENV"] = "production";
      process.env["EASIER_DATAPLANE_TOKEN"] = "legacy-shared-secret-value";
      process.env["EASIER_LEGACY_DATAPLANE_ENV"] = "env-a";
      await stream("env-b", tokenB.slice(0, 20));
      await stream("env-b", "legacy-shared-secret-value");
      await stream("env-a", "legacy-shared-secret-value");
      const logged = warn.mock.calls.flat().join("\n");
      expect(logged).toContain("refused data-plane token shared: env mismatch (it belongs to env-a;");
      expect(logged).toContain("DEPRECATED: environment env-a authenticated with the shared EASIER_DATAPLANE_TOKEN");
      expect(logged).not.toContain("legacy-shared-secret-value");
      expect(logged).not.toContain(tokenB.slice(0, 20));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("council round 1", () => {
  test("a token revoked between authentication and subscription gets no stream (its resync went by)", async () => {
    process.env["NODE_ENV"] = "production";
    const issued = await locked("env-c", (lock) => store.dataplaneTokens.issue(lock, OPERATOR));
    if (!issued.ok) throw new Error(issued.error);
    const original = store.dataplaneTokens.authenticate.bind(store.dataplaneTokens);
    let interleaved = false;
    const spy = spyOn(store.dataplaneTokens, "authenticate").mockImplementation(async (raw, now) => {
      const result = await original(raw, now);
      if (!interleaved && raw === issued.token) {
        // The revocation lands right after this request authenticated: its resync marker is delivered (to no
        // stream of this request yet) before the handler subscribes.
        interleaved = true;
        await locked("env-c", (lock) => store.dataplaneTokens.revoke(lock, issued.prefix, OPERATOR));
        await hub.poll();
      }
      return result;
    });
    const warn = spyOn(console, "warn");
    try {
      const res = await stream("env-c", issued.token, false);
      if (res.status === 200) await res.body?.cancel(); // without the re-check: a live stream on a revoked token
      expect(await status(res)).toEqual([401, "unauthorized_dataplane"]);
      expect(interleaved).toBe(true);
      expect(warn.mock.calls.flat().join("\n")).toContain(
        `refused data-plane token ${issued.prefix}: revoked while its stream`,
      );
      expect(hub.subscriberCount()).toBe(0);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  test("an auth code presented for another app or environment is not consumed; unknown apps are 404 first", async () => {
    process.env["NODE_ENV"] = "production";
    const alice = (await store.users.getByEmail("alice@acme.com"))!;
    const sibling = (await store.apps.createOrGet(alice, "also-in-a")).app.id;
    await store.db.run("UPDATE apps SET env_id = 'env-a' WHERE id = ?", sibling);
    const code = await store.sessions.createAuthCode(appA, alice.id, alice.session_ver);

    expect(await status(await post("/v1/auth/exchange", { code, app_id: sibling }, tokenA))).toEqual([
      401,
      "invalid_or_expired_code",
    ]);
    expect(await status(await post("/v1/auth/exchange", { code, app_id: "app_nope" }, tokenA))).toEqual([
      404,
      "app_not_found",
    ]);
    // The store constrains the DELETE itself to the app and the environment.
    expect(await store.sessions.consumeAuthCode(code, appA, "env-b")).toBeNull();
    const ok = await post("/v1/auth/exchange", { code, app_id: appA }, tokenA);
    expect(ok.status).toBe(200);
    expect(await store.sessions.consumeAuthCode(code, appA, "env-a")).toBeNull();
  });

  test("refused tokens are logged by prefix (never the token), at most once a minute per prefix", async () => {
    process.env["NODE_ENV"] = "production";
    const fresh = createControlPlaneHandler(store, hub, { iapPort: 8080, webOrigin: "http://localhost:3000" });
    const get = (env: string, token?: string) =>
      fresh(new Request(`${BASE}/v1/dataplane/environments/${env}/stream?oneshot=1`, { headers: bearer(token) }));
    const issued = await locked("env-d", (lock) => store.dataplaneTokens.issue(lock, OPERATOR));
    if (!issued.ok) throw new Error(issued.error);
    await locked("env-d", (lock) => store.dataplaneTokens.revoke(lock, issued.prefix, OPERATOR));
    const unknown = `edp_${"ab".repeat(24)}`;
    const warn = spyOn(console, "warn");
    try {
      for (let i = 0; i < 3; i++) {
        await get("env-d", issued.token);
        await get("env-d", unknown);
        await get("env-d", "not-a-data-plane-token-secret");
        await get("env-b", tokenA);
        await get("env-d");
      }
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("refused data-plane token"));
      expect(lines).toEqual([
        `[dataplane] refused data-plane token ${issued.prefix}: revoked`,
        `[dataplane] refused data-plane token ${unknown.slice(0, 12)}: unknown`,
        expect.stringContaining(
          `[dataplane] refused data-plane token ${tokenA.slice(0, 12)}: env mismatch (it belongs to env-a;`,
        ),
        "[dataplane] refused data-plane token none: no bearer token",
      ]);
      const all = warn.mock.calls.flat().join("\n");
      for (const secret of [issued.token, unknown, "not-a-data-plane", tokenA]) expect(all).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("the shared token during the migration", () => {
  const LEGACY = "legacy-shared-secret-value";

  test("is accepted for its one configured environment only, with a deprecation warning", async () => {
    process.env["NODE_ENV"] = "production";
    process.env["EASIER_DATAPLANE_TOKEN"] = LEGACY;
    process.env["EASIER_LEGACY_DATAPLANE_ENV"] = "env-a";
    const warn = spyOn(console, "warn");
    try {
      expect((await stream("env-a", LEGACY)).status).toBe(200);
      expect(await status(await stream("env-b", LEGACY))).toEqual([403, "dataplane_env_mismatch"]);
      expect(await status(await post("/v1/auth/exchange", { code: "x", app_id: appB }, LEGACY))).toEqual([
        403,
        "dataplane_env_mismatch",
      ]);
      // Per-environment tokens keep working alongside it.
      expect((await stream("env-b", tokenB)).status).toBe(200);
      expect(await status(await stream("env-a", `${LEGACY}x`))).toEqual([401, "unauthorized_dataplane"]);
    } finally {
      warn.mockRestore();
    }
  });

  test("is refused in production unless EASIER_LEGACY_DATAPLANE_ENV names its environment", async () => {
    process.env["NODE_ENV"] = "production";
    process.env["EASIER_DATAPLANE_TOKEN"] = LEGACY;
    const warn = spyOn(console, "warn");
    try {
      expect(await status(await stream("env-a", LEGACY))).toEqual([401, "unauthorized_dataplane"]);
    } finally {
      warn.mockRestore();
    }
    // Outside production it defaults to this deployment's environment.
    process.env["NODE_ENV"] = "development";
    process.env["EASIER_DEFAULT_ENV_ID"] = "env-b";
    expect((await stream("env-b", LEGACY)).status).toBe(200);
    expect((await stream("env-a", LEGACY)).status).toBe(403);
  });

  test("without any shared token, development accepts anything and production nothing", async () => {
    process.env["NODE_ENV"] = "development";
    expect((await stream("env-a")).status).toBe(200);
    expect((await stream("env-b", "whatever")).status).toBe(200);
    // A real token still binds its environment in development.
    expect((await stream("env-b", tokenA)).status).toBe(403);
    process.env["NODE_ENV"] = "production";
    expect((await stream("env-a")).status).toBe(401);
  });
});
