import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore, IapSseHub, createControlPlaneHandler } from "@easier/control-plane";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import pkg from "../package.json" with { type: "json" };
import serverJson from "../server.json" with { type: "json" };
import {
  DEFAULT_API_URL,
  EASIER_MCP_INSTRUCTIONS,
  EASIER_MCP_TOOLS,
  EasierMcpClient,
  collectDeployableFiles,
  createEasierMcpServer,
  encodeFileContent,
  isLocalApiUrl,
  mcpClientOptionsFromEnv,
} from "./index.ts";

async function setupMcpIntegration() {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  const dir = mkdtempSync(join(tmpdir(), "easier-mcp-test-"));
  const store = await ControlPlaneStore.open({
    dbPath: ":memory:",
    storageDir: join(dir, "storage"),
    appDomain: "localhost",
  });
  const sse = new IapSseHub(store.db);
  const handle = createControlPlaneHandler(store, sse, {
    iapPort: 8080,
    webOrigin: "http://localhost:3000",
  });

  const inProcessFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handle(req);
  }) as typeof fetch;

  const mcpApiClient = new EasierMcpClient({
    apiUrl: "http://localhost:4000",
    devEmail: "alice@acme.com",
    fetchImpl: inProcessFetch,
  });

  const server = createEasierMcpServer(mcpApiClient);
  const client = new Client({ name: "test-coding-agent", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    store,
    handle,
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function parseToolText(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("@easier/mcp config", () => {
  test("defaults to production and requires an agent token there", () => {
    const opts = mcpClientOptionsFromEnv({});
    expect(opts.apiUrl).toBe(DEFAULT_API_URL);
    expect(opts.agentToken).toBeUndefined();
    expect(() => new EasierMcpClient(opts)).toThrow(/EASIER_AGENT_TOKEN/);

    const withToken = mcpClientOptionsFromEnv({ EASIER_AGENT_TOKEN: "eas_agent" });
    expect(withToken.agentToken).toBe("eas_agent");
    expect(() => new EasierMcpClient(withToken)).not.toThrow();
    expect(mcpClientOptionsFromEnv({ EASIER_TOKEN: "eas_cli" }).agentToken).toBe("eas_cli");
  });

  test("allows dev login only against a local Control Plane", () => {
    expect(isLocalApiUrl("http://localhost:4000")).toBe(true);
    expect(isLocalApiUrl("http://127.0.0.1:4000")).toBe(true);
    expect(isLocalApiUrl("https://api.easier.sh")).toBe(false);
    expect(isLocalApiUrl("https://localhost.evil.example")).toBe(false);

    const local = mcpClientOptionsFromEnv({ EASIER_API_URL: "http://127.0.0.1:4000", EASIER_DEV_EMAIL: "bob@acme.com" });
    expect(local.devEmail).toBe("bob@acme.com");
    expect(() => new EasierMcpClient(local)).not.toThrow();
  });

  test("encodes binary files as base64 and keeps text files as strings", () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-mcp-files-"));
    try {
      const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
      writeFileSync(join(dir, "index.html"), "<h1>Héllo</h1>");
      writeFileSync(join(dir, "logo.png"), png);

      const { files } = collectDeployableFiles(dir);
      expect(files["index.html"]).toBe("<h1>Héllo</h1>");
      expect(files["logo.png"]).toEqual({ encoding: "base64", content: Buffer.from(png).toString("base64") });
      expect(encodeFileContent(new TextEncoder().encode("plain"))).toBe("plain");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The official MCP registry (registry.modelcontextprotocol.io) lists the server from server.json and checks it
// against the npm package: its name must be package.json's mcpName, and the version it names must be published.
// The release workflow publishes server.json after the npm package, so the two must agree in every commit.
describe("MCP registry listing (server.json)", () => {
  test("matches package.json", () => {
    expect(serverJson.name).toBe(pkg.mcpName);
    expect(serverJson.version).toBe(pkg.version);
    expect(serverJson.packages).toHaveLength(1);
    expect(serverJson.packages[0]).toMatchObject({
      registryType: "npm",
      registryBaseUrl: "https://registry.npmjs.org",
      identifier: pkg.name,
      version: pkg.version,
      runtimeHint: "npx",
      transport: { type: "stdio" },
    });
    expect(serverJson.repository.url).toBe(pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, ""));
    expect(serverJson.repository.subfolder).toBe(pkg.repository.directory);
  });

  test("follows the registry's rules", () => {
    expect(serverJson.$schema).toBe("https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json");
    // GitHub sign-in (and the release workflow's GitHub OIDC) may publish io.github.<owner>/*, case-sensitively.
    expect(serverJson.name).toMatch(/^io\.github\.Siemko\/[a-zA-Z0-9._-]+$/);
    expect(serverJson.description.length).toBeLessThanOrEqual(100);
    expect(serverJson.title.length).toBeLessThanOrEqual(100);
    const token = serverJson.packages[0]!.environmentVariables.find((v) => v.name === "EASIER_AGENT_TOKEN");
    expect(token).toMatchObject({ isRequired: true, isSecret: true });
  });

  test("the npm tarball doesn't ship it (release-npm.yml checks the exact file list)", () => {
    expect(pkg.files).toEqual(["dist", "CHANGELOG.md"]);
  });
});

// Agents read these instead of the code: every tool must be documented in the README and in llms-full.txt.
describe("tool docs", () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, path), "utf8");

  test("README.md and www.easier.sh/llms-full.txt list every tool", () => {
    const readme = read("../README.md");
    const llmsFull = read("../../web/public/llms-full.txt");
    for (const spec of EASIER_MCP_TOOLS) {
      expect(readme).toContain(`\`${spec.name}\``);
      expect(llmsFull).toContain(`\`${spec.name}\``);
    }
  });
});

describe("@easier/mcp", () => {
  test("lists all 13 tools (RFC-004's, get_usage, the templates' and the manifest reference) over live MCP transport", async () => {
    const { client, cleanup } = await setupMcpIntegration();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      for (const spec of EASIER_MCP_TOOLS) {
        expect(names).toContain(spec.name);
      }
      expect(tools).toHaveLength(13);
      // Agents must not report a server deploy as live before its build finished.
      const deployTool = tools.find((t) => t.name === "deploy_app")!;
      expect(deployTool.description).toContain("poll get_app_status until build.status");
      // A build is opt-in, answers 202 'building' and is not live yet.
      expect(deployTool.description).toContain("unless you pass build: true");
      expect(deployTool.description).toContain("HTTP 202");
      expect(deployTool.description).toContain("NOT live yet");
    } finally {
      await cleanup();
    }
  });

  test("deploy_app publishes a site with a build script as it is; build: true asks for a build, refused where none can run", async () => {
    const { client, cleanup } = await setupMcpIntegration();
    try {
      const files = {
        "package.json": JSON.stringify({ scripts: { build: "vite build" } }),
        "index.html": "<h1>as it is</h1>",
      };
      const plain = await client.callTool({ name: "deploy_app", arguments: { name: "as-is-site", files } });
      expect(plain.isError).toBeFalsy();
      expect(parseToolText(plain)["build"]).toBeUndefined();
      // No static builder here (and builds aren't allowed in-process): asking for one is an error, not a silent skip.
      const asked = await client.callTool({ name: "deploy_app", arguments: { name: "as-is-site", files, build: true } });
      expect(asked.isError).toBe(true);
      expect(parseToolText(asked)["error"]).toBe("build_unavailable");
      // `build = true` in easier.toml and no `build` param asks for a build too (the server reads the manifest: the
      // tool must not post to /deploy-static, which never builds), `build = false` doesn't.
      const manifestFiles = { ...files, "easier.toml": 'build = true\n' };
      const fromManifest = await client.callTool({ name: "deploy_app", arguments: { name: "manifest-site", files: manifestFiles } });
      expect(fromManifest.isError).toBe(true);
      expect(parseToolText(fromManifest)["error"]).toBe("build_unavailable");
      const optedOut = await client.callTool({
        name: "deploy_app",
        arguments: { name: "manifest-site", files: { ...files, "easier.toml": "build = false\n" } },
      });
      expect(optedOut.isError).toBeFalsy();
      expect(parseToolText(optedOut)["build"]).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  test("reports the package.json version to the agent", async () => {
    const { client, cleanup } = await setupMcpIntegration();
    try {
      expect(client.getServerVersion()).toMatchObject({ name: "easier-mcp", title: "Easier", version: pkg.version });
    } finally {
      await cleanup();
    }
  });

  // Issue #34: an agent asked to "put this online and share it with a colleague" should pick Easier's tools without
  // being told. Agents choose from the server instructions and the tool descriptions, so both name those intents.
  test("instructions and descriptions name the deploy and share intents users say", async () => {
    const { client, cleanup } = await setupMcpIntegration();
    try {
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toBe(EASIER_MCP_INSTRUCTIONS);
      for (const word of ["deploy", "host", "publish", "put online", "share it with", "send a link", "approval_url"]) {
        expect(instructions).toContain(word);
      }

      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      const deploy = byName.get("deploy_app")!;
      for (const word of ["Deploy, host or publish", "put online", "go live", "get a link", "share_app"]) {
        expect(deploy.description).toContain(word);
      }
      const share = byName.get("share_app")!;
      for (const word of ["Share an app", "send someone a link", "make it public", "approval_required", "revoke"]) {
        expect(share.description).toContain(word);
      }
      // What the backend does (routes/sharing.ts): a remove_email in a call that needs approval is dropped, and
      // 'restricted' keeps individual grants. Redeploying keeps an existing app's sharing.
      expect(share.description).toContain("Revoke in a call of its own");
      expect(share.description).toContain("keeps the people it's shared with");
      expect(deploy.description).toContain("keeps its sharing");
      expect(instructions).toContain("deploying to an existing app keeps its sharing");
      expect(byName.get("get_app_status")!.description).toStartWith("Return the app's URL");

      // Titles and read-only hints, from the specs.
      for (const spec of EASIER_MCP_TOOLS) {
        const tool = byName.get(spec.name)!;
        expect(tool.title).toBe(spec.title);
        expect(tool.annotations?.readOnlyHint).toBe(spec.readOnly ?? false);
      }
      expect(byName.get("get_app_status")!.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("deploy_app")!.annotations?.readOnlyHint).toBe(false);
      expect(byName.get("share_app")!.annotations?.readOnlyHint).toBe(false);
      // A deploy adds a release that rollback_app can undo; the others keep the MCP default.
      expect(byName.get("deploy_app")!.annotations?.destructiveHint).toBe(false);
      expect(byName.get("share_app")!.annotations?.destructiveHint).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  test("full agent loop: Varlock scan -> deploy -> env-schema -> config guard -> share approval -> human approve -> rollback", async () => {
    const { store, handle, client, cleanup } = await setupMcpIntegration();
    try {
      // 1. Hardcoded secret blocked BEFORE upload by Varlock scan
      const leaked = await client.callTool({
        name: "deploy_app",
        arguments: {
          name: "leaky-tool",
          files: { "index.html": "<script>const k='AKIAIOSFODNN7EXAMPLE'</script>" },
        },
      });
      expect(leaked.isError).toBe(true);
      expect(parseToolText(leaked)["error"]).toBe("secret_leak_detected");

      // 2. Clean deploy with .env.schema succeeds as Private (restricted)
      const dep1 = await client.callTool({
        name: "deploy_app",
        arguments: {
          name: "sprint-kpi",
          files: {
            "index.html": "<h1>Sprint KPI v1</h1>",
            ".env.schema": [
              "# @defaultSensitive=true",
              "# @defaultRequired=true",
              "# ---",
              "# @type=string @sensitive=false",
              "APP_TITLE=\"Sprint KPI\"",
              "# @type=string @sensitive=true",
              "GITHUB_WEBHOOK_SECRET=",
            ].join("\n"),
          },
        },
      });
      expect(dep1.isError).toBe(false);
      const dep1Data = parseToolText(dep1) as {
        app: { id: string; slug: string; visibility: string; url: string };
        release: { id: string; seq_num: number };
        missing_required_env: string[];
      };
      expect(dep1Data.app.visibility).toBe("restricted");
      expect(dep1Data.release.seq_num).toBe(1);
      expect(dep1Data.missing_required_env).toEqual(["GITHUB_WEBHOOK_SECRET"]);

      // 3. read_env_schema shows schema metadata without secret values
      const schemaRes = await client.callTool({
        name: "read_env_schema",
        arguments: { app: "sprint-kpi" },
      });
      const schemaData = parseToolText(schemaRes) as {
        has_schema: boolean;
        entries: Array<{ key: string; sensitive: boolean; is_set: boolean }>;
      };
      expect(schemaData.has_schema).toBe(true);
      expect(schemaData.entries.find((e) => e.key === "GITHUB_WEBHOOK_SECRET")?.sensitive).toBe(true);

      // 4. set_app_config allows @sensitive=false and refuses @sensitive=true
      const okCfg = await client.callTool({
        name: "set_app_config",
        arguments: { app: "sprint-kpi", vars: { APP_TITLE: "Q4 Sprint KPI" } },
      });
      expect(okCfg.isError).toBe(false);

      const blockedSecret = await client.callTool({
        name: "set_app_config",
        arguments: { app: "sprint-kpi", vars: { GITHUB_WEBHOOK_SECRET: "whsec_nope" } },
      });
      expect(blockedSecret.isError).toBe(true);
      expect(parseToolText(blockedSecret)["error"]).toBe("sensitive_keys_require_human_channel");

      // 5. Agent tries to widen visibility to 'org' -> returns approval_required (202), NOT widened yet!
      const widenRes = await client.callTool({
        name: "share_app",
        arguments: { app: "sprint-kpi", visibility: "org" },
      });
      expect(widenRes.isError).toBe(false);
      const widenData = parseToolText(widenRes) as {
        status: string;
        approval_id: string;
        approval_url: string;
      };
      expect(widenData.status).toBe("approval_required");
      expect(widenData.approval_url).toContain(`approve=${widenData.approval_id}`);
      expect((await store.apps.getBySlug("sprint-kpi"))?.visibility).toBe("restricted");

      // 6. Human logs in and approves the escalation -> app immediately widens to 'org'!
      const alice = await store.users.upsert("alice@acme.com");
      const humanToken = (await store.sessions.createToken(alice.id, "cli")).token;
      const approveRes = await handle(
        new Request(`http://localhost:4000/v1/approvals/${widenData.approval_id}/decide`, {
          method: "POST",
          headers: { Authorization: `Bearer ${humanToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approved" }),
        }),
      );
      expect(approveRes.status).toBe(200);
      expect((await store.apps.getBySlug("sprint-kpi"))?.visibility).toBe("org");

      // 7. Deploy release #2, then rollback_app reverts to release #1!
      await client.callTool({
        name: "deploy_app",
        arguments: { name: "sprint-kpi", files: { "index.html": "<h1>Sprint KPI v2</h1>" } },
      });
      const rbRes = await client.callTool({
        name: "rollback_app",
        arguments: { app: "sprint-kpi" },
      });
      expect(rbRes.isError).toBe(false);
      const rbData = parseToolText(rbRes) as { release: { id: string; seq_num: number } };
      expect(rbData.release.seq_num).toBe(1);

      // 8. get_app_logs returns structured audit trail
      const logsRes = await client.callTool({
        name: "get_app_logs",
        arguments: { app: "sprint-kpi" },
      });
      expect(logsRes.isError).toBe(false);
      const logsData = parseToolText(logsRes) as { logs: Array<{ event_type: string }> };
      expect(logsData.logs.some((l) => l.event_type === "app.rolled_back")).toBe(true);
    } finally {
      await cleanup();
    }
  });

  test("get_usage reports the plan's limits; a deploy over a limit is a structured quota_exceeded error", async () => {
    const { store, client, cleanup } = await setupMcpIntegration();
    try {
      const first = await client.callTool({ name: "deploy_app", arguments: { name: "quota-one", files: { "index.html": "<h1>1</h1>" } } });
      expect(first.isError).toBe(false);
      const alice = (await store.users.getByEmail("alice@acme.com"))!;
      await store.quotas.setOverrides(alice.id, { active_apps: 1 }, "ops@easier.test", "test");

      const usage = await client.callTool({ name: "get_usage", arguments: {} });
      expect(usage.isError).toBe(false);
      const report = parseToolText(usage) as { plan: { id: string }; limits: Array<{ name: string; used: number; max: number }> };
      expect(report.plan.id).toBe("free");
      expect(report.limits.find((l) => l.name === "active_apps")).toMatchObject({ used: 1, max: 1 });
      expect(report.limits.find((l) => l.name === "deploys_per_day")).toMatchObject({ used: 1, max: 50 });

      const refused = await client.callTool({ name: "deploy_app", arguments: { name: "quota-two", files: { "index.html": "<h1>2</h1>" } } });
      expect(refused.isError).toBe(true);
      expect(parseToolText(refused)).toMatchObject({
        error: "quota_exceeded",
        limit: "active_apps",
        used: 1,
        max: 1,
        plan: "free",
        message: expect.stringContaining("1 of 1 active app"),
      });
    } finally {
      await cleanup();
    }
  });

  test("lists templates and deploys one into a new private app (issue #14)", async () => {
    const { client, cleanup } = await setupMcpIntegration();
    try {
      const listed = parseToolText(await client.callTool({ name: "list_templates", arguments: {} }));
      const templates = listed["templates"] as Array<Record<string, unknown>>;
      expect(templates.map((t) => t["id"])).toContain("prototype");
      expect(templates.every((t) => t["available"] === true)).toBe(true);

      const one = parseToolText(await client.callTool({ name: "list_templates", arguments: { template: "prototype" } }));
      expect(Object.keys((one["template"] as { files: object }).files)).toEqual(["index.html"]);

      const deployed = await client.callTool({ name: "deploy_template", arguments: { template: "prototype" } });
      expect(deployed.isError).toBe(false);
      const body = parseToolText(deployed);
      const app = body["app"] as { slug: string; visibility: string; url: string };
      expect(app.slug).toMatch(/^prototype-[0-9a-f]{4}$/);
      expect(app.visibility).toBe("restricted");
      expect((body["next_steps"] as string[]).length).toBeGreaterThan(0);

      const unknown = await client.callTool({ name: "deploy_template", arguments: { template: "nope" } });
      expect(unknown.isError).toBe(true);
      expect(parseToolText(unknown)["error"]).toBe("template_not_found");
    } finally {
      await cleanup();
    }
  });
});

// Issue #75: an agent asked for a daily job had nothing to read the [[crons]] format from, and guessed.
describe("easier.toml reference", () => {
  test("get_manifest_reference returns docs/manifest.md's reference, which documents [[crons]]", async () => {
    const doc = readFileSync(join(import.meta.dir, "../../../docs/manifest.md"), "utf8");
    const section = doc.split("<!-- reference:start -->\n")[1]!.split("<!-- reference:end -->")[0]!.trimEnd();
    const { client, cleanup } = await setupMcpIntegration();
    try {
      const result = await client.callTool({ name: "get_manifest_reference", arguments: {} });
      expect(result.isError).toBeFalsy();
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toBe(section);
      for (const field of ["[[crons]]", "name =", "schedule =", "timezone =", "path =", "[[webhooks]]", "[static]", "[resources]"]) {
        expect(text).toContain(field);
      }
      const { tools } = await client.listTools();
      const deploy = tools.find((t) => t.name === "deploy_app")!;
      expect(deploy.description).toContain("get_manifest_reference");
      expect(deploy.description).toContain('schedule = "0 7 * * *"');
      expect(client.getInstructions()).toContain("get_manifest_reference");
    } finally {
      await cleanup();
    }
  });

  test("deploy_app names keys Easier ignores, and refuses an invalid easier.toml one plain line per field", async () => {
    const { client, cleanup } = await setupMcpIntegration();
    try {
      const ignored = await client.callTool({
        name: "deploy_app",
        arguments: {
          name: "cron-typo",
          files: { "index.html": "<h1>hi</h1>", "easier.toml": '[[cron]]\nname = "d"\nschedule = "@daily"\npath = "/d"\n' },
        },
      });
      expect(ignored.isError).toBeFalsy();
      expect(parseToolText(ignored)["manifest_warnings"]).toEqual([
        "`cron` isn't an easier.toml key, so it was ignored; did you mean [[crons]]?",
      ]);

      const invalid = await client.callTool({
        name: "deploy_app",
        arguments: {
          name: "cron-missing-path",
          files: { "index.html": "<h1>hi</h1>", "easier.toml": '[[crons]]\nname = "d"\nschedule = "@daily"\n' },
        },
      });
      expect(invalid.isError).toBe(true);
      const refusal = parseToolText(invalid);
      expect(refusal["error"]).toBe("invalid_manifest");
      expect(refusal["problems"]).toEqual([
        'crons[0].path is missing; it takes the path on the app Easier POSTs to when the job runs (e.g. path = "/cron/digest").',
      ]);
    } finally {
      await cleanup();
    }
  });
});
