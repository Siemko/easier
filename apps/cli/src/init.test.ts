import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEMPLATE_IDS } from "@easier/templates";
import { formatTemplateList, manifestName, runCli } from "./index.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "easier-cli-init-"));
}

describe("easier init (issue #14)", () => {
  test("without a template it lists them all", async () => {
    const res = await runCli(["init"]);
    expect(res.exitCode).toBe(0);
    for (const id of TEMPLATE_IDS) expect(res.output).toContain(id);
    expect((await runCli(["init", "--list"])).output).toBe(formatTemplateList());
  });

  test("writes the template into a folder with its app's name in easier.toml; works signed out", async () => {
    const dir = tempDir();
    try {
      const target = join(dir, "kpis");
      const res = await runCli(["init", "csv-dashboard", target], { apiUrl: "http://x", configDir: join(dir, "cfg") });
      expect(res.exitCode).toBe(0);
      expect(readdirSync(target).sort()).toEqual(["data.csv", "easier.toml", "index.html"]);
      const name = manifestName(readFileSync(join(target, "easier.toml"), "utf8"));
      expect(name).toMatch(/^csv-dashboard-[0-9a-f]{4}$/);
      expect(res.output).toContain(`It deploys to the app ${name}`);
      expect(res.output).toContain("easier deploy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps a template's own easier.toml under the name, and --name picks the name", async () => {
    const dir = tempDir();
    try {
      const target = join(dir, "hooks");
      expect((await runCli(["init", "webhook-logger", target, "--name", "my-hooks"])).exitCode).toBe(0);
      const toml = readFileSync(join(target, "easier.toml"), "utf8");
      expect(manifestName(toml)).toBe("my-hooks");
      expect(toml).toContain("[[webhooks]]");
      expect(readdirSync(target).sort()).toEqual([".env.schema", "easier.toml", "server.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses a folder that isn't empty, and an unknown template", async () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "keep.txt"), "mine");
      const res = await runCli(["init", "prototype", dir]);
      expect(res.exitCode).toBe(1);
      expect(res.output).toContain("isn't empty");
      expect(readdirSync(dir)).toEqual(["keep.txt"]);
      const unknown = await runCli(["init", "streamlit"]);
      expect(unknown.exitCode).toBe(1);
      expect(unknown.output).toContain('No template named "streamlit"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--deploy deploys the folder to the app named in easier.toml", async () => {
    const dir = tempDir();
    try {
      const calls: Array<{ url: string; body: any }> = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, body });
        if (url.endsWith("/v1/auth/login")) {
          return Response.json({ token: "t", user: { email: "alice@acme.com", display_name: "Alice" } });
        }
        if (url.endsWith("/v1/apps")) return Response.json({ app: { id: "app_1", slug: body.name } }, { status: 201 });
        if (url.endsWith("/deploy-static")) {
          return Response.json({
            app: { slug: "my-proto", url: "https://my-proto.example.test", visibility: "restricted" },
            release: { id: "rel_1", seq_num: 1, file_count: 2 },
          });
        }
        throw new Error(`Unexpected network call: ${url}`);
      }) as typeof fetch;
      const cfg = { apiUrl: "http://localhost:4000", configDir: join(dir, "cfg"), fetchImpl: mockFetch };
      await runCli(["login", "--email", "alice@acme.com"], cfg);
      const res = await runCli(["init", "prototype", join(dir, "proto"), "--name", "my-proto", "--deploy"], cfg);
      expect(res.exitCode).toBe(0);
      expect(res.output).toContain("Live (restricted): https://my-proto.example.test");
      expect(res.output).toContain("Next:");
      expect(calls.find((c) => c.url.endsWith("/v1/apps"))?.body).toEqual({ name: "my-proto" });
      const deployed = calls.find((c) => c.url.endsWith("/deploy-static"))?.body.files;
      expect(Object.keys(deployed).sort()).toEqual(["easier.toml", "index.html"]);
      // --name on deploy still wins over easier.toml.
      await runCli(["deploy", join(dir, "proto"), "--name", "other"], cfg);
      expect(calls.filter((c) => c.url.endsWith("/v1/apps")).at(-1)?.body).toEqual({ name: "other" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("manifestName reads only a top-level name", () => {
    expect(manifestName('name = "pr-tracker"\nruntime = "auto"')).toBe("pr-tracker");
    expect(manifestName('# comment\n  name="x-y"  # the app\n')).toBe("x-y");
    expect(manifestName('runtime = "auto"\n[[crons]]\nname = "digest"')).toBeUndefined();
    expect(manifestName('name = ""')).toBeUndefined();
    expect(manifestName("")).toBeUndefined();
  });
});
