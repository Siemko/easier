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

/** A server app with a published version, a container app with its service, and apps with nothing to tag yet. */
async function seed(store: ControlPlaneStore) {
  const alice = await store.users.upsert("alice@acme.com");
  const bob = await store.users.upsert("bob@acme.com");
  const app = async (
    owner: UserRecord,
    slug: string,
    tier: string,
    extra: { lambdaArn?: string; service?: string; ap?: string; state?: string; env?: string } = {},
  ) => {
    const { app } = await store.apps.createOrGet(owner, slug);
    await store.db.run(
      "UPDATE apps SET runtime_tier = ?, lambda_arn = ?, state = ?, env_id = ? WHERE id = ?",
      tier,
      extra.lambdaArn ?? "",
      extra.state ?? "active",
      extra.env ?? "hosted-dev",
      app.id,
    );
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
  const server = await app(alice, "alice-api", "serverless", { lambdaArn: "arn:aws:lambda:eu-west-1:1:function:x:1" });
  const sqlite = await app(bob, "bob-db", "container", { service: "arn:svc", ap: "fsap-1" });
  await app(alice, "alice-new", "serverless"); // not deployed yet: no function
  await app(bob, "bob-starting", "container", { service: "" }); // service not created yet
  await app(alice, "alice-site", "static");
  await app(alice, "alice-gone", "serverless", { lambdaArn: "arn:f:1", state: "deleted" });
  await app(alice, "alice-elsewhere", "serverless", { lambdaArn: "arn:f:1", env: "other" });
  return { alice, bob, server, sqlite };
}

function tagger(store: ControlPlaneStore, aws: CostTagAws, clock: { now: number }, extra = {}) {
  return new CostTagger(store, aws, { envId: "hosted-dev" }, { now: () => clock.now, log: () => {}, ...extra });
}

async function checkBasics(store: ControlPlaneStore) {
  const { alice, bob, server, sqlite } = await seed(store);
  const clock = { now: 1_800_000_000_000 };
  const aws = new FakeCostTagAws();
  const t = tagger(store, aws, clock);

  expect(await t.pass()).toEqual({ tagged: [server.id, sqlite.id].sort(), failed: [] });
  const fn = `easier-hosted-dev-app-${server.short_id}`;
  const svc = `easier-hosted-dev-app-${sqlite.short_id}`;
  expect(aws.resources().sort()).toEqual(
    [
      `TagResource arn:lambda:${fn}`,
      `TagResource arn:logs:/easier/hosted-dev/apps/${server.id}`,
      `TagRole ${fn}`,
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

  test("a failure (AccessDenied before the IAM update) is retried with backoff, not every pass", async () => {
    const store = await open();
    const { server } = await seed(store);
    await store.db.run("UPDATE apps SET runtime_tier = 'static' WHERE id != ?", server.id);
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
    const { server, sqlite } = await seed(store);
    const clock = { now: 1_800_000_000_000 };
    const aws = new FakeCostTagAws();
    // Every write takes 40 s of the 60-s deadline: the second one is the last.
    aws.onSend = () => {
      clock.now += 40_000;
    };
    const t = tagger(store, aws, clock);
    const first = await t.pass();
    expect(first.failed).toEqual([server.id, sqlite.id].sort());
    expect(aws.writes).toHaveLength(4);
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
    expect([...ra.tagged, ...rb.tagged].sort()).toHaveLength(2);
    expect(new Set([...ra.tagged, ...rb.tagged]).size).toBe(2);
    expect(aws.writes).toHaveLength(7);
  });

  const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];
  test.skipIf(!databaseUrl)("the same on Postgres", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    await checkBasics(await open(databaseUrl));
  });
});
