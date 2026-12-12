import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tagAppResourcesWith, type AwsApi } from "@easier/aws-reconciler";
import { CostTagger, type CostTagAws } from "./cost-tagger.ts";
import type { PostgresAdapter } from "./db/adapter.ts";
import { ControlPlaneStore, type UserRecord } from "./store/index.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

const MINUTE = 60_000;

/**
 * The real tagging loop (tagAppResourcesWith) over one recording client, with ARNs built like createCostTagAws.
 * `onSend` runs inside each write (e.g. to move the clock, fail, or hang until aborted).
 */
class FakeCostTagAws implements CostTagAws {
  readonly writes: string[] = [];
  onSend: ((what: string, signal?: AbortSignal) => Promise<void> | void) | null = null;
  private readonly client: AwsApi = {
    send: async (command: { constructor: { name: string }; input: Record<string, any> }, options) => {
      const what = `${command.constructor.name.replace(/Command$/, "")} ${
        command.input["Resource"] ?? command.input["resourceArn"] ?? command.input["RoleName"] ?? command.input["ResourceId"]
      } ${JSON.stringify(command.input["Tags"] ?? command.input["tags"])}`;
      await this.onSend?.(what, options?.abortSignal);
      this.writes.push(what);
    },
  };

  tag: CostTagAws["tag"] = ({ tags, targets, beforeMutation, abortSignal }) =>
    tagAppResourcesWith(
      { lambda: this.client, logs: this.client, iam: this.client, ecs: this.client, efs: this.client },
      {
        tags,
        ...(targets.functionName ? { lambdaFunctionArn: `arn:lambda:${targets.functionName}` } : {}),
        logGroupArn: `arn:logs:${targets.logGroupName}`,
        roleNames: targets.roleNames,
        ecsResourceArns: targets.serviceName ? [`arn:ecs:service/${targets.serviceName}`] : [],
        ...(targets.accessPointId ? { accessPointId: targets.accessPointId } : {}),
        beforeMutation,
        abortSignal,
      },
    );

  /** The resources written, without the tags. */
  resources(): string[] {
    return this.writes.map((w) => w.split(" ").slice(0, 2).join(" "));
  }
}

/** The easier:account value a write carried (as a tag map, or a Key/Value list). */
function account(write: string): string {
  const m = /"easier:account"(?::"([^"]+)"|,"Value":"([^"]+)")/.exec(write);
  if (!m) throw new Error(`no easier:account in ${write}`);
  return (m[1] ?? m[2])!;
}

async function open(databaseUrl?: string) {
  const dir = mkdtempSync(join(tmpdir(), "easier-cost-tags-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = await ControlPlaneStore.open({
    dbPath: ":memory:",
    databaseUrl,
    storageDir: dir,
    defaultEnvId: "hosted-dev",
  });
  if (databaseUrl) cleanups.unshift(() => (store.db as PostgresAdapter).close());
  return store;
}

/**
 * A server app with a published version, a container app with its service, a deleted app whose function remains, and
 * apps with nothing to tag yet. What exists is what the runtimes recorded (lambda_functions, container_services).
 */
async function seed(store: ControlPlaneStore) {
  const alice = await store.users.upsert("alice@acme.com");
  const bob = await store.users.upsert("bob@acme.com");
  const app = async (
    owner: UserRecord,
    slug: string,
    tier: string,
    extra: { fn?: boolean; service?: string; ap?: string; state?: string; env?: string } = {},
  ) => {
    const { app } = await store.apps.createOrGet(owner, slug);
    await store.db.run(
      "UPDATE apps SET runtime_tier = ?, lambda_arn = ?, state = ?, env_id = ? WHERE id = ?",
      tier,
      extra.fn ? "arn:aws:lambda:eu-west-1:1:function:x:1" : "",
      extra.state ?? "active",
      extra.env ?? "hosted-dev",
      app.id,
    );
    if (extra.fn) {
      await store.db.run("INSERT INTO lambda_functions (app_id, deployed_release_id) VALUES (?, 'rel_1')", app.id);
    }
    if (extra.service !== undefined) {
      await store.db.run(
        "INSERT INTO container_services (app_id, service_arn, access_point_id) VALUES (?, ?, ?)",
        app.id,
        extra.service,
        extra.ap ?? "",
      );
    }
    return app;
  };
  const server = await app(alice, "alice-api", "serverless", { fn: true });
  const sqlite = await app(bob, "bob-db", "container", { service: "arn:svc", ap: "fsap-1" });
  await app(alice, "alice-new", "serverless"); // not deployed yet: no function
  await app(bob, "bob-starting", "container", { service: "" }); // service not created yet
  await app(alice, "alice-site", "static");
  // Deleted, but its function, role and log group remain (and the log group still costs): still attributed.
  const gone = await app(alice, "alice-gone", "serverless", { fn: true, state: "deleted" });
  await app(alice, "alice-elsewhere", "serverless", { fn: true, env: "other" });
  return { alice, bob, server, sqlite, gone };
}

function tagger(store: ControlPlaneStore, aws: CostTagAws, clock: { now: number }, extra = {}) {
  return new CostTagger(store, aws, { envId: "hosted-dev" }, { now: () => clock.now, log: () => {}, ...extra });
}

async function checkBasics(store: ControlPlaneStore) {
  const { alice, bob, server, sqlite, gone } = await seed(store);
  const clock = { now: 1_800_000_000_000 };
  const aws = new FakeCostTagAws();
  const t = tagger(store, aws, clock);

  expect(await t.pass()).toEqual({ tagged: [server.id, sqlite.id, gone.id].sort(), failed: [] });
  const fn = `easier-hosted-dev-app-${server.short_id}`;
  const goneFn = `easier-hosted-dev-app-${gone.short_id}`;
  const svc = `easier-hosted-dev-app-${sqlite.short_id}`;
  expect(aws.resources().sort()).toEqual(
    [
      `TagResource arn:lambda:${fn}`,
      `TagResource arn:logs:/easier/hosted-dev/apps/${server.id}`,
      `TagRole ${fn}`,
      `TagResource arn:lambda:${goneFn}`,
      `TagResource arn:logs:/easier/hosted-dev/apps/${gone.id}`,
      `TagRole ${goneFn}`,
      `TagResource arn:logs:/easier/hosted-dev/apps/${sqlite.id}`,
      `TagRole ${svc}-ecs`,
      `TagResource arn:ecs:service/${svc}`,
      "TagResource fsap-1",
    ].sort(),
  );
  // The owner's user id, never the email.
  expect(aws.writes.find((w) => w.includes(`arn:lambda:${fn}`))).toContain(`"easier:account":"${alice.id}"`);
  expect(aws.writes.join("\n")).not.toContain("@acme.com");

  // Nothing changed: nothing to write (an instant rollback or a restart reusing a revision keeps the same targets).
  aws.writes.length = 0;
  expect(await t.pass()).toEqual({ tagged: [], failed: [] });
  expect(aws.writes).toEqual([]);

  // An owner change and a new access point are re-tagged at the next pass.
  await store.db.run("UPDATE apps SET owner_user_id = ? WHERE id = ?", bob.id, server.id);
  await store.db.run("UPDATE container_services SET access_point_id = 'fsap-2' WHERE app_id = ?", sqlite.id);
  expect((await t.pass()).tagged).toEqual([server.id, sqlite.id].sort());
  expect(aws.writes.find((w) => w.includes(`arn:lambda:${fn}`))).toContain(`"easier:account":"${bob.id}"`);
  expect(aws.resources()).toContain("TagResource fsap-2");
}

describe("CostTagger", () => {
  test("tags existing resources of deployed apps once, again only when tags or resources change", async () => {
    await checkBasics(await open());
  });

  test("resources stay tagged after a tier switch or a deletion; ones already gone (NotFound) count as done", async () => {
    const store = await open();
    const { server, sqlite, gone } = await seed(store);
    // The server app moved to a static release and the container app to Lambda: their function, role, log group,
    // service and access point remain (retained), so they still need their tags.
    await store.db.run("UPDATE apps SET runtime_tier = 'static' WHERE id = ?", server.id);
    await store.db.run("UPDATE apps SET runtime_tier = 'serverless', state = 'deleted' WHERE id = ?", sqlite.id);
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    const goneFn = `easier-hosted-dev-app-${gone.short_id}`;
    // The deleted app's function and role were removed by hand; its log group is still there.
    aws.onSend = (what) => {
      if (what.includes(`arn:lambda:${goneFn}`)) {
        throw Object.assign(new Error("Function not found"), { name: "ResourceNotFoundException" });
      }
      if (what.startsWith(`TagRole ${goneFn}`)) throw Object.assign(new Error("no role"), { name: "NoSuchEntity" });
    };
    const t = tagger(store, aws, clock);
    expect(await t.pass()).toEqual({ tagged: [server.id, sqlite.id, gone.id].sort(), failed: [] });
    expect(aws.resources()).toEqual(
      expect.arrayContaining([
        `TagResource arn:lambda:easier-hosted-dev-app-${server.short_id}`,
        `TagResource arn:ecs:service/easier-hosted-dev-app-${sqlite.short_id}`,
        "TagResource fsap-1",
        `TagResource arn:logs:/easier/hosted-dev/apps/${gone.id}`,
      ]),
    );
    // Done: not retried, nothing written on the next pass.
    aws.writes.length = 0;
    expect(await t.pass()).toEqual({ tagged: [], failed: [] });
    expect(aws.writes).toEqual([]);
  });

  test("a worker that read an app before another tagged it re-reads under its claim: no stale owner tag", async () => {
    const store = await open();
    const { alice, bob, server } = await seed(store);
    await store.db.run("DELETE FROM lambda_functions WHERE app_id != ?", server.id);
    await store.db.run("DELETE FROM container_services");
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    const fresh = tagger(store, aws, clock);
    let paused = false;
    // The older worker read the app (owner alice), then stalls before claiming it; meanwhile the owner changes and
    // another worker tags the app for bob.
    const older = tagger(store, aws, clock, {
      beforeClaim: async () => {
        if (paused) return;
        paused = true;
        await store.db.run("UPDATE apps SET owner_user_id = ? WHERE id = ?", bob.id, server.id);
        expect((await fresh.pass()).tagged).toEqual([server.id]);
      },
    });
    await older.pass();
    const accounts = aws.writes.map(account);
    expect(accounts.length).toBeGreaterThan(0);
    expect(new Set(accounts)).toEqual(new Set([bob.id]));
    expect(accounts).not.toContain(alice.id);
    const row = await store.db.get<{ signature: string }>("SELECT signature FROM cost_tags WHERE app_id = ?", server.id);
    expect(row!.signature).toContain(bob.id);
  });

  test("an owner change while the tags are written isn't recorded as done: the next pass writes the new owner", async () => {
    const store = await open();
    const { bob, server } = await seed(store);
    await store.db.run("DELETE FROM lambda_functions WHERE app_id != ?", server.id);
    await store.db.run("DELETE FROM container_services");
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    let changed = false;
    aws.onSend = async () => {
      if (changed) return;
      changed = true;
      await store.db.run("UPDATE apps SET owner_user_id = ? WHERE id = ?", bob.id, server.id);
    };
    const t = tagger(store, aws, clock);
    await t.pass();
    const row = await store.db.get<{ signature: string; retry_at: number }>(
      "SELECT signature, retry_at FROM cost_tags WHERE app_id = ?",
      server.id,
    );
    expect(row!.signature).toBe("");
    aws.writes.length = 0;
    expect((await t.pass()).tagged).toEqual([server.id]);
    expect(aws.writes.length).toBeGreaterThan(0);
    expect(aws.writes.map(account).every((a) => a === bob.id)).toBe(true);
  });

  test("a change that reverses while the tags are written (Alice → Bob → Alice) is written again, not skipped", async () => {
    const store = await open();
    const { alice, bob, server } = await seed(store);
    await store.db.run("DELETE FROM lambda_functions WHERE app_id != ?", server.id);
    await store.db.run("DELETE FROM container_services");
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    const t = tagger(store, aws, clock);
    expect((await t.pass()).tagged).toEqual([server.id]); // Alice's tags, recorded
    await store.db.run("UPDATE apps SET owner_user_id = ? WHERE id = ?", bob.id, server.id);
    let reverted = false;
    aws.onSend = async () => {
      if (reverted) return;
      reverted = true; // Bob's first write is out; the owner goes back to Alice before the rest
      await store.db.run("UPDATE apps SET owner_user_id = ? WHERE id = ?", alice.id, server.id);
    };
    aws.writes.length = 0;
    await t.pass();
    expect(aws.writes.map(account)).toContain(bob.id);
    // AWS may hold Bob's tags now: the next pass rewrites Alice's even though they are what was last recorded.
    aws.writes.length = 0;
    expect((await t.pass()).tagged).toEqual([server.id]);
    expect(aws.writes.length).toBeGreaterThan(0);
    expect(aws.writes.map(account).every((a) => a === alice.id)).toBe(true);
  });

  test("a worker that loses the database after its AWS writes leaves the app to be rewritten once its claim expires", async () => {
    const store = await open();
    const { alice, bob, server } = await seed(store);
    await store.db.run("DELETE FROM lambda_functions WHERE app_id != ?", server.id);
    await store.db.run("DELETE FROM container_services");
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    expect((await tagger(store, aws, clock).pass()).tagged).toEqual([server.id]); // Alice's tags, recorded
    await store.db.run("UPDATE apps SET owner_user_id = ? WHERE id = ?", bob.id, server.id);

    // AWS accepts Bob's tags; then the owner goes back to Alice and the worker's database connection drops before it
    // can record anything about its run.
    const run = store.db.run.bind(store.db);
    let disconnected = false;
    aws.onSend = async () => {
      if (disconnected) return;
      await store.db.run("UPDATE apps SET owner_user_id = ? WHERE id = ?", alice.id, server.id);
      disconnected = true;
    };
    store.db.run = async (sql: string, ...params: unknown[]) => {
      if (disconnected && sql.includes("cost_tags")) throw new Error("Connection terminated unexpectedly");
      return run(sql, ...params);
    };
    await expect(tagger(store, aws, clock).pass()).rejects.toThrow("Connection terminated");
    expect(aws.writes.map(account)).toContain(bob.id);
    store.db.run = run;

    // Another worker, once the dead one's claim expired: AWS may hold Bob's tags, so Alice's are written again.
    clock.now += 3 * MINUTE;
    aws.onSend = null;
    aws.writes.length = 0;
    expect((await tagger(store, aws, clock).pass()).tagged).toEqual([server.id]);
    expect(aws.writes.length).toBeGreaterThan(0);
    expect(aws.writes.map(account).every((a) => a === alice.id)).toBe(true);
  });

  test("a failed run may have written part of the tags: once the change reverses, it is written again", async () => {
    const store = await open();
    const { alice, bob, server } = await seed(store);
    await store.db.run("DELETE FROM lambda_functions WHERE app_id != ?", server.id);
    await store.db.run("DELETE FROM container_services");
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    const t = tagger(store, aws, clock);
    expect((await t.pass()).tagged).toEqual([server.id]); // Alice
    await store.db.run("UPDATE apps SET owner_user_id = ? WHERE id = ?", bob.id, server.id);
    aws.onSend = (what) => {
      if (what.startsWith("TagRole")) throw Object.assign(new Error("throttled"), { name: "ThrottlingException" });
    };
    expect((await t.pass()).failed).toEqual([server.id]); // the function and log group carry Bob now
    aws.onSend = null;
    await store.db.run("UPDATE apps SET owner_user_id = ? WHERE id = ?", alice.id, server.id);
    clock.now += 11 * MINUTE; // past the backoff
    aws.writes.length = 0;
    expect((await t.pass()).tagged).toEqual([server.id]);
    expect(aws.writes.map(account).every((a) => a === alice.id)).toBe(true);
  });

  test("a missing resource is rechecked after a rollout (it may be recreated) and after 24 hours", async () => {
    const store = await open();
    const { server, sqlite } = await seed(store);
    await store.db.run("DELETE FROM lambda_functions WHERE app_id != ?", server.id);
    await store.db.run("DELETE FROM container_services WHERE app_id != ?", sqlite.id);
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    const serverLogs = `arn:logs:/easier/hosted-dev/apps/${server.id}`;
    const sqliteLogs = `arn:logs:/easier/hosted-dev/apps/${sqlite.id}`;
    let logGroupsExist = false;
    aws.onSend = (what) => {
      if (!logGroupsExist && (what.includes(serverLogs) || what.includes(sqliteLogs))) {
        throw Object.assign(new Error("The specified log group does not exist."), { name: "ResourceNotFoundException" });
      }
    };
    const t = tagger(store, aws, clock);
    expect(await t.pass()).toEqual({ tagged: [server.id, sqlite.id].sort(), failed: [] });
    aws.writes.length = 0;
    expect(await t.pass()).toEqual({ tagged: [], failed: [] });
    expect(aws.writes).toEqual([]);

    // A Lambda release and a container op recreate the log groups under the same names.
    logGroupsExist = true;
    await store.db.run("UPDATE lambda_functions SET deployed_release_id = 'rel_2' WHERE app_id = ?", server.id);
    await store.db.run("UPDATE container_services SET serving_task_def_id = 'td_2' WHERE app_id = ?", sqlite.id);
    expect((await t.pass()).tagged).toEqual([server.id, sqlite.id].sort());
    expect(aws.resources()).toEqual(expect.arrayContaining([`TagResource ${serverLogs}`, `TagResource ${sqliteLogs}`]));

    // Recreated outside a rollout: found at the daily recheck of a record that had missing targets.
    logGroupsExist = false;
    await store.db.run("UPDATE lambda_functions SET deployed_release_id = 'rel_3' WHERE app_id = ?", server.id);
    expect((await t.pass()).tagged).toEqual([server.id]);
    logGroupsExist = true;
    aws.writes.length = 0;
    clock.now += 23 * 60 * MINUTE;
    expect((await t.pass()).tagged).toEqual([]);
    clock.now += 2 * 60 * MINUTE;
    expect((await t.pass()).tagged).toEqual([server.id]);
    expect(aws.resources()).toContain(`TagResource ${serverLogs}`);
    // Found and tagged: no more daily rechecks.
    aws.writes.length = 0;
    clock.now += 25 * 60 * MINUTE;
    expect(await t.pass()).toEqual({ tagged: [], failed: [] });
    expect(aws.writes).toEqual([]);
  });

  test("a failure (AccessDenied before the IAM update) is retried with backoff, not every pass", async () => {
    const store = await open();
    const { server } = await seed(store);
    // Only the server app has resources.
    await store.db.run("DELETE FROM lambda_functions WHERE app_id != ?", server.id);
    await store.db.run("DELETE FROM container_services");
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    const lines: string[] = [];
    const t = tagger(store, aws, clock, { log: (l: string) => lines.push(l) });
    aws.onSend = (what) => {
      if (what.startsWith("TagRole")) throw Object.assign(new Error("not authorized"), { name: "AccessDenied" });
    };
    expect(await t.pass()).toEqual({ tagged: [], failed: [server.id] });
    expect(lines[0]).toContain("AccessDenied: not authorized");
    const row = await store.db.get<Record<string, unknown>>("SELECT * FROM cost_tags WHERE app_id = ?", server.id);
    expect([Number(row!["attempts"]), row!["signature"], Number(row!["claimed_until"])]).toEqual([1, "", 0]);

    clock.now += 5 * MINUTE;
    aws.writes.length = 0;
    expect(await t.pass()).toEqual({ tagged: [], failed: [] });
    expect(aws.writes).toEqual([]);

    aws.onSend = null;
    clock.now += 6 * MINUTE; // past the 10-minute backoff
    expect(await t.pass()).toEqual({ tagged: [server.id], failed: [] });
  });

  test("writes stop once the claim's deadline passed; a hung call is aborted at it; no write after stop()", async () => {
    const store = await open();
    const { server, sqlite, gone } = await seed(store);
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    // Every write takes 40 s of the 60-s deadline: the second one is the last.
    aws.onSend = () => {
      clock.now += 40_000;
    };
    const t = tagger(store, aws, clock);
    const first = await t.pass();
    expect(first.failed).toEqual([server.id, sqlite.id, gone.id].sort());
    expect(aws.writes).toHaveLength(6);
    const errors = await store.db.all<{ last_error: string }>("SELECT last_error FROM cost_tags ORDER BY app_id");
    for (const { last_error } of errors) expect(last_error).toContain("the claim's deadline passed");

    // A call that never answers is cut at the deadline (real time here: 50 ms).
    await store.db.run("UPDATE cost_tags SET retry_at = 0");
    const hung = new FakeCostTagAws();
    hung.onSend = (_what, signal) =>
      new Promise((_, reject) =>
        signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))),
      );
    const quick = tagger(store, hung, clock, { deadlineMs: 50, batch: 1 });
    const started = Date.now();
    expect((await quick.pass()).failed).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2_000);
    const row = await store.db.get<{ last_error: string }>(
      "SELECT last_error FROM cost_tags WHERE last_error LIKE '%AbortError%'",
    );
    expect(row?.last_error).toContain("stopped before");

    // stop() aborts the call in flight and nothing further is sent.
    await store.db.run("UPDATE cost_tags SET retry_at = 0");
    const stopped = new FakeCostTagAws();
    let inFlight!: () => void;
    const reached = new Promise<void>((r) => (inFlight = r));
    stopped.onSend = (_what, signal) => {
      inFlight();
      return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    const loop = tagger(store, stopped, clock);
    const pass = loop.pass();
    await reached;
    await loop.stop();
    expect((await pass).tagged).toEqual([]);
    expect(stopped.writes).toEqual([]);
  });

  test("two control-plane tasks never tag the same app at once (claims)", async () => {
    const store = await open();
    await seed(store);
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    aws.onSend = () => Bun.sleep(5);
    const [a, b] = [tagger(store, aws, clock), tagger(store, aws, clock)];
    const [ra, rb] = await Promise.all([a.pass(), b.pass()]);
    expect([...ra.tagged, ...rb.tagged].sort()).toHaveLength(3);
    expect(new Set([...ra.tagged, ...rb.tagged]).size).toBe(3);
    expect(aws.writes).toHaveLength(10);
  });

  const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];
  test.skipIf(!databaseUrl)("the same on Postgres", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    await checkBasics(await open(databaseUrl));
  });
});
