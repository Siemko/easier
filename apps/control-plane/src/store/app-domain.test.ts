import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { appDomain, parseAppDomainArgs } from "../ops/app-domain.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { appHostname, isValidAppDomain, MAX_APP_DOMAIN_LENGTH } from "./apps.ts";
import { ControlPlaneStore } from "./index.ts";
import { slugify } from "./records.ts";

const OLD = "apps.easier.sh";
const NEW = "easierapps.online";
const ENV = "hosted-dev";
const OPERATOR = "ops@easier.sh";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "easier-app-domain-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Opens control-plane "tasks" on one SQLite file, each with its own configured EASIER_APP_DOMAIN. */
function sqliteTasks() {
  const dir = tempDir();
  return (appDomain?: string) =>
    ControlPlaneStore.open({
      dbPath: join(dir, "cp.db"),
      storageDir: join(dir, "storage"),
      appDomain,
      defaultEnvId: ENV,
    });
}

/** Reads an SSE response until it ends (the server closed it), or fails after `timeoutMs`. */
async function readUntilClosed(res: Response, timeoutMs = 3_000): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = "";
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((r) => (timer = setTimeout(() => r(null), Math.max(0, deadline - Date.now()))));
    const chunk = await Promise.race([reader.read(), timeout]);
    clearTimeout(timer);
    if (!chunk) throw new Error(`the stream stayed open; got ${text}`);
    if (chunk.done) return text;
    text += decoder.decode(chunk.value, { stream: true });
  }
}

const hostnames = async (store: ControlPlaneStore) =>
  (await store.db.all<{ slug: string; hostname: string }>("SELECT slug, hostname FROM apps ORDER BY slug")).map(
    (r) => `${r.slug} ${r.hostname}`,
  );

describe("app hostnames", () => {
  test("are a valid DNS name: the domain leaves room for the longest slug", () => {
    expect(appHostname("sprint-board", NEW)).toBe("sprint-board.easierapps.online");
    for (const ok of [NEW, OLD, "apps.acme.com", "localhost"]) expect(isValidAppDomain(ok)).toBe(true);
    for (const bad of ["", "*.easierapps.online", "https://easierapps.online", "easierapps.online.", ".x.com", "Apps.x"]) {
      expect(isValidAppDomain(bad)).toBe(false);
    }
    expect(isValidAppDomain("easierapps.online:443")).toBe(false);
    expect(isValidAppDomain(`${"a".repeat(64)}.com`)).toBe(false); // a label over 63
    const longest = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(MAX_APP_DOMAIN_LENGTH - 192)}`;
    expect(longest).toHaveLength(MAX_APP_DOMAIN_LENGTH);
    expect(isValidAppDomain(longest)).toBe(true);
    expect(isValidAppDomain(`x${longest}`)).toBe(false);
    // The longest slug fits under the longest domain: 253 characters.
    expect(appHostname(slugify("s".repeat(100)), longest)).toHaveLength(253);
    expect(() => appHostname("s", `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}`)).toThrow(
      "is not a valid hostname",
    );
    // A slug cut at the length limit never ends with a hyphen (not a valid label).
    expect(slugify(`${"a".repeat(41)}-b`)).toBe("a".repeat(41));
  });
});

describe("the environment's app domain", () => {
  test("is seeded once, from the apps' hostnames before the configured domain, and never changed by config", async () => {
    const task = sqliteTasks();
    const fresh = await task(OLD);
    expect(await fresh.apps.appDomainFor(ENV)).toBe(OLD);
    const alice = await fresh.users.upsert("alice@acme.com");
    await fresh.apps.createOrGet(alice, "tool");

    // A task configured with another domain (e.g. its stack parameter changed early) doesn't change it.
    const early = await task(NEW);
    expect(await early.apps.appDomainFor(ENV)).toBe(OLD);
    expect((await early.apps.createOrGet(alice, "second")).app.hostname).toBe(`second.${OLD}`);

    // A database that predates the stored domain takes it from its apps, whatever the configuration says.
    await early.db.run("DELETE FROM app_domains");
    const upgraded = await task(NEW);
    expect(await upgraded.apps.appDomainFor(ENV)).toBe(OLD);
    // Ops scripts (no configured domain) on an empty database store nothing.
    const other = await sqliteTasks()(undefined);
    expect(await other.db.all("SELECT * FROM app_domains")).toEqual([]);
  });

  test("a rolling deploy can't mix or reverse hostnames: only the move command changes them", async () => {
    const task = sqliteTasks();
    const oldConfig = await task(OLD);
    const alice = await oldConfig.users.upsert("alice@acme.com");
    const { app: tool } = await oldConfig.apps.createOrGet(alice, "tool");
    const newConfig = await task(NEW);
    // Starting with the new configuration moves nothing.
    expect((await newConfig.apps.getById(tool.id))!.hostname).toBe(`tool.${OLD}`);

    const move = await newConfig.apps.moveAppDomain(ENV, NEW, OPERATOR, { apply: true });
    expect(move.apps.map((a) => a.slug)).toEqual(["tool"]);
    // A task still configured with the old domain creates and renames on the stored (new) one...
    expect((await oldConfig.apps.createOrGet(alice, "late")).app.hostname).toBe(`late.${NEW}`);
    expect((await oldConfig.apps.rename(tool.id, "tool-2", alice)).hostname).toBe(`tool-2.${NEW}`);
    // ...and restarting it doesn't move anything back.
    const restarted = await task(OLD);
    expect(await restarted.apps.appDomainFor(ENV)).toBe(NEW);
    expect(await hostnames(restarted)).toEqual([`late late.${NEW}`, `tool-2 tool-2.${NEW}`]);
  });
});

describe("moving an environment to another app domain", () => {
  test("dry run by default; apply moves every app once, audited, versioned and resynced; other environments stay", async () => {
    const store = await sqliteTasks()(OLD);
    const alice = await store.users.upsert("alice@acme.com");
    const { app: tool } = await store.apps.createOrGet(alice, "tool");
    const { app: gone } = await store.apps.createOrGet(alice, "gone");
    await store.apps.delete(gone.id, alice);
    const byocEnv = await store.environments.createByoc(alice.id, {
      slug: "acme",
      aws_region: "eu-west-1",
      app_domain: "apps.acme.com",
      default_runtime: "auto",
    });
    const { app: byoc } = await store.apps.createOrGet(alice, "byoc-tool");
    await store.db.run("UPDATE apps SET env_id = ?, hostname = 'byoc-tool.apps.acme.com' WHERE id = ?", byocEnv.id, byoc.id);
    const before = await hostnames(store);
    const seq = async () => Number((await store.db.get<{ s: number | null }>("SELECT MAX(seq) AS s FROM iap_events"))?.s ?? 0);
    const seqBefore = await seq();

    const dry = await appDomain(store, { envId: ENV, to: NEW, operator: OPERATOR, apply: false });
    expect(dry.ok).toBe(true);
    expect(dry.message).toStartWith(`DRY RUN (add --apply): environment ${ENV}: app domain ${OLD} -> ${NEW} would move 2`);
    expect(await hostnames(store)).toEqual(before);
    expect(await store.apps.appDomainFor(ENV)).toBe(OLD);
    expect(await seq()).toBe(seqBefore);

    // A route event built before the move (e.g. a deploy's, published late) is older than the moved route.
    const stale = store.dataplane.routeRecord((await store.apps.getById(tool.id))!);

    const applied = await appDomain(store, { envId: ENV, to: NEW, operator: OPERATOR, apply: true });
    expect(applied.message).toContain(`moved 2 app(s)`);
    expect(applied.message).toContain(`tool: tool.${OLD} -> tool.${NEW}`);
    expect(await store.apps.appDomainFor(ENV)).toBe(NEW);
    expect(await hostnames(store)).toEqual([
      "byoc-tool byoc-tool.apps.acme.com",
      `gone gone.${NEW}`,
      `tool tool.${NEW}`,
    ]);
    const moved = (await store.dataplane.snapshot(ENV)).routes.find((r) => r.app_id === tool.id)!;
    expect(moved.hostname).toBe(`tool.${NEW}`);
    expect(moved.route_version!).toBeGreaterThan(stale.route_version!);

    const events = await store.db.all<{ env_id: string; event_json: string }>(
      "SELECT env_id, event_json FROM iap_events WHERE seq > ? ORDER BY seq",
      seqBefore,
    );
    expect(events.map((e) => [e.env_id, JSON.parse(e.event_json).type])).toEqual([[ENV, "control.resync"]]);
    const audit = await store.db.all<{ app_id: string; actor_email: string; event_type: string }>(
      "SELECT app_id, actor_email, event_type FROM audit_events WHERE event_type IN ('app.rehosted', 'env.app_domain.moved')",
    );
    expect(audit.map((a) => [a.app_id, a.event_type]).sort()).toEqual(
      [
        [gone.id, "app.rehosted"],
        [tool.id, "app.rehosted"],
        [`env:${ENV}`, "env.app_domain.moved"],
      ].sort(),
    );
    expect(new Set(audit.map((a) => a.actor_email))).toEqual(new Set([OPERATOR]));

    // Again: nothing left to move.
    expect((await store.apps.moveAppDomain(ENV, NEW, OPERATOR, { apply: true })).apps).toEqual([]);
    // Refused: an invalid domain, or a hostname another environment's app holds.
    expect((await appDomain(store, { envId: ENV, to: "*.x.com", operator: OPERATOR, apply: true })).ok).toBe(false);
    await store.db.run("UPDATE apps SET hostname = 'tool.apps.easier.sh' WHERE id = ?", byoc.id);
    const taken = await appDomain(store, { envId: ENV, to: OLD, operator: OPERATOR, apply: true });
    expect(taken.ok).toBe(false);
    expect(taken.message).toContain("tool.apps.easier.sh already belongs to app");
    // The refused move changed nothing.
    expect(await store.apps.appDomainFor(ENV)).toBe(NEW);
    expect((await store.apps.getById(gone.id))!.hostname).toBe(`gone.${NEW}`);
  });

  test("renaming a BYOC app keeps it on its own environment's domain; a BYOC move updates the environment", async () => {
    const store = await sqliteTasks()(NEW);
    const alice = await store.users.upsert("alice@acme.com");
    const env = await store.environments.createByoc(alice.id, {
      slug: "acme",
      aws_region: "eu-west-1",
      app_domain: "apps.acme.com",
      default_runtime: "auto",
    });
    const { app } = await store.apps.createOrGet(alice, "crm");
    await store.db.run("UPDATE apps SET env_id = ?, hostname = 'crm.apps.acme.com' WHERE id = ?", env.id, app.id);
    const renamed = await store.apps.rename(app.id, "crm-2", alice);
    expect(renamed.hostname).toBe("crm-2.apps.acme.com");
    expect(renamed.route_version).toBe(app.route_version + 1);
    // A rename that keeps the hostname keeps the version.
    expect((await store.apps.rename(app.id, "crm-2", alice)).route_version).toBe(renamed.route_version);

    await store.apps.moveAppDomain(env.id, "tools.acme.com", OPERATOR, { apply: true });
    expect((await store.apps.getById(app.id))!.hostname).toBe("crm-2.tools.acme.com");
    expect((await store.environments.get(env.id))!.app_domain).toBe("tools.acme.com");
    expect(await store.apps.appDomainFor(ENV)).toBe(NEW);
  });

  test("an IAP streaming from another task reconnects and gets the new routes", async () => {
    const task = sqliteTasks();
    const a = await task(OLD);
    const alice = await a.users.upsert("alice@acme.com");
    await a.apps.createOrGet(alice, "tool");
    const hub = new IapSseHub(a.db);
    cleanups.push(() => hub.stop());
    await hub.poll();
    const stream = hub.subscribe(ENV, () => a.dataplane.snapshot(ENV));

    const operatorTask = await task(undefined);
    await operatorTask.apps.moveAppDomain(ENV, NEW, OPERATOR, { apply: true });
    await hub.poll();
    expect(await readUntilClosed(stream)).toContain(`"hostname":"tool.${OLD}"`);
    const reconnected = await readUntilClosed(hub.subscribe(ENV, () => a.dataplane.snapshot(ENV), false));
    expect(reconnected).toContain(`"hostname":"tool.${NEW}"`);
    expect(reconnected).not.toContain(OLD);
  });

  test("the ops command's arguments", () => {
    expect(parseAppDomainArgs(["--env", ENV])).toEqual({ envId: ENV, operator: "", apply: false });
    expect(parseAppDomainArgs(["--env", ENV, "--to", "EasierApps.Online", "--operator", OPERATOR])).toEqual({
      envId: ENV,
      to: NEW,
      operator: OPERATOR,
      apply: false,
    });
    expect(parseAppDomainArgs(["--env", ENV, "--to", NEW, "--operator", OPERATOR, "--apply"])).toMatchObject({
      apply: true,
    });
    expect(parseAppDomainArgs(["--to", NEW])).toContain("--env <id> is required");
    expect(parseAppDomainArgs(["--env", ENV, "--to", NEW])).toContain("--operator <email> is required");
    expect(parseAppDomainArgs(["--env", ENV, "--apply"])).toContain("--apply needs --to");
  });
});

describe("sign-in on the app domain", () => {
  test("sign-in pages, callbacks and app URLs use the stored hostname", async () => {
    const dir = tempDir();
    const store = await ControlPlaneStore.open({
      dbPath: ":memory:",
      storageDir: join(dir, "storage"),
      appDomain: NEW,
      defaultEnvId: ENV,
    });
    const devAuth = process.env["EASIER_DEV_AUTH"];
    process.env["EASIER_DEV_AUTH"] = "true";
    cleanups.push(() => {
      if (devAuth === undefined) delete process.env["EASIER_DEV_AUTH"];
      else process.env["EASIER_DEV_AUTH"] = devAuth;
    });
    const handle = createControlPlaneHandler(store, new IapSseHub(store.db), {
      iapPort: 8080,
      webOrigin: "http://localhost:3000",
    });
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "sprint-board");
    const appOrigin = `https://sprint-board.${NEW}`;

    // The login form's POST redirects to the app's callback: the page's CSP must allow exactly that origin.
    const page = await handle(new Request(`http://localhost:4000/auth/authorize?app=${app.id}&return_to=/board`));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain(`form-action 'self' ${appOrigin}`);

    const form = new FormData();
    form.set("email", "alice@acme.com");
    form.set("app", app.id);
    form.set("return_to", "/board");
    const signedIn = await handle(
      new Request("http://localhost:4000/auth/authorize", {
        method: "POST",
        body: form,
        headers: { Origin: "http://localhost:4000" },
      }),
    );
    expect(signedIn.status).toBe(302);
    const callback = new URL(signedIn.headers.get("location")!);
    expect(callback.origin).toBe(appOrigin);
    expect(callback.pathname).toBe("/__easier/callback");
    expect(callback.searchParams.get("return_to")).toBe("/board");

    const token = (await store.sessions.createToken(alice.id, "cli")).token;
    const listed = await handle(
      new Request("http://localhost:4000/v1/apps", { headers: { Authorization: `Bearer ${token}` } }),
    );
    const { apps } = (await listed.json()) as { apps: Array<{ url: string }> };
    expect(apps.map((a) => a.url)).toEqual([appOrigin]);
    const meta = (await (await handle(new Request("http://localhost:4000/v1/meta"))).json()) as { app_domain: string };
    expect(meta.app_domain).toBe(NEW);

    // An app's origin is never an allowed origin for cookie-authenticated API calls.
    const preflight = await handle(
      new Request("http://localhost:4000/v1/apps", { method: "OPTIONS", headers: { Origin: appOrigin } }),
    );
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("app domain in the stack templates", () => {
  const read = (path: string) => Bun.file(new URL(`../../../../${path}`, import.meta.url)).text();

  test("the control plane's AppDomain only seeds (defaulting to today's domain, so adding it changes nothing)", async () => {
    const template = await read("infra/control-plane/easier-control-plane.yaml");
    expect(template).toContain("  AppDomain:\n    Type: String\n    Default: apps.easier.sh\n");
    expect(template).toContain("            - Name: EASIER_APP_DOMAIN\n              Value: !Ref AppDomain\n");
  });

  test("the data plane manages the certificate and wildcard record only with AppHostedZoneId, keeping the old one", async () => {
    const template = await read("infra/byoc/cloudformation/easier-dataplane.yaml");
    expect(template).toContain('  AppHostedZoneId:\n    Type: String\n    Default: ""\n');
    expect(template).toContain(
      '  ManagedAppDomain: !And\n    - !Condition DeployIapService\n    - !Not [!Equals [!Ref AppHostedZoneId, ""]]\n',
    );
    expect(template).toContain(
      "        - CertificateArn: !If [ManagedAppDomain, !Ref AppCertificate, !Ref CertificateArn]\n",
    );
    for (const [resource, condition] of [
      ["AppCertificate", "ManagedAppDomain"],
      ["AppWildcardRecord", "ManagedAppDomain"],
      ["IapPreviousCertificate", "KeepPreviousCertificate"],
    ]) {
      expect(template).toMatch(new RegExp(`\\n  ${resource}:\\n    Type: [^\\n]+\\n    Condition: ${condition}\\n`));
    }
  });
});

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("app domain on Postgres", () => {
  test("creates and renames racing a move all end up on the new domain", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = tempDir();
    const stores: ControlPlaneStore[] = [];
    cleanups.push(async () => {
      for (const s of stores) await (s.db as PostgresAdapter).close();
    });
    const open = async (configured: string | undefined) => {
      const store = await ControlPlaneStore.open({
        dbPath: ":memory:",
        databaseUrl,
        storageDir: join(dir, "storage"),
        appDomain: configured,
        defaultEnvId: ENV,
      });
      stores.push(store);
      return store;
    };
    const writer = await open(OLD);
    const operator = await open(undefined);
    const alice = await writer.users.upsert("alice@acme.com");
    const { app: tool } = await writer.apps.createOrGet(alice, "tool");

    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 12; i++) writes.push(writer.apps.createOrGet(alice, `app-${i}`));
    writes.push(writer.apps.rename(tool.id, "tool-2", alice));
    const [move] = await Promise.all([operator.apps.moveAppDomain(ENV, NEW, OPERATOR, { apply: true }), ...writes]);
    expect(move.applied).toBe(true);
    const rows = await hostnames(writer);
    expect(rows).toHaveLength(13);
    for (const row of rows) expect(row).toEndWith(`.${NEW}`);
    // The seeded domain is never overwritten by a configured one.
    expect(await (await open(OLD)).apps.appDomainFor(ENV)).toBe(NEW);
  });
});
