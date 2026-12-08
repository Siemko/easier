import { describe, expect, test } from "bun:test";
import { EASIER_MCP_TOOLS } from "./index.ts";

describe("@easier/mcp", () => {
  test("exposes all RFC-004 agent tools", () => {
    const names = EASIER_MCP_TOOLS.map((t) => t.name);
    expect(names).toContain("deploy_app");
    expect(names).toContain("read_env_schema");
    expect(names).toContain("share_app");
  });
});
