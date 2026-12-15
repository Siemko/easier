import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MCP_PACKAGE, PLUGIN_MARKETPLACE } from "./mcp-install.ts";

// public/ is served as-is at www.easier.sh: /llms.txt (https://llmstxt.org) and /llms-full.txt tell agents what
// Easier is for and how to connect it (issue #34).
const read = (path: string) => readFileSync(join(import.meta.dir, path), "utf8");
const llms = read("../public/llms.txt");
const llmsFull = read("../public/llms-full.txt");

describe("llms.txt", () => {
  test("follows the llms.txt format: title, summary, then link sections", () => {
    const lines = llms.split("\n");
    expect(lines[0]).toBe("# Easier");
    expect(lines.find((l) => l.trim() !== "" && l !== lines[0])).toStartWith("> ");
    expect(llms).toContain("\n## Docs\n");
    const links = [...llms.matchAll(/^- \[[^\]]+\]\(([^)]+)\)/gm)].map((m) => m[1]!);
    expect(links.length).toBeGreaterThan(3);
    for (const href of links) expect(href).toStartWith("https://");
    expect(links).toContain("https://www.easier.sh/llms-full.txt");
  });

  test("names the intents, the package and the plugin", () => {
    for (const text of [llms, llmsFull]) {
      for (const word of ["deploy", "host", "publish", "put online", "share it with", "send a link"]) {
        expect(text).toContain(word);
      }
      expect(text).toContain(`npx -y ${MCP_PACKAGE}`);
      expect(text).toContain(`/plugin marketplace add ${PLUGIN_MARKETPLACE}`);
      expect(text).toContain("io.github.Siemko/easier");
    }
  });
});

describe("llms-full.txt", () => {
  test("carries the same AGENTS.md / CLAUDE.md snippet as docs/agents.md", () => {
    const doc = read("../../../docs/agents.md");
    const snippet = /## 3\. Tell your agent to use Easier[\s\S]*?```markdown\n([\s\S]*?)```/.exec(doc)?.[1];
    expect(snippet).toBeDefined();
    const indented = snippet!
      .trimEnd()
      .split("\n")
      .map((l) => (l === "" ? "" : `    ${l}`))
      .join("\n");
    expect(llmsFull).toContain(indented);
  });

  test("its JSON setup snippets are valid JSON", () => {
    const blocks = llmsFull.split(/\n\n/).filter((b) => b.startsWith("    {"));
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (const block of blocks) expect(() => JSON.parse(block)).not.toThrow();
  });
});
