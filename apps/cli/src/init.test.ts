import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEMPLATE_IDS } from "@easier/templates";
import {
  appNameProblem,
  collectStaticFiles,
  deployedApp,
  formatTemplateList,
  gitignoreWithFolderState,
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
      expect(readdirSync(target).sort()).toEqual([".gitignore", "data.csv", "easier.toml", "index.html"]);
      expect(readFileSync(join(target, ".gitignore"), "utf8")).toContain(".easier/");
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
      expect(readdirSync(target).sort()).toEqual([".env.schema", ".gitignore", "easier.toml", "server.ts"]);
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
      expect(Object.keys(deployed).sort()).toEqual([".gitignore", "easier.toml", "index.html"]);
      // The folder remembers the app it created (no token in it).
      const remembered = readFileSync(join(dir, "proto", ".easier", "app.json"), "utf8");
      expect(JSON.parse(remembered)).toMatchObject({ app_id: "app_1", slug: "my-proto", api_url: "http://localhost:4000" });
      expect(Object.keys(JSON.parse(remembered)).sort()).toEqual(["api_url", "app_id", "folder", "slug"]);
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
      // Deploying the same folder again updates the app it created (.easier/app.json remembers it).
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
      const remembered = deployedApp(path);
      expect(remembered).toEqual({
        app_id: "app_my-proto",
        slug: "my-proto",
        api_url: "http://localhost:4000",
        folder: realpathSync(path),
      });
      // .easier/ stays out of git even without the folder's .gitignore.
      expect(readFileSync(join(path, ".easier", ".gitignore"), "utf8")).toContain("*");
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
      // .easier/ is never uploaded.
      for (const c of t.calls.filter((c) => c.url.endsWith("/deploy-static"))) {
        expect(Object.keys(c.body.files).filter((p) => p.startsWith(".easier"))).toEqual([]);
      }
    } finally {
      t.cleanup();
    }
  });

  test("a copied folder is refused, also when its .easier/ names another API or app; deleting .easier/ refuses again", async () => {
    const t = await setup([]);
    try {
      const original = t.folder("original", 'name = "team-dash"\n');
      expect((await runCli(["deploy", original], t.cfg)).exitCode).toBe(0);
      expect(existsSync(join(original, ".easier", "app.json"))).toBe(true);
      const refused = async (path: string) => {
        const before = t.deploys().length;
        const res = await runCli(["deploy", path], t.cfg);
        expect(res.exitCode).toBe(1);
        expect(res.output).toContain("easier.toml names an existing app team-dash; deploy with --name team-dash to update it");
        expect(t.deploys().length).toBe(before);
      };
      // A copy with .easier/ as is: another folder, so it didn't deploy team-dash.
      const copy = join(t.dir, "copy");
      cpSync(original, copy, { recursive: true });
      await refused(copy);
      // A copy whose .easier/ names this folder but another API origin, or another app id.
      const record = { ...deployedApp(original)!, folder: realpathSync(copy) };
      const writeRecord = (r: object) => writeFileSync(join(copy, ".easier", "app.json"), JSON.stringify(r));
      writeRecord({ ...record, api_url: "https://api.easier.sh" });
      await refused(copy);
      writeRecord({ ...record, app_id: "app_someone-else" });
      await refused(copy);
      writeRecord({ ...record, app_id: "app_team-dash" });
      writeFileSync(join(copy, ".easier", "app.json"), "not json");
      await refused(copy);
      // The original folder still deploys; without its .easier/ it's refused again until --name says which app.
      expect((await runCli(["deploy", original], t.cfg)).exitCode).toBe(0);
      rmSync(join(original, ".easier"), { recursive: true });
      await refused(original);
      expect((await runCli(["deploy", original, "--name", "team-dash"], t.cfg)).exitCode).toBe(0);
      expect((await runCli(["deploy", original], t.cfg)).exitCode).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  test(".easier/ is never collected for upload, and init's .gitignore always names it", async () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
      mkdirSync(join(dir, ".easier"));
      writeFileSync(join(dir, ".easier", "app.json"), "{}");
      expect(Object.keys(collectStaticFiles(dir))).toEqual(["index.html"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(gitignoreWithFolderState(undefined)).toBe(".easier/\n");
    expect(gitignoreWithFolderState("node_modules")).toBe("node_modules\n.easier/\n");
    expect(gitignoreWithFolderState("dist/\n/.easier\n")).toBe("dist/\n/.easier\n");
    for (const id of TEMPLATE_IDS) {
      const d = tempDir();
      try {
        expect((await runCli(["init", id, join(d, id)])).exitCode).toBe(0);
        expect(readFileSync(join(d, id, ".gitignore"), "utf8").split("\n")).toContain(".easier/");
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });
});
