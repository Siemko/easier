import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvSchema } from "@easier/varlock-bridge";
import { containerEnvironment, lambdaEnvironment } from "./lambda-env.ts";
import { createControlPlaneHandler, ControlPlaneStore, IapSseHub } from "./index.ts";
import { ControlDocs } from "./store/index.ts";
import { nonSensitiveSchemaSnippet } from "./store/app-config.ts";

const BASE = "http://localhost:4000";
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

async function harness() {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  const dir = mkdtempSync(join(tmpdir(), "easier-cfg-hints-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  const handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "http://localhost:3000" });
  const login = await handle(new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email: "alice@acme.com" }) }));
  const token = ((await login.json()) as { token: string }).token;
  const call = (method: string, path: string, body?: unknown) =>
    handle(
      new Request(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const created = (await (await call("POST", "/v1/apps", { name: "greeter" })).json()) as { app: { id: string } };
  const appId = created.app.id;
  const app = async () => (await store.apps.getById(appId))!;
  const setConfig = async (vars: Record<string, string>) => {
    const res = await call("PUT", `/v1/apps/${appId}/config`, { vars });
    return { res, body: (await res.json()) as Record<string, any> };
  };
  /** Deploys `.env.schema` (with a page, so the release goes live at once) and returns the live app. */
  const deploySchema = async (schema: string) => {
    const res = await call("POST", `/v1/apps/${appId}/deploy`, { files: { "index.html": "<p>hi</p>", ".env.schema": schema } });
    expect(res.status).toBe(200);
    return app();
  };
  return { store, call, appId, app, setConfig, deploySchema };
}

describe("setting config an agent can't declare as a secret", () => {
  test("with no .env.schema the refusal says the key is undeclared and shows the lines that fix it", async () => {
    const h = await harness();
    const { res, body } = await h.setConfig({ GREETING: "Hello from config" });
    expect(res.status).toBe(403);
    expect(body["error"]).toBe("sensitive_keys_require_human_channel");
    expect(body["blocked_keys"]).toEqual(["GREETING"]);
    expect(body["undeclared_keys"]).toEqual(["GREETING"]);
    expect(body["schema_snippet"]).toBe("# @sensitive=false\nGREETING=");
    expect(body["message"]).toContain("isn't declared in the app's .env.schema");
    expect(body["message"]).toContain("# @sensitive=false\nGREETING=");
    expect(body["message"]).toContain("deploy again");
    expect(body["fix"]).toContain(".env.schema");
    // Nothing was stored.
    expect(await h.store.documents.read(ControlDocs.appConfig(h.appId))).toEqual({});
  });

  test("the snippet it gives declares the key non-sensitive, and after a deploy the key can be set", async () => {
    const h = await harness();
    const { body } = await h.setConfig({ GREETING: "Hello from config" });
    const parsed = parseEnvSchema(body["schema_snippet"]);
    expect(parsed.entries).toMatchObject([{ key: "GREETING", sensitive: false }]);

    await h.deploySchema(body["schema_snippet"]);
    const ok = await h.setConfig({ GREETING: "Hello from config" });
    expect(ok.res.status).toBe(200);
    expect(ok.body["updated_keys"]).toEqual(["GREETING"]);

    // What the app's process sees: the runtime config document (the IAP's), and the Lambda and container environments.
    const app = await h.app();
    expect(await h.store.documents.read(ControlDocs.appConfig(h.appId))).toEqual({ GREETING: "Hello from config" });
    const config = h.store.appConfig.runtimeConfig(app);
    expect(config).toEqual({ GREETING: "Hello from config" });
    expect(lambdaEnvironment(app.id, config, {})).toMatchObject({ GREETING: "Hello from config", PORT: "8080" });
    expect(containerEnvironment(app.id, config, {})).toMatchObject({ GREETING: "Hello from config", PORT: "8080" });
  });

  test("a key declared with a default reaches the app before anything is set", async () => {
    const h = await harness();
    const app = await h.deploySchema("# @sensitive=false\nGREETING=Hello default\n");
    expect(h.store.appConfig.runtimeConfig(app)).toEqual({ GREETING: "Hello default" });
    expect(lambdaEnvironment(app.id, h.store.appConfig.runtimeConfig(app), {})["GREETING"]).toBe("Hello default");
    // Setting it overrides the default.
    expect((await h.setConfig({ GREETING: "Hi" })).res.status).toBe(200);
    expect(h.store.appConfig.runtimeConfig(await h.app())).toEqual({ GREETING: "Hi" });
  });

  test("a key missing from a schema is undeclared too; a declared secret keeps the human-channel message", async () => {
    const h = await harness();
    await h.deploySchema("# @sensitive=true\nAPI_TOKEN=\n");
    const { res, body } = await h.setConfig({ GREETING: "hi", API_TOKEN: "nope" });
    expect(res.status).toBe(403);
    expect(body["blocked_keys"]).toEqual(["GREETING", "API_TOKEN"]);
    expect(body["undeclared_keys"]).toEqual(["GREETING"]);
    expect(body["schema_snippet"]).toBe("# @sensitive=false\nGREETING=");
    expect(body["message"]).toContain("API_TOKEN is declared @sensitive=true");
    expect(body["message"]).toContain("`easier env set`");
    expect(body["message"]).not.toContain("# @sensitive=false\nAPI_TOKEN");
  });

  test("a key declared @sensitive=true only: the human-channel message, no schema hint", async () => {
    const h = await harness();
    await h.deploySchema("# @sensitive=true\nAPI_TOKEN=\n");
    const { res, body } = await h.setConfig({ API_TOKEN: "nope" });
    expect(res.status).toBe(403);
    expect(body["error"]).toBe("sensitive_keys_require_human_channel");
    expect(body["blocked_keys"]).toEqual(["API_TOKEN"]);
    expect(body["undeclared_keys"]).toBeUndefined();
    expect(body["schema_snippet"]).toBeUndefined();
    expect(body["message"]).toContain("`easier env set`");
    expect(body["message"]).not.toContain("isn't declared");
  });

  test("undeclared keys stay secrets under @defaultSensitive=false only when the schema says so", async () => {
    const h = await harness();
    await h.deploySchema("# @defaultSensitive=false\n# ---\n\nOTHER=\n");
    expect((await h.setConfig({ GREETING: "hi" })).res.status).toBe(200);
  });

  test("nonSensitiveSchemaSnippet lists one declaration per key", () => {
    expect(nonSensitiveSchemaSnippet(["A", "B"])).toBe("# @sensitive=false\nA=\n\n# @sensitive=false\nB=");
    expect(parseEnvSchema(nonSensitiveSchemaSnippet(["A", "B"])).entries.map((e) => [e.key, e.sensitive])).toEqual([
      ["A", false],
      ["B", false],
    ]);
  });
});
