import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { CLI_VERSION, DEFAULT_API_URL, collectStaticFiles, encodeFileContent, failureDetail, runCli, toPlainText } from "./index.ts";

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

  test("collects text files as strings and binary files as base64", () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-files-"));
    try {
      const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
      writeFileSync(join(dir, "index.html"), "<h1>Zażółć 🚀</h1>");
      writeFileSync(join(dir, "logo.png"), png);

      const files = collectStaticFiles(dir);
      expect(files["index.html"]).toBe("<h1>Zażółć 🚀</h1>");
      const encoded = files["logo.png"];
      expect(encoded).toEqual({ encoding: "base64", content: Buffer.from(png).toString("base64") });
      if (typeof encoded === "string" || !encoded) throw new Error("expected base64 payload");
      expect(new Uint8Array(Buffer.from(encoded.content, "base64"))).toEqual(png);

      expect(encodeFileContent(Uint8Array.from([0xc3, 0x28]))).toEqual({ encoding: "base64", content: "wyg=" });
      expect(encodeFileContent(Uint8Array.from([0x61, 0x00, 0x62]))).toEqual({ encoding: "base64", content: "YQBi" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("login --token validates via /v1/me and later commands use the saved API URL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-token-"));
    const calls: string[] = [];
    try {
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push(url);
        const auth = new Headers(init?.headers).get("authorization");
        if (auth !== "Bearer eas_agent") return Response.json({ error: "unauthorized" }, { status: 401 });
        if (url === "https://cp.example.test/v1/me") {
          return Response.json({ user: { email: "alice@acme.com" }, actor_type: "agent" });
        }
        if (url === "https://cp.example.test/v1/apps") return Response.json({ apps: [] });
        throw new Error(`Unexpected network call: ${url}`);
      }) as typeof fetch;

      const login = await runCli(["login", "--token", "eas_agent"], {
        apiUrl: "https://cp.example.test",
        configDir: dir,
        fetchImpl: mockFetch,
      });
      expect(login.exitCode).toBe(0);
      expect(login.output).toContain("alice@acme.com");

      const apps = await runCli(["apps"], { apiUrl: DEFAULT_API_URL, configDir: dir, fetchImpl: mockFetch });
      expect(apps.exitCode).toBe(0);
      expect(calls).toEqual(["https://cp.example.test/v1/me", "https://cp.example.test/v1/apps"]);

      const bad = await runCli(["login", "--token", "nope"], {
        apiUrl: "https://cp.example.test",
        configDir: join(dir, "other"),
        fetchImpl: mockFetch,
      });
      expect(bad.exitCode).toBe(1);
      expect(bad.output).toContain("401");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("email login against production explains the token flow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-prod-"));
    try {
      const mockFetch = (async () =>
        Response.json(
          { error: "dev_auth_disabled", message: "Use /v1/auth/magic-link/request in production." },
          { status: 403 },
        )) as unknown as typeof fetch;
      const res = await runCli(["login", "--email", "alice@acme.com"], {
        apiUrl: DEFAULT_API_URL,
        configDir: dir,
        fetchImpl: mockFetch,
      });
      expect(res.exitCode).toBe(1);
      expect(res.output).toContain("https://www.easier.sh");
      expect(res.output).toContain("easier login --token <token>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a deploy's warning (a release published as static files that looks like a server app) is printed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-warning-"));
    try {
      writeFileSync(join(dir, "index.html"), "<p>hi</p>\n");
      const mockFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/v1/auth/login")) return Response.json({ token: "t", user: { email: "alice@acme.com", display_name: "Alice" } });
        if (url.endsWith("/v1/apps")) return Response.json({ app: { id: "app_1", slug: "srv" } }, { status: 201 });
        if (url.endsWith("/deploy")) {
          return Response.json({
            app: { slug: "srv", url: "https://srv.example.test", visibility: "restricted" },
            release: { id: "rel_1", seq_num: 1, file_count: 1, runtime_tier: "static" },
            warning: "Published as static files because it has top-level Python files.",
            manifest_warnings: ["`cron` isn't an easier.toml key, so it was ignored; did you mean [[crons]]?"],
          });
        }
        throw new Error(`Unexpected network call: ${url}`);
      }) as typeof fetch;
      const cfg = { apiUrl: "https://cp.example.test", configDir: dir, fetchImpl: mockFetch };
      await runCli(["login", "--email", "alice@acme.com"], cfg);
      const res = await runCli(["deploy", dir, "--name", "srv"], cfg);
      expect(res.exitCode).toBe(0);
      expect(res.output).toContain("Warning: Published as static files because it has top-level Python files.");
      expect(res.output).toContain("Warning: `cron` isn't an easier.toml key, so it was ignored; did you mean [[crons]]?");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deploying a server app waits for its build and reports failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-build-"));
    try {
      writeFileSync(join(dir, "server.ts"), "Bun.serve({ fetch: () => new Response('hi') });\n");
      const run = async (builds: ReadonlyArray<Record<string, unknown>>) => {
        const states = [...builds];
        const progress: string[] = [];
        const mockFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.endsWith("/v1/auth/login")) {
            return Response.json({ token: "t", user: { email: "alice@acme.com", display_name: "Alice" } });
          }
          if (url.endsWith("/v1/apps")) return Response.json({ app: { id: "app_1", slug: "srv" } }, { status: 201 });
          if (url.endsWith("/deploy")) {
            return Response.json(
              {
                app: { slug: "srv", url: "https://srv.example.test", visibility: "restricted" },
                release: { id: "rel_1", seq_num: 2, file_count: 1 },
                build: { release_id: "rel_1", status: "building" },
              },
              { status: 202 },
            );
          }
          if (url.endsWith("/v1/apps/app_1/status")) return Response.json({ build: states.shift() });
          throw new Error(`Unexpected network call: ${url}`);
        }) as typeof fetch;
        const cfg = {
          apiUrl: "https://cp.example.test",
          configDir: dir,
          fetchImpl: mockFetch,
          buildPollIntervalMs: 1,
          onProgress: (line: string) => progress.push(line),
        };
        await runCli(["login", "--email", "alice@acme.com"], cfg);
        return { ...(await runCli(["deploy", dir, "--name", "srv"], cfg)), progress };
      };

      const ok = await run([
        { release_id: "rel_1", status: "building" },
        { release_id: "rel_1", status: "deploying" },
        { release_id: "rel_1", status: "succeeded" },
      ]);
      expect(ok.exitCode).toBe(0);
      expect(ok.output).toContain("Live (restricted): https://srv.example.test");
      expect(ok.progress).toEqual(["Deploying to srv, named by --name…", "Building release #2 for AWS Lambda…", "Building…", "Deploying to AWS Lambda…"]);

      const failed = await run([{ release_id: "rel_1", status: "failed", error: "BUILD phase failed" }]);
      expect(failed.exitCode).toBe(1);
      expect(failed.output).toBe("Release #2 is not live. Build failed: BUILD phase failed");

      const withLog = await run([
        { release_id: "rel_1", status: "failed", error: "BUILD phase failed", log_tail: "npm ERR! missing script" },
      ]);
      expect(withLog.output).toBe(
        "Release #2 is not live. Build failed: BUILD phase failed\n\nLast lines of the build log:\nnpm ERR! missing script",
      );

      const hostile = await run([
        {
          release_id: "rel_1",
          status: "failed",
          error: "BUILD phase failed",
          log_tail: "\x1b[31mred\x1b[0m\tok\n\x1b]0;pwned title\x07line\x1b[2J\r\x07\x00end",
        },
      ]);
      expect(hostile.output.endsWith("Last lines of the build log:\nred\tok\nlineend")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deploy always posts to /deploy: --build asks for the build script, easier.toml `build = true` is read by the server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-build-flag-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "vite build" } }));
      writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
      const run = async (args: string[]) => {
        const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith("/v1/auth/login")) {
            return Response.json({ token: "t", user: { email: "alice@acme.com", display_name: "Alice" } });
          }
          if (url.endsWith("/v1/apps")) return Response.json({ app: { id: "app_1", slug: "site" } }, { status: 201 });
          if (url.includes("/deploy")) {
            posts.push({ url, body: JSON.parse(String(init?.body)) });
            return Response.json({
              app: { slug: "site", url: "https://site.example.test", visibility: "restricted" },
              release: { id: "rel_1", seq_num: 1, file_count: 2 },
            });
          }
          throw new Error(`Unexpected network call: ${url}`);
        }) as typeof fetch;
        const cfg = { apiUrl: "https://cp.example.test", configDir: dir, fetchImpl: mockFetch };
        await runCli(["login", "--email", "alice@acme.com"], cfg);
        const res = await runCli(["deploy", dir, "--name", "site", ...args], cfg);
        return { res, posts };
      };
      const deployUrl = ["https://cp.example.test/v1/apps/app_1/deploy"];
      // No manifest, no flag: as it is (the request asks for nothing, so the server publishes the files unbuilt).
      const plain = await run([]);
      expect(plain.res.exitCode).toBe(0);
      expect(plain.posts.map((p) => p.url)).toEqual(deployUrl);
      expect(plain.posts[0]!.body["build"]).toBeUndefined();
      expect(Object.keys(plain.posts[0]!.body["files"] as object)).not.toContain("easier.toml");
      const asked = await run(["--build"]);
      expect(asked.res.exitCode).toBe(0);
      expect(asked.posts.map((p) => p.url)).toEqual(deployUrl);
      expect(asked.posts[0]!.body["build"]).toBe(true);
      // `build = true` in easier.toml and no flag: the files (manifest included) go to /deploy, which reads it and
      // builds (the old /deploy-static never does), so the CLI must not use that.
      writeFileSync(join(dir, "easier.toml"), 'name = "site"\nbuild = true\n');
      const fromManifest = await run([]);
      expect(fromManifest.res.exitCode).toBe(0);
      expect(fromManifest.posts.map((p) => p.url)).toEqual(deployUrl);
      expect(fromManifest.posts[0]!.body["build"]).toBeUndefined();
      expect((fromManifest.posts[0]!.body["files"] as Record<string, string>)["easier.toml"]).toContain("build = true");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deploying an app with persistent storage reports the ECS rollout and what happened to the app", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-ecs-"));
    try {
      writeFileSync(join(dir, "server.ts"), "import { Database } from 'bun:sqlite';\n");
      const run = async (statuses: ReadonlyArray<Record<string, unknown>>) => {
        const states = [...statuses];
        const progress: string[] = [];
        const mockFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.endsWith("/v1/auth/login")) {
            return Response.json({ token: "t", user: { email: "alice@acme.com", display_name: "Alice" } });
          }
          if (url.endsWith("/v1/apps")) return Response.json({ app: { id: "app_1", slug: "db" } }, { status: 201 });
          if (url.endsWith("/deploy")) {
            return Response.json(
              {
                app: { slug: "db", url: "https://db.example.test", visibility: "restricted" },
                release: { id: "rel_2", seq_num: 2, file_count: 1, runtime_tier: "container" },
                build: { release_id: "rel_2", status: "building" },
              },
              { status: 202 },
            );
          }
          if (url.endsWith("/v1/apps/app_1/status")) return Response.json(states.shift());
          throw new Error(`Unexpected network call: ${url}`);
        }) as typeof fetch;
        const cfg = {
          apiUrl: "https://cp.example.test",
          configDir: dir,
          fetchImpl: mockFetch,
          buildPollIntervalMs: 1,
          onProgress: (line: string) => progress.push(line),
        };
        await runCli(["login", "--email", "alice@acme.com"], cfg);
        return { ...(await runCli(["deploy", dir, "--name", "db"], cfg)), progress };
      };

      const ok = await run([
        { build: { release_id: "rel_2", status: "deploying" } },
        { build: { release_id: "rel_2", status: "succeeded" } },
      ]);
      expect(ok.exitCode).toBe(0);
      expect(ok.progress).toEqual(["Deploying to db, named by --name…", "Building release #2 for Amazon ECS…", "Deploying to Amazon ECS…"]);

      const failed = await run([
        {
          build: {
            release_id: "rel_2",
            status: "failed",
            error: "The release failed to start: exited twice",
            log_tail: "boom",
          },
          runtime: { kind: "container", state: "updating", last_error: "Deploy of release #2 failed: exited twice" },
        },
      ]);
      expect(failed.exitCode).toBe(1);
      expect(failed.output).toBe(
        "Release #2 is not live. Build failed: The release failed to start: exited twice\n" +
          "Your app must listen on $PORT (8080) and keep running.\n" +
          "Deploy of release #2 failed: exited twice\n\nLast lines of the log:\nboom",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a rollback of an app with persistent storage waits until the release is live, or reports the restore", async () => {
    const run = async (statuses: ReadonlyArray<Record<string, unknown>>) => {
      const states = [...statuses];
      const progress: string[] = [];
      const mockFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/v1/apps/db/rollback")) {
          return Response.json(
            {
              app: { id: "app_1", slug: "db", url: "https://db.example.test", active_release_id: "rel_2" },
              release: { id: "rel_1", seq_num: 1 },
              rollback: { status: "pending" },
            },
            { status: 202 },
          );
        }
        if (url.endsWith("/v1/apps/app_1/status")) return Response.json(states.shift());
        throw new Error(`Unexpected network call: ${url}`);
      }) as typeof fetch;
      const configDir = mkdtempSync(join(tmpdir(), "easier-cli-rb-"));
      const creds = { apiUrl: "https://cp.example.test", token: "t", email: "alice@acme.com" };
      writeFileSync(join(configDir, "credentials.json"), JSON.stringify(creds));
      try {
        const res = await runCli(["rollback", "db"], {
          apiUrl: "https://cp.example.test",
          configDir,
          fetchImpl: mockFetch,
          buildPollIntervalMs: 1,
          onProgress: (line: string) => progress.push(line),
        });
        return { ...res, progress };
      } finally {
        rmSync(configDir, { recursive: true, force: true });
      }
    };
    const pending = {
      app: { active_release_id: "rel_2" },
      runtime: { kind: "container", state: "updating", pending_op: "rollback" },
    };

    const ok = await run([
      pending,
      { app: { active_release_id: "rel_1" }, runtime: { kind: "container", state: "running" } },
    ]);
    expect(ok.exitCode).toBe(0);
    expect(ok.progress).toEqual(["Rolling back db to release #1; starting it…"]);
    expect(ok.output).toBe("Rolled back db to release #1: https://db.example.test");

    const failed = await run([
      pending,
      {
        app: { active_release_id: "rel_2" },
        runtime: {
          kind: "container",
          state: "running",
          last_error: "Rollback to release #1 failed. Restored release #2; the app was unavailable from a to b",
        },
      },
    ]);
    expect(failed.exitCode).toBe(1);
    expect(failed.output).toBe(
      "Release #1 is not live. Rollback to release #1 failed. Restored release #2; the app was unavailable from a to b",
    );
  });

  test("version comes from package.json", async () => {
    const res = await runCli(["version"]);
    expect(res.output).toBe(`easier v${pkg.version}`);
    expect(CLI_VERSION).toBe(pkg.version);
  });

  test("toPlainText keeps newlines and tabs but drops escape sequences and control characters", () => {
    expect(toPlainText("a\x1b[1;32mb\x1b[0m\tc\nd\x1bPe\x9bf\x1b]8;;http://x\x1b\\g")).toBe("ab\tc\ndefg");
  });

  test("logout revokes the token, logout --all signs out everywhere, and a 401 says why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-logout-"));
    const calls: Array<{ url: string; body?: string }> = [];
    const cfg = (fetchImpl: typeof fetch) => ({ apiUrl: "https://cp.example.test", configDir: dir, fetchImpl });
    try {
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
        if (url.endsWith("/v1/me")) return Response.json({ user: { email: "alice@acme.com" }, actor_type: "human" });
        if (url.endsWith("/v1/apps")) {
          return Response.json(
            {
              error: "token_expired",
              message: "This CLI token expired. Create a new one in the dashboard and run `easier login --token <token>`.",
            },
            { status: 401 },
          );
        }
        if (url.endsWith("/v1/auth/logout-all")) return Response.json({ ok: true, revoked: 3, session_ver: 2 });
        if (url.endsWith("/v1/auth/tokens")) {
          return Response.json({
            tokens: [
              { prefix: "eas_1a2b3c4d", kind: "cli", expires_at: "2027-03-01T00:00:00.000Z", last_used_at: null },
              { prefix: "eas_99aa88bb", kind: "agent", expires_at: "2027-12-01T00:00:00.000Z", last_used_at: "2026-12-10T08:00:00.000Z" },
            ],
          });
        }
        if (url.endsWith("/v1/auth/logout")) return Response.json({ ok: true });
        throw new Error(`Unexpected network call: ${url}`);
      }) as typeof fetch;
      const creds = join(dir, "credentials.json");

      expect((await runCli(["login", "--token", "eas_cli"], cfg(mockFetch))).exitCode).toBe(0);
      const expired = await runCli(["apps"], cfg(mockFetch));
      expect(expired.exitCode).toBe(1);
      expect(expired.output).toContain("This CLI token expired");
      expect(expired.output.match(/easier login/g)).toHaveLength(1);

      const listed = await runCli(["tokens", "list"], cfg(mockFetch));
      expect(listed.exitCode).toBe(0);
      expect(listed.output.split("\n")).toEqual([
        "PREFIX         KIND     EXPIRES    LAST USED",
        "eas_1a2b3c4d…  cli      2027-03-01 -",
        "eas_99aa88bb…  agent    2027-12-01 2026-12-10",
      ]);

      const all = await runCli(["logout", "--all"], cfg(mockFetch));
      expect(all.exitCode).toBe(0);
      expect(all.output).toContain("Signed out everywhere");
      expect(calls.at(-1)).toEqual({
        url: "https://cp.example.test/v1/auth/logout-all",
        body: JSON.stringify({ agent_tokens: false }),
      });
      expect(existsSync(creds)).toBe(false);

      expect((await runCli(["login", "--token", "eas_cli"], cfg(mockFetch))).exitCode).toBe(0);
      const out = await runCli(["logout"], cfg(mockFetch));
      expect(out).toEqual({ exitCode: 0, output: "Signed out alice@acme.com (token revoked)" });
      expect(calls.at(-1)?.url).toBe("https://cp.example.test/v1/auth/logout");
      expect(existsSync(creds)).toBe(false);
      expect(await runCli(["logout"], cfg(mockFetch))).toEqual({ exitCode: 0, output: "Not signed in." });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("whoami and usage print the plan's limits; a quota refusal prints the server's explanation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-usage-"));
    const at = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
    const usage = {
      plan: { id: "free", name: "Free" },
      limits: [
        { name: "active_apps", label: "Active apps", unit: "count", used: 10, max: 10, window: null, resets_at: null },
        { name: "deploys_per_day", label: "Deploys in the last 24 hours", unit: "count", used: 50, max: 50, window: "rolling_24h", resets_at: at(40 * 60_000 - 1_000) },
        { name: "build_minutes_per_month", label: "Build minutes this month", unit: "minutes", used: 7, max: 300, window: "calendar_month", resets_at: at(19 * 24 * 3600_000 + 60_000) },
        { name: "storage_bytes", label: "Storage", unit: "bytes", used: 3 * 1024 * 1024, max: 1024 ** 3, window: null, resets_at: null },
      ],
      upgrade_url: "https://www.easier.sh/billing",
    };
    const refusal = {
      error: "quota_exceeded",
      limit: "active_apps",
      used: 10,
      max: 10,
      plan: "free",
      message: "You have 10 of 10 active apps on the Free plan. Delete an app you no longer need first.",
    };
    const cfg = {
      apiUrl: "https://cp.example.test",
      configDir: join(dir, "cfg"),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/v1/me")) return Response.json({ user: { email: "alice@acme.com" }, actor_type: "human" });
        if (url.endsWith("/v1/me/usage")) return Response.json(usage);
        if (url.endsWith("/v1/apps")) return Response.json(refusal, { status: 402 });
        throw new Error(`Unexpected network call: ${url}`);
      }) as typeof fetch,
    };
    try {
      expect((await runCli(["login", "--token", "eas_cli"], cfg)).exitCode).toBe(0);
      const printed = await runCli(["usage"], cfg);
      expect(printed.exitCode).toBe(0);
      expect(printed.output.split("\n")).toEqual([
        "Plan: Free",
        "  Active apps                   10 of 10  (limit reached)",
        "  Deploys in the last 24 hours  50 of 50  (limit reached)  you can deploy again in about 40 minutes",
        "  Build minutes this month      7 min of 300 min  resets in 19 days",
        "  Storage                       3 MB of 1 GB",
        "Need more? https://www.easier.sh/billing",
      ]);
      // On Pro, with billing: the subscription's status on the plan line.
      Object.assign(usage, {
        plan: { id: "pro", name: "Pro" },
        billing: { enabled: true, status: "active", period_end: "2027-01-14T12:00:00.000Z", cancel_at_period_end: false, grace_until: null, interval: "month" },
      });
      expect((await runCli(["usage"], cfg)).output.split("\n")[0]).toBe("Plan: Pro (monthly, renews 2027-01-14)");
      Object.assign(usage, {
        billing: { enabled: true, status: "past_due", period_end: "2027-01-14T12:00:00.000Z", cancel_at_period_end: false, grace_until: "2027-01-21T12:00:00.000Z", interval: "month" },
      });
      expect((await runCli(["usage"], cfg)).output.split("\n")[0]).toBe(
        "Plan: Pro (payment failed: update your payment method in the dashboard; Pro limits until 2027-01-21, then Free)",
      );
      Object.assign(usage, {
        plan: { id: "free", name: "Free" },
        billing: { enabled: true, status: "", period_end: null, cancel_at_period_end: false, grace_until: null, interval: "" },
        upgrade_url: "https://easier.sh/settings#plan",
        upgrade_plan: "pro",
      });
      const free = (await runCli(["usage"], cfg)).output.split("\n");
      expect([free[0], free.at(-1)]).toEqual(["Plan: Free", "Upgrade to Pro: https://easier.sh/settings#plan"]);
      const who = await runCli(["whoami"], cfg);
      expect(who.output.split("\n").slice(0, 2)).toEqual([
        "Signed in as alice@acme.com (human token) on https://cp.example.test",
        "Plan: Free",
      ]);

      writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
      const deploy = await runCli(["deploy", join(dir, "index.html"), "--name", "site"], cfg);
      expect(deploy).toEqual({ exitCode: 1, output: `Failed to register app (402): ${refusal.message}` });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a deploy whose upload timed out prints the server's explanation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-upload-"));
    writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
    const message =
      "Uploading the release's files took too long, so nothing was published. Large folders or a slow connection can " +
      "cause this: try again, or deploy fewer or smaller files.";
    const cfg = {
      apiUrl: "https://cp.example.test",
      configDir: join(dir, "cfg"),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/v1/me")) return Response.json({ user: { email: "alice@acme.com" }, actor_type: "human" });
        if (url.endsWith("/v1/apps")) return Response.json({ app: { id: "app_1", slug: "site", url: "", visibility: "restricted" } });
        if (url.endsWith("/v1/apps/app_1/deploy")) {
          return Response.json({ error: "upload_timed_out", message }, { status: 504 });
        }
        throw new Error(`Unexpected network call: ${url}`);
      }) as typeof fetch,
    };
    try {
      expect((await runCli(["login", "--token", "eas_cli"], cfg)).exitCode).toBe(0);
      expect(await runCli(["deploy", join(dir, "index.html"), "--name", "site"], cfg)).toEqual({
        exitCode: 1,
        output: `Deploy failed (504): ${message}`,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a name a deleted app still holds prints the server's explanation, not raw JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-held-name-"));
    writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
    const refusals = [
      {
        error: "name_held_by_deleted_app",
        message: "The name pr-3-site belongs to a deleted pull request preview, which comes back if its pull request is reopened. Pick another name.",
      },
      {
        error: "name_held_for_review",
        message: "The name site belongs to an app you deleted that Easier is still reviewing, so it can't be used again until that review is done. Pick another name.",
      },
    ];
    try {
      for (const refusal of refusals) {
        const cfg = {
          apiUrl: "https://cp.example.test",
          configDir: join(dir, "cfg"),
          fetchImpl: (async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith("/v1/me")) return Response.json({ user: { email: "alice@acme.com" }, actor_type: "human" });
            if (url.endsWith("/v1/apps")) return Response.json(refusal, { status: 409 });
            throw new Error(`Unexpected network call: ${url}`);
          }) as typeof fetch,
        };
        expect((await runCli(["login", "--token", "eas_cli"], cfg)).exitCode).toBe(0);
        expect(await runCli(["deploy", join(dir, "index.html"), "--name", "site"], cfg)).toEqual({
          exitCode: 1,
          output: `Failed to register app (409): ${refusal.message}`,
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a reserved name and an invalid easier.toml print the server's words, not raw JSON", () => {
    const reserved = {
      error: "name_reserved",
      message: "The name 'app' is reserved. Pick another name: `easier deploy --name <name>`, `name = \"<name>\"` in easier.toml, or the name field of the request.",
    };
    expect(failureDetail(JSON.stringify(reserved))).toBe(reserved.message);
    const manifest = {
      error: "invalid_manifest",
      message: "easier.toml has a problem:\n- webhooks[0].path must start with /\nSee get_manifest_reference.",
      problems: ["webhooks[0].path must start with /"],
    };
    expect(failureDetail(JSON.stringify(manifest))).toBe(manifest.message);
  });

  test("refusals that explain a container app can't run here print the server's words, not raw JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-container-refusals-"));
    writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
    const refusals = [
      { status: 422, error: "persistent_storage_unavailable", message: "This app uses SQLite, which needs persistent storage." },
      { status: 422, error: "websocket_runtime_unavailable", message: "This app uses Streamlit or Gradio, which need WebSockets." },
      { status: 422, error: "container_runtime_unavailable", message: "This app runs on Amazon ECS and containers aren't available for it right now." },
      {
        status: 403,
        error: "sensitive_keys_require_human_channel",
        message: "Refused to set API_KEY over the config API. A human sets it with `easier env set`.",
      },
      {
        status: 422,
        error: "unsupported_python_dependency",
        message: '[tool.uv.sources] installs "helpers" from a path that isn\'t in the deploy. Include that folder in the deploy.',
      },
    ];
    try {
      for (const { status, ...refusal } of refusals) {
        const cfg = {
          apiUrl: "https://cp.example.test",
          configDir: join(dir, "cfg"),
          fetchImpl: (async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith("/v1/me")) return Response.json({ user: { email: "alice@acme.com" }, actor_type: "human" });
            if (url.endsWith("/v1/apps")) return Response.json(refusal, { status });
            throw new Error(`Unexpected network call: ${url}`);
          }) as typeof fetch,
        };
        expect((await runCli(["login", "--token", "eas_cli"], cfg)).exitCode).toBe(0);
        expect(await runCli(["deploy", join(dir, "index.html"), "--name", "site"], cfg)).toEqual({
          exitCode: 1,
          output: `Failed to register app (${status}): ${refusal.message}`,
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a taken name (the server's bare 403) prints a plain sentence, not raw JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cli-taken-name-"));
    writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
    const cfg = {
      apiUrl: "https://cp.example.test",
      configDir: join(dir, "cfg"),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/v1/me")) return Response.json({ user: { email: "alice@acme.com" }, actor_type: "human" });
        if (url.endsWith("/v1/apps")) return Response.json({ error: "app_slug_taken_or_forbidden" }, { status: 403 });
        throw new Error(`Unexpected network call: ${url}`);
      }) as typeof fetch,
    };
    try {
      expect((await runCli(["login", "--token", "eas_cli"], cfg)).exitCode).toBe(0);
      expect(await runCli(["deploy", join(dir, "index.html"), "--name", "site"], cfg)).toEqual({
        exitCode: 1,
        output: "Failed to register app (403): That name is taken. Pick another with --name.",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("always-on turns an app's sleep off and on, shows it, and explains refusals", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "easier-cli-always-on-"));
    writeFileSync(
      join(configDir, "credentials.json"),
      JSON.stringify({ apiUrl: "https://cp.example.test", token: "t", email: "alice@acme.com" }),
    );
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    let answer: { status: number; body: Record<string, unknown> } = { status: 200, body: {} };
    let alwaysOn = 0;
    const cfg = {
      apiUrl: "https://cp.example.test",
      configDir,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({ method, url, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
        if (url.endsWith("/v1/apps/db/status")) {
          return Response.json({ app: { slug: "db", runtime_tier: "container", always_on: alwaysOn } });
        }
        if (url.endsWith("/v1/apps/site/status")) return Response.json({ app: { slug: "site", runtime_tier: "static", always_on: 0 } });
        if (url.endsWith("/v1/apps/db/always-on") && method === "PUT") {
          if (answer.status !== 200) return Response.json(answer.body, { status: answer.status });
          alwaysOn = JSON.parse(String(init?.body)).always_on ? 1 : 0;
          return Response.json({ app: { slug: "db", runtime_tier: "container", always_on: alwaysOn } });
        }
        // The server clears always on for any app; one that isn't a container never slept anyway.
        if (url.endsWith("/v1/apps/site/always-on") && method === "PUT") {
          return Response.json({ app: { slug: "site", runtime_tier: "static", always_on: 0 } });
        }
        throw new Error(`Unexpected network call: ${method} ${url}`);
      }) as typeof fetch,
    };
    try {
      expect(await runCli(["always-on"], cfg)).toEqual({ exitCode: 1, output: "Usage: easier always-on <app> [on|off]" });
      expect((await runCli(["always-on", "db", "yes"], cfg)).exitCode).toBe(1);
      expect(calls).toEqual([]);

      expect(await runCli(["always-on", "db"], cfg)).toEqual({
        exitCode: 0,
        output: "db sleeps after an hour without requests and wakes on the next one.",
      });
      expect(await runCli(["always-on", "db", "on"], cfg)).toEqual({
        exitCode: 0,
        output: "db is always on: it never sleeps, and counts toward your plan's database apps awake at once.",
      });
      expect(calls.at(-1)).toEqual({
        method: "PUT",
        url: "https://cp.example.test/v1/apps/db/always-on",
        body: JSON.stringify({ always_on: true }),
      });
      expect((await runCli(["always-on", "db"], cfg)).output).toStartWith("db is always on");
      expect((await runCli(["always-on", "db", "off"], cfg)).output).toStartWith("db sleeps after an hour");
      expect(calls.at(-1)?.body).toBe(JSON.stringify({ always_on: false }));
      expect(await runCli(["always-on", "site"], cfg)).toEqual({
        exitCode: 0,
        output: "site never sleeps (only apps with a database do).",
      });
      expect(await runCli(["always-on", "site", "off"], cfg)).toEqual({
        exitCode: 0,
        output: "site never sleeps (only apps with a database do).",
      });

      const quota = "You already have 3 of 3 database apps awake on the Free plan; let one sleep or pause it first.";
      answer = { status: 402, body: { error: "quota_exceeded", limit: "awake_containers", message: quota } };
      expect(await runCli(["always-on", "db", "on"], cfg)).toEqual({ exitCode: 1, output: `Always on failed (402): ${quota}` });
      answer = { status: 403, body: { error: "agents_cannot_set_always_on" } };
      expect(await runCli(["always-on", "db", "on"], cfg)).toEqual({
        exitCode: 1,
        output: "Always on failed (403): Agent tokens can't keep apps awake; sign in with your own CLI token.",
      });
      answer = { status: 403, body: { error: "only_owner_can_set_always_on" } };
      expect((await runCli(["always-on", "db", "off"], cfg)).output).toBe(
        "Always on failed (403): Only the app's owner can keep it awake.",
      );
      expect(alwaysOn).toBe(0);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
