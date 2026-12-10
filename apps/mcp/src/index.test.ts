import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore, IapSseHub, createControlPlaneHandler } from "@easier/control-plane";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { EASIER_MCP_TOOLS, EasierMcpClient, createEasierMcpServer } from "./index.ts";

async function setupMcpIntegration() {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  const dir = mkdtempSync(join(tmpdir(), "easier-mcp-test-"));
  const store = new ControlPlaneStore({
    dbPath: ":memory:",
    storageDir: join(dir, "storage"),
    appDomain: "localhost",
  });
  const sse = new IapSseHub();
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
    agentEmail: "alice@acme.com",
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

describe("@easier/mcp", () => {
  test("lists all 9 RFC-004 tools over live MCP transport", async () => {
    const { client, cleanup } = await setupMcpIntegration();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      for (const spec of EASIER_MCP_TOOLS) {
        expect(names).toContain(spec.name);
      }
      expect(tools).toHaveLength(9);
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
      expect((await store.getAppBySlug("sprint-kpi"))?.visibility).toBe("restricted");

      // 6. Human logs in and approves the escalation -> app immediately widens to 'org'!
      const alice = await store.upsertUser("alice@acme.com");
      const humanToken = await store.createToken(alice.id, "human");
      const approveRes = await handle(
        new Request(`http://localhost:4000/v1/approvals/${widenData.approval_id}/decide`, {
          method: "POST",
          headers: { Authorization: `Bearer ${humanToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approved" }),
        }),
      );
      expect(approveRes.status).toBe(200);
      expect((await store.getAppBySlug("sprint-kpi"))?.visibility).toBe("org");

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
});
