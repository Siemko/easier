import { describe, expect, test } from "bun:test";
import { buildHarnesses, isHarnessId, MCP_PACKAGE, TOKEN_PLACEHOLDER } from "./mcp-install.ts";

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

  test("harness ids are unique and recognised", () => {
    const ids = harnesses.map((h) => h.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(isHarnessId("claude-code")).toBe(true);
    expect(isHarnessId("nope")).toBe(false);
    expect(isHarnessId(null)).toBe(false);
  });
});
