import { describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEMPLATE_IDS } from "@easier/templates";
import {
  appNameProblem,
  type CliConfig,
  collectStaticFiles,
  defaultConfigDir,
  deployedApp,
  deployedAppsPath,
  formatTemplateList,
  manifestName,
  runCli,
} from "./index.ts";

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
      // Only the template's files and easier.toml: nothing about which app it deployed to lives in the folder.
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
      // The CLI remembers the app the folder created, in its own config dir (no token in that record), not the folder.
      expect(deployedApp(cfg, join(dir, "proto"), cfg.apiUrl)).toMatchObject({
        app_id: "app_1",
        slug: "my-proto",
        api_origin: "http://localhost:4000",
        folder: realpathSync(join(dir, "proto")),
      });
      expect(readFileSync(deployedAppsPath(cfg), "utf8")).not.toContain('"t"');
      expect(existsSync(join(dir, "proto", ".easier"))).toBe(false);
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
    // TOML literal strings (single quotes) too.
    expect(manifestName("name = 'my-app'  # literal")).toBe("my-app");
    expect(manifestName("name = 'it\\s'")).toBe("it\\s");
    expect(manifestName("name = 'unclosed")).toBeUndefined();
  });

  test("init --name takes only a name the API keeps as is, and suggests one", async () => {
    expect(appNameProblem("my-form")).toBeNull();
    expect(appNameProblem("My Form!")).toContain("Try --name my-form");
    expect(appNameProblem("-x-")).toContain("Try --name x");
    expect(appNameProblem("!!!")).toContain("lowercase letters");
    expect(appNameProblem("a".repeat(43))).toContain(`Try --name ${"a".repeat(42)}`);
    const dir = tempDir();
    try {
      const res = await runCli(["init", "prototype", join(dir, "p"), "--name", "My Form"]);
      expect(res.exitCode).toBe(1);
      expect(res.output).toContain('Can\'t name the app "My Form"');
      expect(res.output).toContain("--name my-form");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("easier deploy: which app it deploys to", () => {
  /** A control plane where `existing` apps are already there (POST /v1/apps returns them with created: false). */
  async function setup(existing: readonly string[]) {
    const dir = tempDir();
    const apps = new Set(existing);
    const calls: Array<{ url: string; body: any }> = [];
    const progress: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      if (url.endsWith("/v1/auth/login")) {
        return Response.json({ token: "t", user: { email: "alice@acme.com", display_name: "Alice" } });
      }
      if (url.endsWith("/v1/apps")) {
        const created = !apps.has(body.name);
        apps.add(body.name);
        return Response.json({ app: { id: `app_${body.name}`, slug: body.name }, created }, { status: created ? 201 : 200 });
      }
      if (url.endsWith("/deploy-static")) {
        const slug = url.split("/").at(-2)!.replace(/^app_/, "");
        return Response.json({
          app: { slug, url: `https://${slug}.example.test`, visibility: "restricted" },
          release: { id: "rel_1", seq_num: 1, file_count: 2 },
        });
      }
      throw new Error(`Unexpected network call: ${url}`);
    }) as typeof fetch;
    const cfg = {
      apiUrl: "http://localhost:4000",
      configDir: join(dir, "cfg"),
      fetchImpl: mockFetch,
      onProgress: (line: string) => progress.push(line),
    };
    await runCli(["login", "--email", "alice@acme.com"], cfg);
    const folder = (name: string, toml: string) => {
      const path = join(dir, name);
      mkdirSync(path);
      writeFileSync(join(path, "index.html"), "<h1>hi</h1>");
      writeFileSync(join(path, "easier.toml"), toml);
      return path;
    };
    const deploys = () => calls.filter((c) => c.url.endsWith("/deploy-static")).map((c) => c.url);
    return { dir, cfg, calls, folder, deploys, progress, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  test("a copied folder or cloned repo whose easier.toml names an existing app is refused, not deployed over", async () => {
    const t = await setup(["team-dash"]);
    try {
      // A copy of a teammate's folder (or a cloned repo): easier.toml still names their app.
      const copy = t.folder("my-copy", 'name = "team-dash"\n');
      const res = await runCli(["deploy", copy], t.cfg);
      expect(res.exitCode).toBe(1);
      expect(res.output).toContain("easier.toml names an existing app team-dash; deploy with --name team-dash to update it");
      expect(t.deploys()).toEqual([]);
      // A single-quoted name is read (and guarded) the same way.
      const cloned = t.folder("cloned", "name = 'team-dash'\n");
      expect((await runCli(["deploy", cloned], t.cfg)).exitCode).toBe(1);
      expect(t.deploys()).toEqual([]);
      // --yes accepts easier.toml's name.
      const yes = await runCli(["deploy", copy, "--yes"], t.cfg);
      expect(yes.exitCode).toBe(0);
      expect(t.deploys()).toEqual(["http://localhost:4000/v1/apps/app_team-dash/deploy-static"]);
      expect(t.progress.at(-1)).toContain("Deploying to team-dash (an existing app");
    } finally {
      t.cleanup();
    }
  });

  test("an explicit --name deploys over the existing app, saying so first", async () => {
    const t = await setup(["team-dash"]);
    try {
      const copy = t.folder("my-copy", 'name = "something-else"\n');
      const res = await runCli(["deploy", copy, "--name", "team-dash"], t.cfg);
      expect(res.exitCode).toBe(0);
      expect(res.output).toContain("Deployed team-dash");
      expect(t.deploys()).toEqual(["http://localhost:4000/v1/apps/app_team-dash/deploy-static"]);
      expect(t.progress).toContain("Deploying to team-dash (an existing app: this replaces its live release), named by --name…");
    } finally {
      t.cleanup();
    }
  });

  test("a name easier.toml gives for a new app creates it, and says so first; the folder's name works as before", async () => {
    const t = await setup([]);
    try {
      const fresh = t.folder("fresh", 'name = "brand-new"\n');
      const res = await runCli(["deploy", fresh], t.cfg);
      expect(res.exitCode).toBe(0);
      expect(t.deploys()).toEqual(["http://localhost:4000/v1/apps/app_brand-new/deploy-static"]);
      expect(t.progress).toContain("Deploying to brand-new (a new app), named by easier.toml…");
      // Deploying the same folder again updates the app it created (the CLI remembers it).
      const again = await runCli(["deploy", fresh], t.cfg);
      expect(again.exitCode).toBe(0);
      expect(t.progress.at(-1)).toContain("named by easier.toml (this folder deployed it before)");
      // No name in easier.toml: the folder's name, never refused (as before).
      const plain = t.folder("plain-site", 'runtime = "auto"\n');
      expect((await runCli(["deploy", plain], t.cfg)).exitCode).toBe(0);
      expect((await runCli(["deploy", plain], t.cfg)).exitCode).toBe(0);
      expect(t.progress.at(-1)).toContain("Deploying to plain-site (an existing app");
    } finally {
      t.cleanup();
    }
  });
  test("init → deploy → edit → deploy: the folder that created the app updates it without asking", async () => {
    const t = await setup([]);
    try {
      const path = join(t.dir, "proto");
      expect((await runCli(["init", "prototype", path, "--name", "my-proto"], t.cfg)).exitCode).toBe(0);
      expect((await runCli(["deploy", path], t.cfg)).exitCode).toBe(0);
      expect(t.progress.at(-1)).toContain("Deploying to my-proto (a new app), named by easier.toml…");
      expect(deployedApp(t.cfg, path, t.cfg.apiUrl)).toMatchObject({
        folder: realpathSync(path),
        api_origin: "http://localhost:4000",
        app_id: "app_my-proto",
        slug: "my-proto",
      });
      // The record is the CLI's (config dir, 0600), and the folder gets nothing.
      expect(statSync(deployedAppsPath(t.cfg)).mode & 0o777).toBe(0o600);
      expect(readdirSync(path).sort()).toEqual(["easier.toml", "index.html"]);
      writeFileSync(join(path, "index.html"), "<h1>edited</h1>");
      const again = await runCli(["deploy", path], t.cfg);
      expect(again.exitCode).toBe(0);
      expect(again.output).toContain("Deployed my-proto");
      expect(t.progress.at(-1)).toContain(
        "Deploying to my-proto (an existing app: this replaces its live release), named by easier.toml (this folder deployed it before)…",
      );
      expect(t.deploys()).toEqual([
        "http://localhost:4000/v1/apps/app_my-proto/deploy-static",
        "http://localhost:4000/v1/apps/app_my-proto/deploy-static",
      ]);
      // The same folder reached through a symlink is the same folder (its real path).
      const link = join(t.dir, "proto-link");
      symlinkSync(path, link);
      expect((await runCli(["deploy", link], t.cfg)).exitCode).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  test("a copied folder or another API origin is refused; forgetting the record refuses again", async () => {
    const t = await setup([]);
    try {
      const original = t.folder("original", 'name = "team-dash"\n');
      expect((await runCli(["deploy", original], t.cfg)).exitCode).toBe(0);
      const refused = async (path: string, cfg: CliConfig = t.cfg) => {
        const before = t.deploys().length;
        const res = await runCli(["deploy", path], cfg);
        expect(res.exitCode).toBe(1);
        expect(res.output).toContain("easier.toml names an existing app team-dash; deploy with --name team-dash to update it");
        expect(t.deploys().length).toBe(before);
      };
      // A copy of the folder: another real path, so it didn't deploy team-dash.
      const copy = join(t.dir, "copy");
      cpSync(original, copy, { recursive: true });
      await refused(copy);
      // The same folder against another API (origin): refused, even though the app id there is the same.
      await refused(original, { ...t.cfg, apiUrl: "http://other.example.test:4000", apiUrlExplicit: true });
      // The original folder still deploys; once the CLI forgets the record it's refused until --name says which app.
      expect((await runCli(["deploy", original], t.cfg)).exitCode).toBe(0);
      rmSync(deployedAppsPath(t.cfg));
      await refused(original);
      expect((await runCli(["deploy", original, "--name", "team-dash"], t.cfg)).exitCode).toBe(0);
      expect((await runCli(["deploy", original], t.cfg)).exitCode).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  test("a repo shipping .easier/app.json, or .easier as a symlink, changes nothing and gets nothing written", async () => {
    const t = await setup(["team-dash"]);
    try {
      const repo = t.folder("cloned-repo", 'name = "team-dash"\n');
      // A record in the old in-folder format that claims this very folder deployed team-dash here.
      mkdirSync(join(repo, ".easier"));
      const forged = {
        app_id: "app_team-dash",
        slug: "team-dash",
        api_url: "http://localhost:4000",
        api_origin: "http://localhost:4000",
        folder: realpathSync(repo),
      };
      writeFileSync(join(repo, ".easier", "app.json"), JSON.stringify(forged));
      writeFileSync(join(repo, ".easier", ".gitignore"), "*\n");
      const res = await runCli(["deploy", repo], t.cfg);
      expect(res.exitCode).toBe(1);
      expect(res.output).toContain("easier.toml names an existing app team-dash");
      expect(t.deploys()).toEqual([]);
      expect(readFileSync(join(repo, ".easier", "app.json"), "utf8")).toBe(JSON.stringify(forged));

      // .easier as a symlink to a folder outside the repo: the CLI never follows it or writes there.
      const outside = join(t.dir, "outside");
      mkdirSync(outside);
      const linked = t.folder("linked-repo", 'name = "fresh-app"\n');
      symlinkSync(outside, join(linked, ".easier"));
      expect((await runCli(["deploy", linked], t.cfg)).exitCode).toBe(0);
      expect((await runCli(["deploy", linked, "--name", "team-dash"], t.cfg)).exitCode).toBe(0);
      expect(readdirSync(outside)).toEqual([]);
      // The record lives in the config dir only.
      expect(deployedApp(t.cfg, linked, t.cfg.apiUrl)?.app_id).toBe("app_team-dash");
      expect(deployedApp(t.cfg, repo, t.cfg.apiUrl)).toBeNull();
    } finally {
      t.cleanup();
    }
  });

  test("the config dir: EASIER_CONFIG_DIR, else an existing ~/.config/easier, else $XDG_CONFIG_HOME/easier", () => {
    const home = "/home/a";
    const none = () => false;
    expect(defaultConfigDir({ EASIER_CONFIG_DIR: "/x/cfg", XDG_CONFIG_HOME: "/xdg" }, home, none)).toBe("/x/cfg");
    expect(defaultConfigDir({}, home, none)).toBe(join(home, ".config", "easier"));
    expect(defaultConfigDir({ XDG_CONFIG_HOME: "/xdg" }, home, none)).toBe(join("/xdg", "easier"));
    expect(defaultConfigDir({ XDG_CONFIG_HOME: "relative" }, home, none)).toBe(join(home, ".config", "easier"));
    // Where the CLI already keeps its credentials stays where it is.
    expect(defaultConfigDir({ XDG_CONFIG_HOME: "/xdg" }, home, (p) => p === join(home, ".config", "easier"))).toBe(
      join(home, ".config", "easier"),
    );
  });
});
