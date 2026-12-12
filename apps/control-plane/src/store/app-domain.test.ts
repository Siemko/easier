import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { appHostname, isValidAppDomain } from "./apps.ts";
import { ControlPlaneStore } from "./index.ts";

const OLD = "apps.easier.sh";
const NEW = "easierapps.online";
const ENV = "hosted-dev";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "easier-app-domain-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

describe("app hostnames", () => {
  test("are the slug under the app domain; only lowercase DNS names are app domains", () => {
    expect(appHostname("sprint-board", NEW)).toBe("sprint-board.easierapps.online");
    for (const ok of [NEW, OLD, "apps.acme.com", "localhost"]) expect(isValidAppDomain(ok)).toBe(true);
    for (const bad of ["", "*.easierapps.online", "https://easierapps.online", "easierapps.online.", ".x.com", "Apps.x"]) {
      expect(isValidAppDomain(bad)).toBe(false);
    }
    expect(isValidAppDomain("easierapps.online:443")).toBe(false);
  });
});

/** The cutover on one database: apps created under the old domain, then a server started with the new one. */
async function rehostScenario(open: (appDomain: string) => Promise<ControlPlaneStore>): Promise<void> {
  const before = await open(OLD);
  const alice = await before.users.upsert("alice@acme.com");
  const { app: tool } = await before.apps.createOrGet(alice, "tool");
  const { app: gone } = await before.apps.createOrGet(alice, "gone");
  await before.apps.delete(gone.id, alice);
  // An app of another environment (its own domain) is not this setting's business.
  const { app: byoc } = await before.apps.createOrGet(alice, "byoc-tool");
  await before.db.run("UPDATE apps SET env_id = 'byoc-1', hostname = 'byoc-tool.apps.acme.com' WHERE id = ?", byoc.id);
  expect(tool.hostname).toBe(`tool.${OLD}`);
  const seqBefore = Number(
    (await before.db.get<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM iap_events"))?.seq ?? 0,
  );

  const after = await open(NEW);
  const moved = await after.apps.rehostToAppDomain();
  expect(moved.map((m) => [m.slug, m.from, m.to]).sort()).toEqual([
    ["gone", `gone.${OLD}`, `gone.${NEW}`],
    ["tool", `tool.${OLD}`, `tool.${NEW}`],
  ]);
  expect((await after.apps.getById(tool.id))!.hostname).toBe(`tool.${NEW}`);
  expect((await after.apps.getById(gone.id))!.hostname).toBe(`gone.${NEW}`);
  expect((await after.apps.getById(byoc.id))!.hostname).toBe("byoc-tool.apps.acme.com");

  // The IAPs' snapshot routes the new hostnames; a resync marker for the env (only) makes them reload it.
  const snapshot = await after.dataplane.snapshot(ENV);
  expect(snapshot.routes.map((r) => r.hostname)).toEqual([`tool.${NEW}`]);
  const events = await after.db.all<{ env_id: string; event_json: string }>(
    "SELECT env_id, event_json FROM iap_events WHERE seq > ? ORDER BY seq",
    seqBefore,
  );
  expect(events.map((e) => [e.env_id, JSON.parse(e.event_json).type])).toEqual([[ENV, "control.resync"]]);
  const audit = await after.db.all<{ app_id: string; message: string }>(
    "SELECT app_id, message FROM audit_events WHERE event_type = 'app.rehosted' ORDER BY app_id",
  );
  expect(audit).toHaveLength(2);
  expect(audit.find((a) => a.app_id === tool.id)!.message).toBe(`Moved app tool to tool.${NEW} (was tool.${OLD})`);

  // Idempotent: a second start (or another task) changes nothing and doesn't resync again.
  expect(await after.apps.rehostToAppDomain()).toEqual([]);
  expect(
    await after.db.all("SELECT seq FROM iap_events WHERE seq > ?", seqBefore).then((rows) => rows.length),
  ).toBe(1);

  // New apps and renames use the new domain.
  const { app: fresh } = await after.apps.createOrGet(alice, "fresh");
  expect(fresh.hostname).toBe(`fresh.${NEW}`);
  expect((await after.apps.rename(tool.id, "tool-2", alice)).hostname).toBe(`tool-2.${NEW}`);

  // Rolling back (the old domain again) is the same move in reverse.
  const back = await open(OLD);
  expect((await back.apps.rehostToAppDomain()).map((m) => m.to).sort()).toEqual(
    [`fresh.${OLD}`, `gone.${OLD}`, `tool-2.${OLD}`].sort(),
  );
}

describe("moving apps to a new app domain", () => {
  test("rewrites the default environment's hostnames once, resyncs its IAPs and keeps other environments", async () => {
    const dir = tempDir();
    await rehostScenario((appDomain) =>
      ControlPlaneStore.open({ dbPath: join(dir, "cp.db"), storageDir: join(dir, "storage"), appDomain, defaultEnvId: ENV }),
    );
  });

  test("an IAP streaming from a task still on the old domain reconnects and gets the new routes", async () => {
    const dir = tempDir();
    const open = (appDomain: string) =>
      ControlPlaneStore.open({ dbPath: join(dir, "cp.db"), storageDir: join(dir, "storage"), appDomain, defaultEnvId: ENV });
    const oldTask = await open(OLD);
    const alice = await oldTask.users.upsert("alice@acme.com");
    await oldTask.apps.createOrGet(alice, "tool");
    const hub = new IapSseHub(oldTask.db);
    cleanups.push(() => hub.stop());
    await hub.poll();
    const stream = hub.subscribe(ENV, () => oldTask.dataplane.snapshot(ENV));

    const newTask = await open(NEW);
    await newTask.apps.rehostToAppDomain();
    await hub.poll();
    const seen = await readUntilClosed(stream);
    expect(seen).toContain(`"hostname":"tool.${OLD}"`);

    const reconnected = await readUntilClosed(hub.subscribe(ENV, () => oldTask.dataplane.snapshot(ENV), false));
    expect(reconnected).toContain(`"hostname":"tool.${NEW}"`);
    expect(reconnected).not.toContain(OLD);
  });

  test("sign-in pages, callbacks and app URLs use the stored (new) hostname", async () => {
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
    expect(page.headers.get("content-security-policy")).not.toContain(OLD);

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

    // An app's origin is never an allowed origin for cookie-authenticated API calls.
    const preflight = await handle(
      new Request("http://localhost:4000/v1/apps", { method: "OPTIONS", headers: { Origin: appOrigin } }),
    );
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("app domain in the stack templates", () => {
  const read = (path: string) => Bun.file(new URL(`../../../../${path}`, import.meta.url)).text();

  test("the control plane takes it as a parameter (defaulting to today's domain, so adding it changes nothing)", async () => {
    const template = await read("infra/control-plane/easier-control-plane.yaml");
    expect(template).toContain("  AppDomain:\n    Type: String\n    Default: apps.easier.sh\n");
    expect(template).toContain("            - Name: EASIER_APP_DOMAIN\n              Value: !Ref AppDomain\n");
  });

  test("the data plane manages the certificate and wildcard record only with AppHostedZoneId", async () => {
    const template = await read("infra/byoc/cloudformation/easier-dataplane.yaml");
    expect(template).toContain("  AppHostedZoneId:\n    Type: String\n    Default: \"\"\n");
    expect(template).toContain(
      "  ManagedAppDomain: !And\n    - !Condition DeployIapService\n    - !Not [!Equals [!Ref AppHostedZoneId, \"\"]]\n",
    );
    expect(template).toContain(
      "        - CertificateArn: !If [ManagedAppDomain, !Ref AppCertificate, !Ref CertificateArn]\n",
    );
    for (const resource of ["AppCertificate", "AppWildcardRecord"]) {
      expect(template).toMatch(new RegExp(`\\n  ${resource}:\\n    Type: [^\\n]+\\n    Condition: ManagedAppDomain\\n`));
    }
  });
});

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("moving apps to a new app domain on Postgres", () => {
  test("the same move, and concurrent starts move each app once", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = tempDir();
    const stores: ControlPlaneStore[] = [];
    cleanups.push(async () => {
      for (const s of stores) await (s.db as PostgresAdapter).close();
    });
    // Each store holds a pool: close the ones done with (the scenario never uses a store after opening the next).
    const open = async (appDomain: string, keepOpen = false) => {
      if (!keepOpen) for (const s of stores.splice(0)) await (s.db as PostgresAdapter).close();
      const store = await ControlPlaneStore.open({
        dbPath: ":memory:",
        databaseUrl,
        storageDir: join(dir, "storage"),
        appDomain,
        defaultEnvId: ENV,
      });
      stores.push(store);
      return store;
    };
    await rehostScenario((appDomain) => open(appDomain));

    const [a, b] = [await open(NEW), await open(NEW, true)];
    const results = await Promise.all([a.apps.rehostToAppDomain(), b.apps.rehostToAppDomain()]);
    expect(results.flat().map((m) => m.slug).sort()).toEqual(["fresh", "gone", "tool-2"]);
    const rows = await a.db.all<{ hostname: string }>("SELECT hostname FROM apps WHERE env_id = ? ORDER BY slug", ENV);
    expect(rows.map((r) => r.hostname)).toEqual([`fresh.${NEW}`, `gone.${NEW}`, `tool-2.${NEW}`]);
  });
});
