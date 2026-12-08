import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./index.ts";

describe("@easier/cli", () => {
  test("prints help output cleanly", async () => {
    const res = await runCli(["--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("easier deploy");
  });

  test("returns exit code 3 when hardcoded secret is scanned", async () => {
    const res = await runCli(["scan-sample", "AWS=AKIAIOSFODNN7EXAMPLE"]);
    expect(res.exitCode).toBe(3);
  });

  test("blocks local deploy via Varlock scan before network call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-test-"));
    const cfgDir = join(dir, "cfg");
    const appDir = join(dir, "my-app");
    try {
      const mockFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/v1/auth/login")) {
          return Response.json({
            token: "eas_test",
            user: { email: "alice@acme.com", display_name: "Alice" },
          });
        }
        throw new Error(`Unexpected network call: ${url}`);
      }) as typeof fetch;

      const login = await runCli(["login", "--email", "alice@acme.com"], {
        apiUrl: "http://localhost:4000",
        configDir: cfgDir,
        fetchImpl: mockFetch,
      });
      expect(login.exitCode).toBe(0);

      writeFileSync(join(dir, "leaked.html"), "<script>const key = 'AKIAIOSFODNN7EXAMPLE';</script>");
      const deploy = await runCli(["deploy", join(dir, "leaked.html"), "--name", "bad-app"], {
        apiUrl: "http://localhost:4000",
        configDir: cfgDir,
        fetchImpl: mockFetch,
      });
      expect(deploy.exitCode).toBe(3);
      expect(deploy.output).toContain("Blocked by Varlock scan");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      void appDir;
    }
  });
});
