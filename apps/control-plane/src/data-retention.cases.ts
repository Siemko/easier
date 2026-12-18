/**
 * Data retention (docs/operations/data-retention.md): audit events expire after a year, and a deleted app's runtime data
 * is purged 30 days after its deletion. Cases shared by the SQLite (data-retention.test.ts) and Postgres
 * (data-retention.pg.test.ts) suites.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PurgeStep } from "@easier/aws-reconciler";
import { AppPurger, PURGE_GRACE_MS, type AppPurgeAws, type AppPurgeEnv } from "./app-purge.ts";
import { AUDIT_RETENTION_DAYS, AuditRetention } from "./audit-retention.ts";
import type { AppRecord, ControlPlaneStore, UserRecord } from "./store/index.ts";

const DAY = 24 * 60 * 60 * 1000;

/** Records the steps asked of AWS; `fail` makes a step throw (once, by default). */
export class FakePurgeAws implements AppPurgeAws {
  readonly calls: { readonly appId: string; readonly step: PurgeStep }[] = [];
  fail: ((step: PurgeStep) => Error | null) | null = null;
  /** Runs during a step, before it answers (what else happens while AWS is busy: another task, the clock). */
  during: ((step: PurgeStep) => Promise<void>) | null = null;

  async purge(appId: string, step: PurgeStep): Promise<void> {
    this.calls.push({ appId, step });
    await this.during?.(step);
    const err = this.fail?.(step);
    if (err) throw err;
  }

  of(appId: string): PurgeStep[] {
    return this.calls.filter((c) => c.appId === appId).map((c) => c.step);
  }
}

const ENV: AppPurgeEnv = {
  envId: "test",
  runtime: true,
  dataBucket: "easier-test-data",
  ecrRepository: "easier-test/apps",
  container: {
    cluster: "easier-test",
    fileSystemId: "fs-1",
    subnets: ["subnet-1"],
    securityGroups: ["sg-1"],
    executionRoleArn: "arn:aws:iam::123456789012:role/EasierAppTaskExecRole-test",
    accountId: "123456789012",
    wipeImage: "public.ecr.aws/docker/library/busybox:1.37.0",
    namespaceId: "ns-1",
  },
};

export function dataRetentionCases(label: string, open: () => ControlPlaneStore): void {
  let n = 0;
  const unique = (name: string) => `${name}-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}`;

  // ---------------------------------------------------------------------------------------------------------------
  // Audit retention

  /** One event row, created at `at` (epoch ms), for `appId` (not necessarily an app: `account:` and `env:` ids too). */
  const event = async (store: ControlPlaneStore, appId: string, at: number, type = "app.share.updated") => {
    const id = `aud_${unique("e")}`;
    await store.db.run(
      `INSERT INTO audit_events (id, app_id, actor_email, actor_type, event_type, message, metadata_json, created_at)
       VALUES (?, ?, 'someone@acme.com', 'human', ?, 'm', '{}', ?)`,
      id,
      appId,
      type,
      new Date(at).toISOString(),
    );
    return id;
  };
  const exists = async (store: ControlPlaneStore, id: string) =>
    (await store.db.get("SELECT 1 AS x FROM audit_events WHERE id = ?", id)) !== null;

  // The cases that count what a pass deleted live in years before every other case's: what the others left in the shared
  // table is younger than their cutoff, so it never counts in the totals.
  const yearOf = (y: number) => Date.UTC(y, 5, 1);

  test("audit events older than 365 days are deleted; the boundary is exact and nothing younger goes", async () => {
    const store = open();
    const now = yearOf(1982);
    const cutoff = now - AUDIT_RETENTION_DAYS * DAY;
    const app = `account:${unique("u")}`;
    const old = await event(store, app, cutoff - 1);
    const atBoundary = await event(store, app, cutoff);
    const young = await event(store, app, cutoff + 1);
    const recent = await event(store, app, now - DAY);

    const res = await new AuditRetention(store.db, { now: () => now, log: () => {} }).prune();
    expect(res).toEqual({ deleted: 1, more: false });
    expect(await exists(store, old)).toBe(false);
    expect(await exists(store, atBoundary)).toBe(true);
    expect(await exists(store, young)).toBe(true);
    expect(await exists(store, recent)).toBe(true);
  });

  test("the default is a year; account, environment and app events all expire; the logs API keeps serving the young ones", async () => {
    const store = open();
    expect(AUDIT_RETENTION_DAYS).toBe(365);
    const now = yearOf(1991);
    const owner = await store.users.upsert(`${unique("owner")}@acme.com`);
    const { app } = await store.apps.createOrGet(owner, unique("logs"));
    const gone = [await event(store, `account:${owner.id}`, now - 400 * DAY), await event(store, `env:${unique("env")}`, now - 366 * DAY)];
    const oldApp = await event(store, app.id, now - 500 * DAY, "app.deployed");
    const keptApp = await event(store, app.id, now - 100 * DAY, "app.deployed");
    await new AuditRetention(store.db, { now: () => now, log: () => {} }).prune();
    for (const id of [...gone, oldApp]) expect(await exists(store, id)).toBe(false);
    expect(await exists(store, keptApp)).toBe(true);
    // The app's own `app.created` event (written now) is still listed.
    expect((await store.audit.listAppLogs(app.id)).map((e) => e.event_type)).toContain("app.created");
  });

  test("a big backlog is deleted in batches over several passes, oldest first", async () => {
    const store = open();
    const now = yearOf(1980);
    const app = `account:${unique("u")}`;
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push(await event(store, app, now - 500 * DAY + i * 1000));
    const retention = new AuditRetention(store.db, { now: () => now, batch: 10, maxBatches: 2, log: () => {} });
    expect(await retention.prune()).toEqual({ deleted: 20, more: true });
    // Oldest first: the five newest of the 25 are what's left.
    for (const id of ids.slice(0, 20)) expect(await exists(store, id)).toBe(false);
    for (const id of ids.slice(20)) expect(await exists(store, id)).toBe(true);
    expect(await retention.prune()).toEqual({ deleted: 5, more: false });
    expect(await retention.prune()).toEqual({ deleted: 0, more: false });
  });

  test("retention can be turned off, and events of an app under review are kept until it is released", async () => {
    const store = open();
    const now = yearOf(1993);
    const old = now - 400 * DAY;
    const owner = await store.users.upsert(`${unique("owner")}@acme.com`);
    const held = (await store.apps.createOrGet(owner, unique("held"))).app;
    const flagged = (await store.apps.createOrGet(owner, unique("flagged"))).app;
    const reported = (await store.apps.createOrGet(owner, unique("reported"))).app;
    const free = (await store.apps.createOrGet(owner, unique("free"))).app;
    await store.db.run("UPDATE apps SET operator_quarantined = 1 WHERE id = ?", held.id);
    await store.db.run("UPDATE apps SET content_flagged_at = ? WHERE id = ?", now, flagged.id);
    await store.db.run(
      `INSERT INTO abuse_reports (id, app_id, app_slug, reporter_email, reason, details, status, created_at)
       VALUES (?, ?, ?, 'r@acme.com', 'phishing', 'd', 'open', ?)`,
      unique("rep"),
      reported.id,
      reported.slug,
      new Date(now).toISOString(),
    );
    const ids = {
      held: await event(store, held.id, old),
      flagged: await event(store, flagged.id, old),
      reported: await event(store, reported.id, old),
      free: await event(store, free.id, old),
    };
    expect(await new AuditRetention(store.db, { retentionDays: 0, now: () => now, log: () => {} }).prune()).toEqual({ deleted: 0, more: false });
    for (const id of Object.values(ids)) expect(await exists(store, id)).toBe(true);

    await new AuditRetention(store.db, { now: () => now, log: () => {} }).prune();
    expect(await exists(store, ids.free)).toBe(false);
    expect(await exists(store, ids.held)).toBe(true);
    expect(await exists(store, ids.flagged)).toBe(true);
    expect(await exists(store, ids.reported)).toBe(true);

    // Released: the next pass takes them.
    await store.db.run("UPDATE apps SET operator_quarantined = 0 WHERE id = ?", held.id);
    await new AuditRetention(store.db, { now: () => now, log: () => {} }).prune();
    expect(await exists(store, ids.held)).toBe(false);
    expect(await exists(store, ids.flagged)).toBe(true);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Purge of deleted apps

  const NOW = Date.UTC(2027, 2, 1);

  const setup = async () => {
    const store = open();
    const aws = new FakePurgeAws();
    const logs: string[] = [];
    let now = NOW;
    const purger = new AppPurger(store, {
      aws,
      env: ENV,
      now: () => now,
      log: (line) => logs.push(line),
      backoffMs: 10 * 60_000,
      leaseMs: 60_000,
    });
    const owner: UserRecord = await store.users.upsert(`${unique("owner")}@acme.com`);
    await store.quotas.setPlan(owner.id, "internal", "ops@easier.test", "test");
    const create = async (tier: "static" | "serverless" | "container" = "static") => {
      const { app } = await store.apps.createOrGet(owner, unique("purge"));
      await store.db.run("UPDATE apps SET runtime_tier = ? WHERE id = ?", tier, app.id);
      return (await store.apps.getById(app.id))!;
    };
    /** Deleted `ago` ms before NOW. */
    const del = async (app: AppRecord, ago: number) => {
      await store.apps.delete(app.id, owner);
      await store.db.run("UPDATE apps SET deleted_at = ? WHERE id = ?", NOW - ago, app.id);
      return (await store.apps.getById(app.id))!;
    };
    const lambdaRows = async (app: AppRecord) => {
      await store.lambdaFunctions.ensure(app.id);
    };
    const containerRows = async (app: AppRecord) => {
      await store.containerServices.ensure(app.id);
      await store.db.run(
        `UPDATE container_services SET access_point_id = 'fsap-1', service_arn = 'arn:svc',
           discovery_service_arn = 'arn:aws:servicediscovery:eu-west-1:123456789012:service/srv-1' WHERE app_id = ?`,
        app.id,
      );
      for (const rev of [1, 2]) {
        await store.db.run(
          `INSERT INTO container_task_defs (id, app_id, release_id, env_gen, shim_version, token, arn, created_at)
           VALUES (?, ?, 'rel', 1, '0.3.2', 't', ?, ?)`,
          unique("td"),
          app.id,
          `arn:aws:ecs:eu-west-1:123456789012:task-definition/easier-test-app-${app.short_id}:${rev}`,
          new Date(NOW).toISOString(),
        );
      }
    };
    return {
      store,
      aws,
      logs,
      purger,
      owner,
      create,
      del,
      lambdaRows,
      containerRows,
      at: (t: number) => (now = t),
      now: () => now,
    };
  };

  test("an app is selected once its deletion is 30 days old, not a moment before; live and undated ones never", async () => {
    const { store, purger, create, del } = await setup();
    expect(PURGE_GRACE_MS).toBe(30 * DAY);
    const live = await create();
    const justDeleted = await del(await create(), 0);
    const almost = await del(await create(), PURGE_GRACE_MS - 1);
    const due = await del(await create(), PURGE_GRACE_MS);
    const old = await del(await create(), 90 * DAY);
    // Deleted before deletion times were recorded: its age is unknown.
    const undated = await del(await create(), PURGE_GRACE_MS + DAY);
    await store.db.run("UPDATE apps SET deleted_at = 0 WHERE id = ?", undated.id);

    const found = await purger.candidates(NOW);
    expect(found).toContain(due.id);
    expect(found).toContain(old.id);
    for (const app of [live, justDeleted, almost, undated]) expect(found).not.toContain(app.id);
    // The one deleted longest ago comes first.
    expect(found.indexOf(old.id)).toBeLessThan(found.indexOf(due.id));
  });

  test("a deleted app restored within the grace period is never purged; one that comes back loses nothing", async () => {
    const { store, aws, purger, owner, create, del, at } = await setup();
    const app = await del(await create(), PURGE_GRACE_MS - DAY);
    mkdirSync(join(store.storageDir, "apps", app.id, "data"), { recursive: true });
    writeFileSync(join(store.storageDir, "apps", app.id, "data", "app.db"), "data");
    // 29 days in: not due. A reopened PR restores it (setState is what the claim calls) ...
    expect(await purger.candidates(NOW)).not.toContain(app.id);
    await store.apps.setState(app.id, "active", owner.email, "git", store.db, ["deleted"]);
    // ... and 2 days later (the 30 days are over) it is live: not selected, and a direct purge refuses it.
    expect(await purger.candidates(NOW + 2 * DAY)).not.toContain(app.id);
    at(NOW + 2 * DAY);
    expect(await purger.purgeApp(app.id)).toBe("ineligible");
    expect(aws.of(app.id)).toEqual([]);
    expect(existsSync(join(store.storageDir, "apps", app.id, "data", "app.db"))).toBe(true);
    expect((await store.apps.getById(app.id))!).toMatchObject({ state: "active", purge_started_at: 0, purged_at: 0 });
  });

  test("a purge removes a Lambda app's function, role, log group, images and files, then marks it purged and audits it", async () => {
    const { store, aws, purger, owner, create, del, lambdaRows, at } = await setup();
    const app = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(app);
    const release = await store.releases.create(app, owner, { "index.js": new Uint8Array(8).fill(65) }, { actorType: "human" });
    await store.db.run("UPDATE releases SET runtime_tier = 'serverless' WHERE id = ?", release.id);
    const dir = join(store.storageDir, "apps", app.id);
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "app.db"), "data");
    writeFileSync(join(dir, "secrets.json"), "{}");

    expect(await purger.purgeApp(app.id)).toBe("purged");
    const name = `easier-test-app-${app.short_id}`;
    expect(aws.of(app.id)).toEqual([
      { kind: "lambda-function", functionName: name },
      { kind: "role", roleName: name, policyNames: ["easier-app-logs"] },
      { kind: "log-group", logGroupName: `/easier/test/apps/${app.id}` },
      { kind: "images", repositoryName: "easier-test/apps", tags: [`${app.id}-${release.id}`], tagPrefix: `${app.id}-` },
      { kind: "objects", bucketName: "easier-test-data", prefix: `apps/${app.id}/` },
      { kind: "objects", bucketName: "easier-test-data", prefix: `control/apps/${app.id}/` },
    ]);
    expect(existsSync(dir)).toBe(false);
    const after = (await store.apps.getById(app.id))!;
    expect(after.state).toBe("deleted");
    expect(after.purged_at).toBe(NOW);
    expect(after.purge_started_at).toBe(NOW);
    const audit = (await store.audit.listAppLogs(app.id)).find((e) => e.event_type === "app.purged")!;
    expect(audit.message).toContain(after.slug);
    expect(JSON.parse(audit.metadata_json).steps).toContain("lambda-function");
    expect(await store.db.get("SELECT 1 AS x FROM app_purges WHERE app_id = ?", app.id)).toBeNull();

    // Idempotent: purged apps are never selected or purged again.
    at(NOW + DAY);
    expect(await purger.candidates(NOW + DAY)).not.toContain(app.id);
    expect(await purger.purgeApp(app.id)).toBe("ineligible");
    expect(aws.of(app.id)).toHaveLength(6);
  });

  test("the images step also covers an app with no recorded release: an orphaned build's image is found by the app's tag prefix", async () => {
    const { aws, purger, create, del, lambdaRows } = await setup();
    const app = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(app);
    expect(await purger.purgeApp(app.id)).toBe("purged");
    expect(aws.of(app.id).find((s) => s.kind === "images")).toEqual({
      kind: "images",
      repositoryName: "easier-test/apps",
      tags: [],
      tagPrefix: `${app.id}-`,
    });
  });

  test("a container app's service goes first, its data is wiped before its access point is deleted, the log group last", async () => {
    const { store, aws, purger, create, del, containerRows } = await setup();
    const app = await del(await create("container"), 40 * DAY);
    await containerRows(app);
    expect(await purger.purgeApp(app.id)).toBe("purged");
    const name = `easier-test-app-${app.short_id}`;
    const steps = aws.of(app.id);
    expect(steps.map((s) => s.kind)).toEqual([
      "ecs-service",
      "wipe-access-point",
      "access-point",
      "discovery-service",
      "task-definitions",
      "role",
      "log-group",
      "images",
      "objects",
      "objects",
    ]);
    expect(steps[0]).toEqual({ kind: "ecs-service", cluster: "easier-test", serviceName: name });
    expect(steps[1]).toMatchObject({
      kind: "wipe-access-point",
      appId: app.id,
      family: `${name}-wipe`,
      fileSystemId: "fs-1",
      accessPointId: "fsap-1",
      taskRoleArn: `arn:aws:iam::123456789012:role/${name}-ecs`,
      image: "public.ecr.aws/docker/library/busybox:1.37.0",
    });
    expect(steps[1]).toMatchObject({ timeoutMs: 30 * 60_000 });
    expect(steps[2]).toEqual({ kind: "access-point", accessPointId: "fsap-1" });
    // Only the environment's own Cloud Map namespace may hold the service it deletes.
    expect(steps[3]).toMatchObject({ kind: "discovery-service", namespaceId: "ns-1" });
    expect(steps[4]).toMatchObject({ kind: "task-definitions" });
    // The families are listed in ECS at that step (not the recorded revisions): the app's and its wipe task's.
    expect(steps[4]).toEqual({ kind: "task-definitions", families: [name, `${name}-wipe`] });
    expect(steps[5]).toEqual({ kind: "role", roleName: `${name}-ecs`, policyNames: ["easier-app-efs"] });
    expect((await store.apps.getById(app.id))!.purged_at).toBe(NOW);
  });

  test("a failed step (AccessDenied) leaves the app unpurged and unrestorable, backs off, and the retry resumes after the steps done", async () => {
    const { store, aws, logs, purger, owner, create, del, lambdaRows, at } = await setup();
    const app = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(app);
    const denied = Object.assign(new Error("AccessDenied: not authorized to perform: iam:DeleteRole"), { code: "AccessDenied" });
    aws.fail = (step) => (step.kind === "role" ? denied : null);

    expect(await purger.purgeApp(app.id)).toBe("failed");
    expect(aws.of(app.id).map((s) => s.kind)).toEqual(["lambda-function", "role"]);
    expect((await store.apps.getById(app.id))!).toMatchObject({ purged_at: 0, purge_started_at: NOW });
    const row = (await store.db.get<{ attempts: number; retry_at: number; last_error: string; done_json: string }>(
      "SELECT * FROM app_purges WHERE app_id = ?",
      app.id,
    ))!;
    expect(Number(row.attempts)).toBe(1);
    expect(Number(row.retry_at)).toBe(NOW + 10 * 60_000);
    expect(row.last_error).toContain("iam:DeleteRole");
    expect(JSON.parse(row.done_json)).toEqual(["lambda-function"]);
    // Said clearly, with what to do about it; and audited.
    expect(logs.join("\n")).toContain("apply the data plane's AppDataPurge change set");
    expect((await store.audit.listAppLogs(app.id)).map((e) => e.event_type)).toContain("app.purge.failed");

    // No longer restorable: a restore path refuses it, as it would a deleted app.
    await expect(store.apps.setState(app.id, "active", owner.email, "git", store.db, ["deleted"])).rejects.toMatchObject({ status: 404 });
    expect((await store.apps.getById(app.id))!.state).toBe("deleted");

    // In backoff: not selected, not purged, nothing asked of AWS.
    at(NOW + 5 * 60_000);
    expect(await purger.candidates(NOW + 5 * 60_000)).not.toContain(app.id);
    expect(await purger.purgeApp(app.id)).toBe("busy");
    expect(aws.of(app.id)).toHaveLength(2);

    // Past the backoff, with the permission in: resumes at the role, the function isn't deleted again.
    const later = NOW + 10 * 60_000;
    at(later);
    aws.fail = null;
    expect(await purger.candidates(later)).toContain(app.id);
    expect(await purger.purgeApp(app.id)).toBe("purged");
    expect(aws.of(app.id).map((s) => s.kind)).toEqual(["lambda-function", "role", "role", "log-group", "images", "objects", "objects"]);
    expect((await store.apps.getById(app.id))!.purged_at).toBe(later);
  });

  test("the backoff doubles with each failure up to its cap, and the same error is audited once", async () => {
    const { store, aws, purger, create, del, lambdaRows, at } = await setup();
    const app = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(app);
    aws.fail = () => new Error("tasks are still stopping");
    let now = NOW;
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      at(now);
      expect(await purger.purgeApp(app.id)).toBe("failed");
      const row = (await store.db.get<{ retry_at: number }>("SELECT retry_at FROM app_purges WHERE app_id = ?", app.id))!;
      delays.push(Number(row.retry_at) - now);
      now = Number(row.retry_at);
    }
    expect(delays.map((d) => d / 60_000)).toEqual([10, 20, 40, 80, 160, 320]);
    const failures = (await store.audit.listAppLogs(app.id)).filter((e) => e.event_type === "app.purge.failed");
    expect(failures).toHaveLength(1);
  });

  test("one task purges an app at a time: a lease held by another task makes it busy until it runs out", async () => {
    const { store, aws, purger, create, del, lambdaRows, at } = await setup();
    const app = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(app);
    await store.db.run("INSERT INTO app_purges (app_id, lease_owner, lease_until) VALUES (?, 'other-task', ?)", app.id, NOW + 60_000);
    expect(await purger.candidates(NOW)).not.toContain(app.id);
    expect(await purger.purgeApp(app.id)).toBe("busy");
    expect(aws.of(app.id)).toEqual([]);
    // The other task died: its lease ran out, this one takes over.
    at(NOW + 60_001);
    expect(await purger.purgeApp(app.id)).toBe("purged");
  });

  test("apps held for review are not purged until released", async () => {
    const { store, purger, create, del } = await setup();
    const held = await del(await create(), 60 * DAY);
    const flagged = await del(await create(), 60 * DAY);
    const reported = await del(await create(), 60 * DAY);
    await store.db.run("UPDATE apps SET operator_quarantined = 1 WHERE id = ?", held.id);
    await store.db.run("UPDATE apps SET content_flagged_at = ? WHERE id = ?", NOW, flagged.id);
    await store.db.run(
      `INSERT INTO abuse_reports (id, app_id, app_slug, reporter_email, reason, details, status, created_at)
       VALUES (?, ?, ?, 'r@acme.com', 'phishing', 'd', 'open', ?)`,
      unique("rep"),
      reported.id,
      reported.slug,
      new Date(NOW).toISOString(),
    );
    const found = await purger.candidates(NOW);
    for (const app of [held, flagged, reported]) {
      expect(found).not.toContain(app.id);
      expect(await purger.purgeApp(app.id)).toBe("ineligible");
      expect((await store.apps.getById(app.id))!.purge_started_at).toBe(0);
    }
    await store.db.run("UPDATE apps SET operator_quarantined = 0 WHERE id = ?", held.id);
    expect(await purger.candidates(NOW)).toContain(held.id);
  });

  test("a hold put on an app whose purge began pauses it: nothing more is deleted, no failure is recorded, and it stays unrestorable until released", async () => {
    const { store, aws, logs, purger, owner, create, del, lambdaRows, at } = await setup();
    // Held before the next attempt: not selected, nothing asked of AWS, the purge that began is kept.
    const early = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(early);
    aws.fail = (step) => (step.kind === "role" ? new Error("IAM is busy") : null);
    expect(await purger.purgeApp(early.id)).toBe("failed");
    aws.fail = null;
    await store.db.run("UPDATE apps SET operator_quarantined = 1 WHERE id = ?", early.id);
    const retryAt = NOW + 10 * 60_000;
    at(retryAt);
    expect(await purger.candidates(retryAt)).not.toContain(early.id);
    expect(await purger.purgeApp(early.id)).toBe("ineligible");
    expect(aws.of(early.id).map((s) => s.kind)).toEqual(["lambda-function", "role"]);
    expect((await store.apps.getById(early.id))!).toMatchObject({ purge_started_at: NOW, purged_at: 0 });
    await expect(store.apps.setState(early.id, "active", owner.email, "git", store.db, ["deleted"])).rejects.toMatchObject({ status: 404 });
    // Released: it carries on after the step done.
    await store.db.run("UPDATE apps SET operator_quarantined = 0 WHERE id = ?", early.id);
    expect(await purger.candidates(retryAt)).toContain(early.id);
    expect(await purger.purgeApp(early.id)).toBe("purged");
    expect(aws.of(early.id).map((s) => s.kind)).toEqual(["lambda-function", "role", "role", "log-group", "images", "objects", "objects"]);

    // Held during an attempt (a content flag, an abuse report, an operator): it stops before the next step.
    at(NOW);
    const mid = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(mid);
    let held = false;
    aws.during = async (step) => {
      if (step.kind !== "role" || held) return;
      held = true;
      await store.db.run(
        `INSERT INTO abuse_reports (id, app_id, app_slug, reporter_email, reason, details, status, created_at)
         VALUES (?, ?, ?, 'r@acme.com', 'phishing', 'd', 'open', ?)`,
        unique("rep"),
        mid.id,
        mid.slug,
        new Date(NOW).toISOString(),
      );
    };
    expect(await purger.purgeApp(mid.id)).toBe("held");
    expect(aws.of(mid.id).map((s) => s.kind)).toEqual(["lambda-function", "role"]);
    const row = (await store.db.get<{ attempts: number; last_error: string; lease_until: number; done_json: string }>(
      "SELECT * FROM app_purges WHERE app_id = ?",
      mid.id,
    ))!;
    // A pause is not a failure: nothing recorded, no backoff, the lease let go, the steps done kept.
    expect(Number(row.attempts)).toBe(0);
    expect(row.last_error).toBe("");
    expect(Number(row.lease_until)).toBe(0);
    expect(JSON.parse(row.done_json)).toEqual(["lambda-function", "lambda-role"]);
    expect(await auditOf(store, mid.id, "app.purge.failed")).toHaveLength(0);
    expect(logs.join("\n")).toContain(`paused purging ${mid.slug}`);
    expect((await store.apps.getById(mid.id))!).toMatchObject({ purge_started_at: NOW, purged_at: 0 });
    expect(await purger.candidates(NOW)).not.toContain(mid.id);
    expect(await purger.purgeApp(mid.id)).toBe("ineligible");
    // Resolved: the rest is done, once.
    await store.db.run("UPDATE abuse_reports SET status = 'resolved' WHERE app_id = ?", mid.id);
    expect(await purger.purgeApp(mid.id)).toBe("purged");
    expect(aws.of(mid.id).map((s) => s.kind)).toEqual(["lambda-function", "role", "log-group", "images", "objects", "objects"]);
  });

  test("a deleted container app gives its capacity slot back once its service is gone, even under a maintenance hold", async () => {
    const { store, aws, purger, create, del, containerRows, at } = await setup();
    const reserved = async (id: string) =>
      Number((await store.db.get<{ r: number }>("SELECT capacity_reserved AS r FROM container_services WHERE app_id = ?", id))!.r);
    const app = await del(await create("container"), 40 * DAY);
    await containerRows(app);
    await store.db.run("UPDATE container_services SET capacity_reserved = 1, woken_anonymously = 1, maintenance_hold = 1 WHERE app_id = ?", app.id);
    // The service isn't confirmed gone yet: the slot is kept.
    aws.fail = (step) => (step.kind === "ecs-service" ? new Error("1 task(s) are still stopping") : null);
    expect(await purger.purgeApp(app.id)).toBe("failed");
    expect(await reserved(app.id)).toBe(1);
    aws.fail = null;
    at(NOW + 10 * 60_000);
    expect(await purger.purgeApp(app.id)).toBe("purged");
    expect(await store.db.get("SELECT capacity_reserved, woken_anonymously FROM container_services WHERE app_id = ?", app.id)).toEqual({
      capacity_reserved: 0,
      woken_anonymously: 0,
    });
    // Another app in the environment can reserve what it held.
    expect(await store.db.get("SELECT 1 AS x FROM container_services WHERE capacity_reserved = 1 AND app_id = ?", app.id)).toBeNull();
  });

  test("a container app is refused, not half purged, where the container runtime isn't configured", async () => {
    const { store, aws, logs, create, del, containerRows } = await setup();
    const purger = new AppPurger(store, { aws, env: { ...ENV, container: null }, now: () => NOW, log: (l) => logs.push(l) });
    const app = await del(await create("container"), 40 * DAY);
    await containerRows(app);
    expect(await purger.purgeApp(app.id)).toBe("failed");
    expect(aws.of(app.id)).toEqual([]);
    expect(logs.join("\n")).toContain("container runtime isn't configured");
    expect((await store.apps.getById(app.id))!.purged_at).toBe(0);
  });

  test("without AWS (the local runtime) the app's directory and database go, and the app is purged all the same", async () => {
    const { store, create, del } = await setup();
    const purger = new AppPurger(store, { aws: null, env: null, now: () => NOW, log: () => {} });
    const app = await del(await create("serverless"), 31 * DAY);
    const dir = join(store.storageDir, "apps", app.id);
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "app.db"), "sqlite");
    expect(await purger.purgeApp(app.id)).toBe("purged");
    expect(existsSync(dir)).toBe(false);
    expect((await store.apps.getById(app.id))!.purged_at).toBe(NOW);
  });

  test("a purged app can't be restored, and its PR's reopening starts a new preview instead", async () => {
    const { store, purger, owner, create, del } = await setup();
    const parent = await create();
    const key = { parentAppId: parent.id, repo: `github:${700_000 + n}`, prNumber: 1 };
    const opened = await store.prPreviews.record(key, owner, { action: "opened", at: 1_000 });
    const first = await store.prPreviews.claim(key, owner, unique("pr"), opened.generation);
    if (first.kind !== "ready") throw new Error(first.kind);
    await store.prPreviews.record(key, owner, { action: "closed", at: 2_000 });
    expect((await store.apps.getById(first.app.id))!.state).toBe("deleted");
    await store.db.run("UPDATE apps SET deleted_at = ? WHERE id = ?", NOW - 31 * DAY, first.app.id);
    // While it could still come back its name is held for it.
    expect(await store.apps.nameHold((await store.apps.getById(first.app.id))!)).toBe("preview");

    expect(await purger.purgeApp(first.app.id)).toBe("purged");
    const purged = (await store.apps.getById(first.app.id))!;
    expect(await store.apps.nameHold(purged)).toBeNull();

    const reopened = await store.prPreviews.record(key, owner, { action: "reopened", at: 3_000 });
    const second = await store.prPreviews.claim(key, owner, unique("pr2"), reopened.generation);
    expect(second.kind).toBe("ready");
    if (second.kind !== "ready") return;
    expect(second).toMatchObject({ created: true });
    expect(second.restored).toBeUndefined();
    expect(second.app.id).not.toBe(first.app.id);
    expect(second.app.state).toBe("active");
    // The purged one stays deleted for good.
    expect((await store.apps.getById(first.app.id))!).toMatchObject({ state: "deleted", purged_at: NOW });
  });

  test("a preview restored before its purge began keeps its data, then the same PR can't be purged while live", async () => {
    const { store, aws, purger, owner, create, at } = await setup();
    const parent = await create();
    const key = { parentAppId: parent.id, repo: `github:${800_000 + n}`, prNumber: 2 };
    const opened = await store.prPreviews.record(key, owner, { action: "opened", at: 1_000 });
    const first = await store.prPreviews.claim(key, owner, unique("pr"), opened.generation);
    if (first.kind !== "ready") throw new Error(first.kind);
    await store.prPreviews.record(key, owner, { action: "closed", at: 2_000 });
    await store.db.run("UPDATE apps SET deleted_at = ? WHERE id = ?", NOW - 29 * DAY, first.app.id);
    const reopened = await store.prPreviews.record(key, owner, { action: "reopened", at: 3_000 });
    const restored = await store.prPreviews.claim(key, owner, "unused", reopened.generation);
    expect(restored).toMatchObject({ kind: "ready", restored: true });
    if (restored.kind !== "ready") return;
    expect(restored.app.id).toBe(first.app.id);
    expect(await purger.candidates(NOW + 5 * DAY)).not.toContain(first.app.id);
    at(NOW + 5 * DAY);
    expect(await purger.purgeApp(first.app.id)).toBe("ineligible");
    expect(aws.of(first.app.id)).toEqual([]);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Lease fencing

  const auditOf = async (store: ControlPlaneStore, appId: string, type: string) =>
    (await store.audit.listAppLogs(appId)).filter((e) => e.event_type === type);

  test("a task whose lease was taken over mid-step is refused its writes and stops; the purge completes, and is audited, once", async () => {
    const { store, aws, logs, purger, create, del, lambdaRows, at, now } = await setup();
    const other = new AppPurger(store, { aws, env: ENV, now, log: () => {}, leaseMs: 60_000 });
    const app = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(app);
    let takenOver = false;
    let secondOutcome: string | undefined;
    aws.during = async (step) => {
      // The first task is slow in the role step: its lease runs out and a second task takes the app over and finishes it.
      if (step.kind !== "role" || takenOver) return;
      takenOver = true;
      at(NOW + 2 * 60_000);
      secondOutcome = await other.purgeApp(app.id);
    };
    expect(await purger.purgeApp(app.id)).toBe("busy");
    expect(secondOutcome).toBe("purged");
    // The first task did the function and the role (which it was in), then wrote nothing and ran no step after; the second
    // resumed after what the first had recorded (the function), so the role was done twice and nothing else was.
    expect(aws.of(app.id).map((s) => s.kind)).toEqual(["lambda-function", "role", "role", "log-group", "images", "objects", "objects"]);
    expect(await auditOf(store, app.id, "app.purged")).toHaveLength(1);
    expect(await auditOf(store, app.id, "app.purge.failed")).toHaveLength(0);
    expect((await store.apps.getById(app.id))!.purged_at).toBe(NOW + 2 * 60_000);
    expect(await store.db.get("SELECT 1 AS x FROM app_purges WHERE app_id = ?", app.id)).toBeNull();
    expect(logs.join("\n")).toContain("taken over by another task");
  });

  test("a task that lost the lease records neither its failure nor an audit event, and leaves the other's backoff alone", async () => {
    const { store, aws, purger, create, del, lambdaRows } = await setup();
    const app = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(app);
    aws.during = async (step) => {
      if (step.kind !== "role") return;
      await store.db.run("UPDATE app_purges SET lease_owner = 'other-task', lease_until = ? WHERE app_id = ?", NOW + 10 * 60_000, app.id);
    };
    aws.fail = (step) => (step.kind === "role" ? new Error("boom") : null);
    expect(await purger.purgeApp(app.id)).toBe("busy");
    const row = (await store.db.get<{ attempts: number; last_error: string; lease_owner: string }>("SELECT * FROM app_purges WHERE app_id = ?", app.id))!;
    expect(Number(row.attempts)).toBe(0);
    expect(row.last_error).toBe("");
    expect(row.lease_owner).toBe("other-task");
    expect(await auditOf(store, app.id, "app.purge.failed")).toHaveLength(0);
  });

  test("a task that lost the lease after its last step doesn't mark the app purged or audit it", async () => {
    const { store, aws, purger, create, del } = await setup();
    const app = await del(await create("static"), 31 * DAY);
    // The last of the steps (the database's): by then another task holds the app.
    aws.during = async () => {};
    const original = store.db.run.bind(store.db);
    let stolen = false;
    (store.db as { run: typeof store.db.run }).run = async (sql: string, ...params: unknown[]) => {
      if (!stolen && sql.startsWith("UPDATE app_purges SET done_json") && String(params[0]).includes("database")) {
        stolen = true;
        await original("UPDATE app_purges SET lease_owner = 'other-task' WHERE app_id = ?", app.id);
      }
      return original(sql, ...params);
    };
    try {
      expect(await purger.purgeApp(app.id)).toBe("busy");
    } finally {
      (store.db as { run: typeof store.db.run }).run = original;
    }
    expect((await store.apps.getById(app.id))!.purged_at).toBe(0);
    expect(await auditOf(store, app.id, "app.purged")).toHaveLength(0);
  });

  test("the lease is renewed before every AWS step, so a purge longer than the lease keeps it", async () => {
    const { store, aws, purger, create, del, lambdaRows, at, now } = await setup();
    const app = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(app);
    const leases: { step: string; until: number; at: number }[] = [];
    aws.during = async (step) => {
      const row = (await store.db.get<{ lease_until: number }>("SELECT lease_until FROM app_purges WHERE app_id = ?", app.id))!;
      leases.push({ step: step.kind, until: Number(row.lease_until), at: now() });
      // Each step takes 50 s of a 60 s lease: without a renewal the third would run on an expired lease.
      at(now() + 50_000);
    };
    expect(await purger.purgeApp(app.id)).toBe("purged");
    expect(leases.length).toBe(6);
    for (const l of leases) expect(l.until).toBe(l.at + 60_000);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // A bucket without the AWS runtime

  test("with a data bucket but no AWS runtime, the app's S3 prefixes are still purged (files and secrets), and nothing else is asked of AWS", async () => {
    const { store, aws, create, del } = await setup();
    const purger = new AppPurger(store, { aws, env: { ...ENV, runtime: false, ecrRepository: "", container: null }, now: () => NOW, log: () => {} });
    const app = await del(await create("static"), 31 * DAY);
    expect(await purger.purgeApp(app.id)).toBe("purged");
    expect(aws.of(app.id)).toEqual([
      { kind: "objects", bucketName: "easier-test-data", prefix: `apps/${app.id}/` },
      { kind: "objects", bucketName: "easier-test-data", prefix: `control/apps/${app.id}/` },
    ]);
    expect((await store.apps.getById(app.id))!.purged_at).toBe(NOW);
  });

  test("an app with resources in AWS isn't marked purged where the AWS runtime isn't configured: it fails with a clear error", async () => {
    const { store, aws, logs, create, del, lambdaRows, containerRows } = await setup();
    const purger = new AppPurger(store, { aws, env: { ...ENV, runtime: false, ecrRepository: "", container: null }, now: () => NOW, log: (l) => logs.push(l) });
    const fnApp = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(fnApp);
    const svcApp = await del(await create("container"), 31 * DAY);
    await containerRows(svcApp);
    for (const app of [fnApp, svcApp]) {
      expect(await purger.purgeApp(app.id)).toBe("failed");
      expect(aws.of(app.id)).toEqual([]);
      expect((await store.apps.getById(app.id))!).toMatchObject({ purged_at: 0 });
      expect((await auditOf(store, app.id, "app.purge.failed"))[0]!.message).toContain("AWS runtime isn't configured here");
      expect(await auditOf(store, app.id, "app.purged")).toHaveLength(0);
    }
    // Nor with no AWS access at all (a local deployment's apps have no such resources: see the test below).
    const none = new AppPurger(store, { aws: null, env: null, now: () => NOW, log: () => {} });
    const another = await del(await create("serverless"), 31 * DAY);
    await lambdaRows(another);
    expect(await none.purgeApp(another.id)).toBe("failed");
    expect((await store.apps.getById(another.id))!.purged_at).toBe(0);
  });

  test("a bucket that is configured but can't be reached (no AWS access object) fails the purge instead of skipping the prefixes", async () => {
    const { store, create, del } = await setup();
    const purger = new AppPurger(store, { aws: null, env: { ...ENV, runtime: false, ecrRepository: "", container: null }, now: () => NOW, log: () => {} });
    const app = await del(await create("static"), 31 * DAY);
    expect(await purger.purgeApp(app.id)).toBe("failed");
    expect((await store.apps.getById(app.id))!.purged_at).toBe(0);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // The database's copies of what the app printed or was configured with

  test("a purge clears the app's logs, configuration values and error texts from the database, and keeps its rows", async () => {
    const { store, purger, owner, create, del, containerRows, lambdaRows } = await setup();
    const app = await del(await create("container"), 40 * DAY);
    await containerRows(app);
    await lambdaRows(app);
    const release = await store.releases.create(app, owner, { "index.js": new Uint8Array(8).fill(65) }, { actorType: "human" });
    await store.db.run("UPDATE apps SET env_config_json = ? WHERE id = ?", JSON.stringify({ API_KEY: "hunter2" }), app.id);
    const schema = JSON.stringify({
      defaultSensitive: true,
      defaultRequired: false,
      entries: [
        { key: "API_URL", type: "url", sensitive: false, required: true, buildArg: false, defaultValue: "https://internal.example/hunter2", description: "base url" },
        { key: "API_KEY", type: "string", sensitive: true, required: true, buildArg: false },
      ],
    });
    await store.db.run("UPDATE apps SET env_schema_json = ?, container_token = 'serving-token-abc' WHERE id = ?", schema, app.id);
    await store.db.run("UPDATE releases SET env_schema_json = ? WHERE id = ?", schema, release.id);
    await store.db.run(
      "UPDATE container_services SET log_tail = 'GET /secret/token-abc', diagnostics_json = '{\"env\":\"hunter2\"}', last_error = 'crash: hunter2' WHERE app_id = ?",
      app.id,
    );
    await store.db.run("UPDATE lambda_functions SET last_error = 'init failed: hunter2' WHERE app_id = ?", app.id);
    await store.db.run(
      `INSERT INTO release_builds (release_id, app_id, status, error, log_tail, created_at, updated_at)
       VALUES (?, ?, 'failed', 'npm ERR hunter2', 'step 4: hunter2', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')`,
      release.id,
      app.id,
    );
    await store.db.run(
      `INSERT INTO cron_runs (id, app_id, cron_name, run_trigger, run_key, started_at, status, detail)
       VALUES (?, ?, 'nightly', 'schedule', ?, ?, 'failed', 'The request failed: hunter2')`,
      unique("cr"),
      app.id,
      unique("rk"),
      NOW,
    );

    expect(await purger.purgeApp(app.id)).toBe("purged");
    expect((await store.db.get<{ v: string }>("SELECT env_config_json AS v FROM apps WHERE id = ?", app.id))!.v).toBe("{}");
    expect(await store.db.get("SELECT log_tail, diagnostics_json, last_error FROM container_services WHERE app_id = ?", app.id)).toEqual({
      log_tail: "",
      diagnostics_json: "",
      last_error: "",
    });
    expect((await store.db.get<{ v: string }>("SELECT last_error AS v FROM lambda_functions WHERE app_id = ?", app.id))!.v).toBe("");
    expect(await store.db.get("SELECT status, log_tail, error FROM release_builds WHERE release_id = ?", release.id)).toEqual({
      status: "failed",
      log_tail: "",
      error: "",
    });
    expect((await store.db.get<{ v: string }>("SELECT detail AS v FROM cron_runs WHERE app_id = ?", app.id))!.v).toBe("");
    expect((await store.db.all("SELECT token FROM container_task_defs WHERE app_id = ?", app.id)).every((r) => (r as { token: string }).token === "")).toBe(true);
    expect((await store.db.get<{ v: string }>("SELECT container_token AS v FROM apps WHERE id = ?", app.id))!.v).toBe("");
    // The schema keeps its names, types, flags and descriptions on the app and on the release; the defaults are gone.
    const kept = {
      defaultSensitive: true,
      defaultRequired: false,
      entries: [
        { key: "API_URL", type: "url", sensitive: false, required: true, buildArg: false, description: "base url" },
        { key: "API_KEY", type: "string", sensitive: true, required: true, buildArg: false },
      ],
    };
    expect(JSON.parse((await store.db.get<{ v: string }>("SELECT env_schema_json AS v FROM apps WHERE id = ?", app.id))!.v)).toEqual(kept);
    const releaseSchema = (await store.db.get<{ v: string }>("SELECT env_schema_json AS v FROM releases WHERE id = ?", release.id))!.v;
    expect(JSON.parse(releaseSchema)).toEqual(kept);
    expect(releaseSchema).not.toContain("hunter2");
    // The rows are all still there: releases and their metadata stay.
    expect(await store.releases.get(app.id, release.id)).not.toBeNull();
    expect((await store.apps.getById(app.id))!.purged_at).toBe(NOW);
  });

  test("the database is scrubbed before the app is marked purged, and a purge that stopped before it hasn't marked it", async () => {
    const { store, aws, purger, create, del, containerRows, at } = await setup();
    const app = await del(await create("container"), 40 * DAY);
    await containerRows(app);
    await store.db.run("UPDATE container_services SET log_tail = 'output' WHERE app_id = ?", app.id);
    aws.fail = (step) => (step.kind === "objects" ? new Error("S3 is down") : null);
    expect(await purger.purgeApp(app.id)).toBe("failed");
    // Not yet: the steps before the database's (the buckets') didn't finish, and the app isn't purged.
    expect((await store.apps.getById(app.id))!.purged_at).toBe(0);
    expect((await store.db.get<{ v: string }>("SELECT log_tail AS v FROM container_services WHERE app_id = ?", app.id))!.v).toBe("output");
    aws.fail = null;
    at(NOW + 10 * 60_000);
    expect(await purger.purgeApp(app.id)).toBe("purged");
    expect((await store.db.get<{ v: string }>("SELECT log_tail AS v FROM container_services WHERE app_id = ?", app.id))!.v).toBe("");
  });
}
