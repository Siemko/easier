import { describe, expect, test } from "bun:test";
import { buildHarnesses, isHarnessId, MCP_PACKAGE, PLUGIN_MARKETPLACE, TOKEN_PLACEHOLDER } from "./mcp-install.ts";

describe("MCP install instructions", () => {
  const harnesses = buildHarnesses();

  test("every harness installs the published package with the agent token", () => {
    for (const h of harnesses) {
      const all = h.steps.map((s) => s.code).join("\n");
      expect(all).toContain(MCP_PACKAGE);
      expect(all).toContain("EASIER_AGENT_TOKEN");
      expect(all).toContain(TOKEN_PLACEHOLDER);
    }
  });

  test("JSON snippets are valid JSON", () => {
    for (const h of harnesses) {
      for (const step of h.steps) {
        if (step.file?.endsWith(".json")) expect(() => JSON.parse(step.code)).not.toThrow();
      }
    }
  });

  test("deep links carry the stdio config", () => {
    const cursor = harnesses.find((h) => h.id === "cursor")!.deepLink!.href;
    const config = new URL(cursor).searchParams.get("config")!;
    expect(JSON.parse(atob(config))).toEqual({
      command: "npx",
      args: ["-y", MCP_PACKAGE],
      env: { EASIER_AGENT_TOKEN: TOKEN_PLACEHOLDER },
    });

    const vscode = harnesses.find((h) => h.id === "vscode")!.deepLink!.href;
    expect(vscode.startsWith("vscode:mcp/install?")).toBe(true);
    expect(JSON.parse(decodeURIComponent(vscode.slice("vscode:mcp/install?".length)))).toMatchObject({
      name: "easier",
      command: "npx",
    });
  });

  test("a real token replaces the placeholder", () => {
    const code = buildHarnesses("eas_abc")[0]!.steps[0]!.code;
    expect(code).toContain("EASIER_AGENT_TOKEN=eas_abc");
    expect(code).not.toContain(TOKEN_PLACEHOLDER);
  });

  test("a committed VS Code workspace file prompts for the token instead of holding it", () => {
    const step = buildHarnesses("eas_secret").find((h) => h.id === "vscode")!.steps.find((s) => s.file === ".vscode/mcp.json")!;
    expect(step.code).not.toContain("eas_secret");
    const config = JSON.parse(step.code) as {
      inputs: Array<{ id: string; password: boolean }>;
      servers: { easier: { env: Record<string, string> } };
    };
    expect(config.inputs[0]).toMatchObject({ id: "easier_agent_token", password: true });
    expect(config.servers.easier.env["EASIER_AGENT_TOKEN"]).toBe("${input:easier_agent_token}");
  });

  test("Claude Code offers the plugin from this repository's marketplace", () => {
    const claude = harnesses.find((h) => h.id === "claude-code")!;
    const plugin = claude.steps.find((s) => s.code.includes("/plugin"))!;
    expect(plugin.code).toBe(`/plugin marketplace add ${PLUGIN_MARKETPLACE}\n/plugin install easier@easier`);
  });

  test("harness ids are unique and recognised", () => {
    const ids = harnesses.map((h) => h.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(isHarnessId("claude-code")).toBe(true);
    expect(isHarnessId("nope")).toBe(false);
    expect(isHarnessId(null)).toBe(false);
  });
});
