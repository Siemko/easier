import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { openReadOnly } from "../db/read-only.ts";
import { appDomainReadOnly, applyAppDomain, parseAppDomainArgs, type AppDomainArgs } from "../ops/app-domain.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { pauseBefore, within } from "../testing/pause.ts";
import { appHostname, isValidAppDomain, isValidHostname, isValidSlugLabel, MAX_APP_DOMAIN_LENGTH } from "./apps.ts";
import { TOMBSTONE_TTL_MS } from "./dataplane.ts";
import { ControlPlaneStore } from "./index.ts";
import { MAX_SLUG_LENGTH, slugify } from "./records.ts";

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

/** The ops command in-process: status and dry run as on the read-only connection, --apply through the store. */
const command = (store: ControlPlaneStore, args: Partial<AppDomainArgs>) => {
  const full: AppDomainArgs = { envId: ENV, operator: OPERATOR, apply: false, renameInvalid: false, ...args };
  return full.apply ? applyAppDomain(store, full) : appDomainReadOnly(store.db, store.db.kind, full, ENV);
};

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

describe("a deleted app's released name under the longest app domain", () => {
  test("fits, is accepted by a later move (even with rename-invalid) and is never renamed to a slug anyone can ask for", async () => {
    const store = await sqliteTasks()(OLD);
    const alice = await store.users.upsert("alice@acme.com");
    const longest = (last: string) => `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${last.repeat(MAX_APP_DOMAIN_LENGTH - 192)}`;
    const first = longest("d");
    await store.apps.createOrGet(alice, "anchor");
    await store.apps.moveAppDomain(ENV, first, OPERATOR, { apply: true });

    // The longest slug under the longest domain: a 253-character hostname, whose deleted app's name is released.
    const name = "s".repeat(MAX_SLUG_LENGTH);
    const { app: old } = await store.apps.createOrGet(alice, name);
    expect(old.hostname).toHaveLength(253);
    await store.apps.delete(old.id, alice);
    const { app: fresh, created } = await store.apps.createOrGet(alice, name);
    expect(created).toBe(true);
    expect(fresh.hostname).toBe(old.hostname);
    const released = (await store.apps.getById(old.id))!;
    expect(released.hostname.length).toBeLessThanOrEqual(253);
    expect(isValidHostname(released.hostname)).toBe(true);
    expect(isValidSlugLabel(released.slug)).toBe(true);
    expect(released.slug.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(slugify(released.slug)).not.toBe(released.slug);

    // A move to another longest domain takes it as it is: no problem, and the slug stays (nobody can ask for a
    // truncation of it either: it holds no characters a slug can't).
    const second = longest("e");
    const plan = await store.apps.moveAppDomain(ENV, second, OPERATOR, { apply: false, renameInvalid: true });
    expect(plan.problems).toEqual([]);
    const moved = await store.apps.moveAppDomain(ENV, second, OPERATOR, { apply: true, renameInvalid: true });
    expect(moved.apps.filter((a) => a.newSlug)).toEqual([]);
    expect(await store.apps.getById(old.id)).toMatchObject({ slug: released.slug, hostname: `${released.slug}.${second}` });
    expect((await store.apps.getById(fresh.id))!.hostname).toBe(`${name}.${second}`);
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

    const dry = await command(store, { to: NEW });
    expect(dry.ok).toBe(true);
    // (Apps created in the same millisecond may be listed in either order.)
    expect(dry.message.split("\n").sort()).toEqual(
      [
        `DRY RUN (add --apply): environment ${ENV}: app domain ${OLD} -> ${NEW}`,
        "2 app(s) would move:",
        `  tool: tool.${OLD} -> tool.${NEW}`,
        `  gone: gone.${OLD} -> gone.${NEW}`,
        "no problems: --apply would move them all",
      ].sort(),
    );
    expect(await hostnames(store)).toEqual(before);
    expect(await store.apps.appDomainFor(ENV)).toBe(OLD);
    expect(await seq()).toBe(seqBefore);

    // A route event built before the move (e.g. a deploy's, published late) is older than the moved route.
    const stale = store.dataplane.routeRecord((await store.apps.getById(tool.id))!);

    const goneBefore = (await store.apps.getById(gone.id))!.route_version;
    const applied = await command(store, { to: NEW, apply: true });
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
    // Each moved app claimed its new hostname: above every claim before the move (#67).
    expect(moved.host_claim!).toBeGreaterThan(stale.host_claim!);
    // The deleted app moved too, and its version is in the snapshot's tombstones.
    expect((await store.dataplane.snapshot(ENV)).deleted_routes).toEqual({ [gone.id]: goneBefore + 1 });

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
    expect((await command(store, { to: "*.x.com", apply: true })).ok).toBe(false);
    expect((await command(store, { to: "*.x.com" })).ok).toBe(false);
    await store.db.run("UPDATE apps SET hostname = 'tool.apps.easier.sh' WHERE id = ?", byoc.id);
    const taken = await command(store, { to: OLD, apply: true });
    expect(taken.ok).toBe(false);
    expect(taken.message).toContain(
      `(slug 'tool'): tool.apps.easier.sh already belongs to app ${byoc.id} (environment ${byocEnv.id})`,
    );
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
    expect(renamed.host_claim).toBeGreaterThan(app.host_claim);
    // A rename that keeps the hostname keeps the version and the claim.
    const again = await store.apps.rename(app.id, "crm-2", alice);
    expect(again.route_version).toBe(renamed.route_version);
    expect(again.host_claim).toBe(renamed.host_claim);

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
    expect(parseAppDomainArgs(["--env", ENV])).toEqual({ envId: ENV, operator: "", apply: false, renameInvalid: false });
    expect(parseAppDomainArgs(["--env", ENV, "--to", "EasierApps.Online", "--operator", OPERATOR])).toEqual({
      envId: ENV,
      to: NEW,
      operator: OPERATOR,
      apply: false,
      renameInvalid: false,
    });
    expect(parseAppDomainArgs(["--env", ENV, "--to", NEW, "--operator", OPERATOR, "--apply"])).toMatchObject({
      apply: true,
    });
    expect(parseAppDomainArgs(["--to", NEW])).toContain("--env <id> is required");
    expect(parseAppDomainArgs(["--env", ENV, "--to", NEW])).toContain("--operator <email> is required");
    expect(parseAppDomainArgs(["--env", ENV, "--apply"])).toContain("--apply and --rename-invalid need --to");
    expect(parseAppDomainArgs(["--env", ENV, "--rename-invalid"])).toContain("need --to");
  });

  test("status and dry run never write: the database file is byte-identical", async () => {
    const dir = tempDir();
    const store = await ControlPlaneStore.open({
      dbPath: join(dir, "control-plane.db"),
      storageDir: join(dir, "storage"),
      appDomain: OLD,
      defaultEnvId: ENV,
    });
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "tool");
    // As a database an older release wrote: an app still in `local` (the store would adopt it) and no stored domain
    // (the store would seed it).
    await store.db.run("UPDATE apps SET env_id = 'local' WHERE id = ?", app.id);
    await store.db.run("DELETE FROM app_domains");
    const file = join(dir, "control-plane.db");
    const digest = async () => new Bun.CryptoHasher("sha256").update(await Bun.file(file).arrayBuffer()).digest("hex");
    const before = await digest();
    const run = (...argv: string[]) => {
      const p = Bun.spawnSync(["bun", "scripts/ops/app-domain.ts", "--env", ENV, ...argv], {
        cwd: new URL("../../../../", import.meta.url).pathname,
        env: { ...process.env, EASIER_DEV_DIR: dir, EASIER_DEFAULT_ENV_ID: ENV, DATABASE_URL: "" },
      });
      return { code: p.exitCode, out: `${p.stdout.toString()}${p.stderr.toString()}` };
    };
    expect(run()).toEqual({ code: 0, out: `environment ${ENV}: apps are on ${OLD} (from its apps' hostnames, not stored yet)\n` });
    const dry = run("--to", NEW, "--operator", OPERATOR);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`  tool: tool.${OLD} -> tool.${NEW}`);
    expect(await digest()).toBe(before);
    expect(await store.db.get("SELECT env_id FROM apps WHERE id = ?", app.id)).toEqual({ env_id: "local" });
    expect(await store.db.all("SELECT * FROM app_domains")).toEqual([]);
  });

  test("legacy slugs: found by slug, kept as they are, and reported per app instead of aborting the move", async () => {
    const store = await sqliteTasks()(OLD);
    const alice = await store.users.upsert("alice@acme.com");
    const { app: tool } = await store.apps.createOrGet(alice, "tool");
    const { app: legacy } = await store.apps.createOrGet(alice, "legacy-tool");
    const { app: long } = await store.apps.createOrGet(alice, "long");
    // Written by an older release: a slug cut at the length limit, ending with a hyphen (not a DNS label), and a
    // slug longer than today's limit (still a valid label).
    await store.db.run("UPDATE apps SET slug = 'legacy-tool-', hostname = 'legacy-tool-.apps.easier.sh' WHERE id = ?", legacy.id);
    const longSlug = "l".repeat(60);
    await store.db.run("UPDATE apps SET slug = ?, hostname = ? WHERE id = ?", longSlug, `${longSlug}.${OLD}`, long.id);
    const { app: plain } = await store.apps.createOrGet(alice, "legacy-tool"); // takes the slug a rename would want
    expect((await store.apps.getBySlug("legacy-tool-"))!.id).toBe(legacy.id);
    expect((await store.apps.getByKey(longSlug))!.id).toBe(long.id);
    expect((await store.apps.getBySlug("legacy-tool"))!.id).toBe(plain.id);

    const dry = await command(store, { to: NEW });
    expect(dry.ok).toBe(true);
    expect(dry.message).toContain(`  ${longSlug}: ${longSlug}.${OLD} -> ${longSlug}.${NEW}`); // kept as it is
    expect(dry.message).toContain(
      `1 problem(s): --apply refuses (nothing moves) until they are resolved:\n` +
        `  ${legacy.id} (slug 'legacy-tool-'): 'legacy-tool-' isn't a valid DNS label; --rename-invalid renames it`,
    );
    const before = await hostnames(store);
    const refused = await command(store, { to: NEW, apply: true });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain(`nothing moved: 1 app(s) need attention first:\n  ${legacy.id} (slug 'legacy-tool-')`);
    expect(await hostnames(store)).toEqual(before);
    expect(await store.apps.appDomainFor(ENV)).toBe(OLD);

    // Under a domain too long for a 60-character slug, that one is a problem too (both listed, nothing thrown).
    const longDomain = `${"d".repeat(63)}.${"e".repeat(63)}.${"f".repeat(63)}.com`;
    const tooLong = await command(store, { to: longDomain });
    expect(tooLong.message).toContain(`(slug '${longSlug}'): '${longSlug}.${longDomain}' is too long`);
    expect(tooLong.message).toContain("2 problem(s)");

    // With --rename-invalid: a deterministic new slug (its short id when the plain one is taken), audited.
    const renamedTo = `legacy-tool-${legacy.short_id}`;
    const planned = await command(store, { to: NEW, renameInvalid: true });
    expect(planned.message).toContain(`  legacy-tool-: legacy-tool-.${OLD} -> ${renamedTo}.${NEW} (renamed to ${renamedTo})`);
    const applied = await command(store, { to: NEW, apply: true, renameInvalid: true });
    expect(applied.ok).toBe(true);
    expect(await hostnames(store)).toEqual(
      [
        `legacy-tool legacy-tool.${NEW}`,
        `${renamedTo} ${renamedTo}.${NEW}`,
        `${longSlug} ${longSlug}.${NEW}`,
        `tool tool.${NEW}`,
      ].sort(),
    );
    expect(tool.id).toBeTruthy();
    const audit = await store.db.get<{ message: string; actor_email: string }>(
      "SELECT message, actor_email FROM audit_events WHERE app_id = ? AND event_type = 'app.renamed'",
      legacy.id,
    );
    expect(audit).toEqual({
      message: `Renamed app legacy-tool- to ${renamedTo}: 'legacy-tool-' isn't a valid DNS label (app domain move)`,
      actor_email: OPERATOR,
    });
  });

  test("--rename-invalid never gives two apps one slug or hostname; with none free it's a problem, not a failed apply", async () => {
    const store = await sqliteTasks()(OLD);
    const alice = await store.users.upsert("alice@acme.com");
    // More apps than the free plan allows.
    await store.quotas.setPlan(alice.id, "internal", "ops@easier.test", "test");
    const legacyApp = async (name: string) => {
      const { app } = await store.apps.createOrGet(alice, name);
      await store.db.run("UPDATE apps SET slug = ?, hostname = ? WHERE id = ?", `${name}-`, `${name}-.${OLD}`, app.id);
      return app;
    };
    // `dup-` would become `dup` (taken), then `dup-<short id>`: taken by an app that keeps its (valid) slug.
    const dup = await legacyApp("dup");
    await store.apps.createOrGet(alice, "dup");
    await store.apps.createOrGet(alice, `dup-${dup.short_id}`);
    const dryRun = await command(store, { to: NEW, renameInvalid: true });
    expect(dryRun.message).toContain(`(renamed to dup-${dup.short_id}-2)`);
    expect(dryRun.message).toContain("no problems");
    const applied = await command(store, { to: NEW, renameInvalid: true, apply: true });
    expect(applied.ok).toBe(true);
    const rows = await hostnames(store);
    expect(new Set(rows.map((r) => r.split(" ")[1])).size).toBe(rows.length);
    expect(rows).toContain(`dup-${dup.short_id}-2 dup-${dup.short_id}-2.${NEW}`);
    expect(rows).toContain(`dup-${dup.short_id} dup-${dup.short_id}.${NEW}`);

    // Every candidate taken: listed as a problem in the dry run; --apply refuses, changing nothing.
    const full = await legacyApp("full");
    for (const name of ["full", `full-${full.short_id}`, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `full-${full.short_id}-${n}`)]) {
      await store.apps.createOrGet(alice, name);
    }
    const stuck = await command(store, { to: OLD, renameInvalid: true });
    expect(stuck.message).toContain(`${full.id} (slug 'full-'): 'full-' isn't a valid DNS label, and no new slug is free`);
    const before = await hostnames(store);
    expect((await command(store, { to: OLD, renameInvalid: true, apply: true })).ok).toBe(false);
    expect(await hostnames(store)).toEqual(before);
  });

  test("a snapshot never carries an app both as a live route and as a tombstone, whatever commits meanwhile", async () => {
    const store = await sqliteTasks()(NEW);
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "board");
    // The app is deleted right after the snapshot's read of the apps table (as another task's delete would). The
    // snapshot is one transaction: the delete waits for it (SQLite; Postgres: store/iap-sync.cases.ts).
    const pause = pauseBefore(store, (sql) => sql.includes("FROM app_acl_grants g"));
    try {
      const reading = store.dataplane.snapshot(ENV);
      await pause.reached;
      const deleting = store.apps.delete(app.id, alice);
      expect(await within(deleting)).toBe("waiting");
      pause.release();
      const [snapshot] = await Promise.all([reading, deleting]);
      const live = snapshot.routes.map((r) => r.app_id);
      const dead = Object.keys(snapshot.deleted_routes ?? {});
      expect(live.filter((id) => dead.includes(id))).toEqual([]);
      expect(live).toEqual([app.id]); // as of the one read: live, at its version then
      expect(snapshot.acls.map((a) => a.app_id)).toEqual([app.id]);
    } finally {
      pause.restore();
    }
    expect(Object.keys((await store.dataplane.snapshot(ENV)).deleted_routes ?? {})).toEqual([app.id]);
  });

  test("upgrading: apps deleted before deleted_at existed get their delete time from the audit log", async () => {
    const task = sqliteTasks();
    const before = await task(NEW);
    const alice = await before.users.upsert("alice@acme.com");
    const { app: recent } = await before.apps.createOrGet(alice, "recent");
    const { app: old } = await before.apps.createOrGet(alice, "old");
    const { app: untraced } = await before.apps.createOrGet(alice, "untraced");
    for (const a of [recent, old, untraced]) await before.apps.delete(a.id, alice);
    // As the previous release left it: no deleted_at column; `old` deleted three days ago; `untraced` without its event.
    const threeDaysAgo = new Date(Date.now() - 3 * TOMBSTONE_TTL_MS).toISOString();
    await before.db.run("UPDATE audit_events SET created_at = ? WHERE app_id = ? AND event_type = 'app.deleted'", threeDaysAgo, old.id);
    await before.db.run("DELETE FROM audit_events WHERE app_id = ?", untraced.id);
    await before.db.exec("ALTER TABLE apps DROP COLUMN deleted_at");

    const upgraded = await task(NEW);
    const deletedAt = async (id: string) =>
      Number((await upgraded.db.get<{ deleted_at: number }>("SELECT deleted_at FROM apps WHERE id = ?", id))!.deleted_at);
    expect(Date.now() - (await deletedAt(recent.id))).toBeLessThan(60_000);
    expect(await deletedAt(old.id)).toBe(Date.parse(threeDaysAgo));
    expect(await deletedAt(untraced.id)).toBe(0);
    // The app deleted just before the upgrade keeps its tombstone; the old and the untraced ones don't.
    expect((await upgraded.dataplane.snapshot(ENV)).deleted_routes).toEqual({ [recent.id]: recent.route_version + 1 });

    // Idempotent: a later start changes nothing already dated.
    const recentAt = await deletedAt(recent.id);
    await upgraded.db.run("UPDATE audit_events SET created_at = ? WHERE app_id = ?", threeDaysAgo, recent.id);
    await task(NEW);
    expect(await deletedAt(recent.id)).toBe(recentAt);
  });

  test("upgrading: apps from before hostname claims are numbered, in creation order; later claims go above them", async () => {
    const task = sqliteTasks();
    const before = await task(NEW);
    const alice = await before.users.upsert("alice@acme.com");
    const { app: first } = await before.apps.createOrGet(alice, "first");
    const { app: second } = await before.apps.createOrGet(alice, "second");
    // Created a moment apart (the same millisecond would order them by id).
    await before.db.run("UPDATE apps SET created_at = '2030-01-01T00:00:00.000Z' WHERE id = ?", first.id);
    await before.db.run("UPDATE apps SET created_at = '2030-01-02T00:00:00.000Z' WHERE id = ?", second.id);
    // As the previous release left it: no host_claim column.
    await before.db.exec("DROP INDEX apps_host_claim_idx");
    await before.db.exec("ALTER TABLE apps DROP COLUMN host_claim");

    const upgraded = await task(NEW);
    const claim = async (id: string) => (await upgraded.apps.getById(id))!.host_claim;
    const [a, b] = [await claim(first.id), await claim(second.id)];
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    // Idempotent: a later start renumbers nothing.
    await task(NEW);
    expect([await claim(first.id), await claim(second.id)]).toEqual([a, b]);
    // An app an older task created meanwhile (0) is numbered above them at the next start.
    await upgraded.db.run("UPDATE apps SET host_claim = 0 WHERE id = ?", first.id);
    await task(NEW);
    expect(await claim(first.id)).toBeGreaterThan(b);
    const { app: third } = await upgraded.apps.createOrGet(alice, "third");
    expect(third.host_claim).toBeGreaterThan(await claim(first.id));
    expect(upgraded.dataplane.routeRecord(third).host_claim).toBe(third.host_claim);
  });

  test("deleting and restoring an app are new route versions (the IAPs' tombstones)", async () => {
    const store = await sqliteTasks()(NEW);
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "preview");
    const deleted = (await store.apps.delete(app.id, alice))!;
    expect(deleted.route_version).toBe(app.route_version + 1);
    expect((await store.dataplane.snapshot(ENV)).deleted_routes).toEqual({ [app.id]: deleted.route_version });
    expect((await store.apps.delete(app.id, alice))!.route_version).toBe(deleted.route_version); // already deleted
    // A delete claims nothing; a restore takes the hostname again, above every claim so far (#67).
    expect(deleted.host_claim).toBe(app.host_claim);
    const { app: later } = await store.apps.createOrGet(alice, "later");
    const restored = await store.apps.setState(app.id, "active");
    expect(restored.route_version).toBe(deleted.route_version + 1);
    expect(restored.host_claim).toBeGreaterThan(later.host_claim);
    const quarantined = await store.apps.setState(app.id, "quarantined");
    expect(quarantined.route_version).toBe(restored.route_version);
    expect(quarantined.host_claim).toBe(restored.host_claim);
    expect((await store.dataplane.snapshot(ENV)).deleted_routes).toEqual({});

    // Tombstones are bounded: apps deleted more than TOMBSTONE_TTL_MS ago (or before deletes were timed) drop out.
    await store.apps.delete(app.id, alice);
    expect(Object.keys((await store.dataplane.snapshot(ENV)).deleted_routes ?? {})).toEqual([app.id]);
    await store.db.run("UPDATE apps SET deleted_at = ? WHERE id = ?", Date.now() - TOMBSTONE_TTL_MS - 1, app.id);
    expect((await store.dataplane.snapshot(ENV)).deleted_routes).toEqual({});
    await store.db.run("UPDATE apps SET deleted_at = 0 WHERE id = ?", app.id);
    expect((await store.dataplane.snapshot(ENV)).deleted_routes).toEqual({});
    // Deleting it again keeps its first delete's time.
    const { app: other } = await store.apps.createOrGet(alice, "other");
    await store.apps.delete(other.id, alice);
    const at = (await store.db.get<{ deleted_at: number }>("SELECT deleted_at FROM apps WHERE id = ?", other.id))!;
    await store.apps.delete(other.id, alice);
    expect(await store.db.get("SELECT deleted_at FROM apps WHERE id = ?", other.id)).toEqual(at);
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

  test("the data plane manages the certificate and record only with AppHostedZoneId; the old default stays while set", async () => {
    const template = await read("infra/byoc/cloudformation/easier-dataplane.yaml");
    expect(template).toContain('  AppHostedZoneId:\n    Type: String\n    Default: ""\n');
    expect(template).toContain(
      '  ManagedAppDomain: !And\n    - !Condition DeployIapService\n    - !Not [!Equals [!Ref AppHostedZoneId, ""]]\n',
    );
    expect(template).toContain(
      "        - CertificateArn: !If [AppCertificateIsDefault, !Ref AppCertificate, !Ref CertificateArn]\n",
    );
    // Adding the new domain never changes the listener's default while CertificateArn is set: the new certificate is
    // attached beside it (SNI), so there is no update order in which the old domain lacks its certificate.
    expect(template).toContain(
      '  AppCertificateIsDefault: !And\n    - !Condition ManagedAppDomain\n    - !Equals [!Ref CertificateArn, ""]\n',
    );
    expect(template).toContain(
      "      ListenerArn: !Ref IapHttpsListener\n      Certificates:\n        - CertificateArn: !Ref AppCertificate\n",
    );
    for (const [resource, condition] of [
      ["AppCertificate", "ManagedAppDomain"],
      ["AppWildcardRecord", "ManagedAppDomain"],
      ["AppCertificateOnListener", "AppCertificateBesideDefault"],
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
    // More apps than the free plan allows.
    await writer.quotas.setPlan(alice.id, "internal", "ops@easier.test", "test");
    const { app: tool } = await writer.apps.createOrGet(alice, "tool");

    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 12; i++) writes.push(writer.apps.createOrGet(alice, `app-${i}`));
    writes.push(writer.apps.rename(tool.id, "tool-2", alice));
    const [move] = await Promise.all([operator.apps.moveAppDomain(ENV, NEW, OPERATOR, { apply: true }), ...writes]);
    expect(move.applied).toBe(true);
    const rows = await hostnames(writer);
    expect(rows).toHaveLength(13);
    for (const row of rows) expect(row).toEndWith(`.${NEW}`);
    // The seeded domain is never overwritten by a configured one. (Each store holds a pool: close the done ones.)
    for (const s of stores.splice(0)) await (s.db as PostgresAdapter).close();
    expect(await (await open(OLD)).apps.appDomainFor(ENV)).toBe(NEW);
    for (const s of stores.splice(0)) await (s.db as PostgresAdapter).close();

    // Status and dry run on the read-only connection (a READ ONLY transaction).
    const ro = openReadOnly({ databaseUrl, dbPath: "" });
    try {
      const args = { envId: ENV, operator: OPERATOR, apply: false, renameInvalid: false };
      expect((await ro.read((q) => appDomainReadOnly(q, ro.kind, args, ENV))).message).toBe(
        `environment ${ENV}: apps are on ${NEW} (stored)`,
      );
      const dry = await ro.read((q) => appDomainReadOnly(q, ro.kind, { ...args, to: OLD }, ENV));
      expect(dry.message).toContain("13 app(s) would move:");
    } finally {
      await ro.close();
    }
  });
});
