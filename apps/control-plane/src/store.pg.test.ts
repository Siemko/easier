import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainerBuildStatus } from "@easier/aws-reconciler";
import { ContainerRuntime } from "./container-runtime.ts";
import { LambdaRuntime, type FunctionSpec, type RuntimeAws } from "./lambda-runtime.ts";
import { IapSseHub } from "./sse.ts";
import type { PostgresAdapter } from "./db/adapter.ts";
import { ControlPlaneStore, type UserRecord } from "./store/index.ts";
import { FakeBuilder, FakeEcs, SHIM_REPO, SQLITE_SERVER } from "./testing/fake-ecs.ts";

// Opt-in: runs the store against a disposable Postgres, e.g.
//   EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("ControlPlaneStore on Postgres", () => {
  test("migrations are idempotent and atomic operations behave like on SQLite", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();

    const dir = mkdtempSync(join(tmpdir(), "easier-pg-test-"));
    const opened: ControlPlaneStore[] = [];
    try {
      const open = async () => {
        const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
        opened.push(s);
        return s;
      };
      const store = await open();
      await open(); // re-running migrations must be a no-op

      const alice = await store.users.upsert("alice@acme.com");
      const again = await Promise.all([store.users.upsert("Alice@acme.com"), store.users.upsert("alice@acme.com")]);
      expect(again.map((u) => u.id)).toEqual([alice.id, alice.id]);

      const { app } = await store.apps.createOrGet(alice, "pg-app");
      expect(app.env_id).toBe("pg-env");

      const code = await store.sessions.createAuthCode(app.id, alice.id, alice.session_ver);
      const consumed = await Promise.all([
        store.sessions.consumeAuthCode(code, app.id),
        store.sessions.consumeAuthCode(code, app.id),
      ]);
      expect(consumed.filter(Boolean)).toHaveLength(1);

      const files = { "index.html": new TextEncoder().encode("hi") };
      const releases = await Promise.all(
        Array.from({ length: 20 }, () => store.releases.create(app, alice, files, { actorType: "human" })),
      );
      expect(releases.map((r) => Number(r.seq_num)).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1),
      );
      const updated = await store.releases.activate(app, releases[0]!, alice, "human", "deployed");
      expect(updated.active_release_id).toBe(releases[0]!.id);

      const bob = await store.users.upsert("bob@acme.com");
      const apr = await store.approvals.createAccessRequest(app, bob);
      const decisions = await Promise.allSettled([
        store.approvals.decide(apr.id, alice, "approved"),
        store.approvals.decide(apr.id, alice, "approved"),
      ]);
      expect(decisions.filter((d) => d.status === "fulfilled")).toHaveLength(1);

      const snapshot = await store.dataplane.snapshot("pg-env");
      expect(snapshot.routes.map((r) => r.app_id)).toEqual([app.id]);
      expect(snapshot.acls[0]!.grants.map((g) => g.principal_id)).toEqual(["alice@acme.com", "bob@acme.com"]);
      expect((await store.dataplane.snapshot("other")).routes).toHaveLength(0);

      // listForUser's SQL visibility filter must agree with roleOf evaluated app by app.
      const carol = await store.users.upsert("carol@other.org");
      await store.abuse.approvePublicSharing(carol.id, "ops@easier.test", "test");
      const { app: orgApp } = await store.apps.createOrGet(carol, "pg-org");
      await store.apps.updateSharing(orgApp.id, carol, { visibility: "org" });
      const { app: publicApp } = await store.apps.createOrGet(carol, "pg-public");
      await store.apps.updateSharing(publicApp.id, carol, { visibility: "public" });
      const { app: sharedApp } = await store.apps.createOrGet(carol, "pg-shared");
      await store.apps.updateSharing(sharedApp.id, carol, { upsertGrant: { email: "BOB@acme.com", role: "editor" } });
      await store.apps.createOrGet(carol, "pg-private");
      const { app: gone } = await store.apps.createOrGet(carol, "pg-gone");
      await store.apps.updateSharing(gone.id, carol, { visibility: "public" });
      await store.apps.delete(gone.id, carol);

      const expectedFor = async (user: UserRecord) => {
        const rows = await store.db.all<{ id: string }>("SELECT id FROM apps WHERE state != 'deleted'");
        const out: Array<[string, string]> = [];
        for (const { id } of rows) {
          const role = await store.apps.roleOf((await store.apps.getById(id))!, user);
          if (role) out.push([id, role]);
        }
        return out.sort(([a], [b]) => a.localeCompare(b));
      };
      for (const user of [alice, bob, carol, await store.users.upsert("dave@acme.com")]) {
        const listed = await store.apps.listForUser(user);
        expect(listed.map((a): [string, string] => [a.id, a.role]).sort(([a], [b]) => a.localeCompare(b))).toEqual(
          await expectedFor(user),
        );
        for (const a of listed) expect(a.grants).toEqual(await store.apps.grants(a.id));
      }
    } finally {
      await Promise.all(opened.map((s) => (s.db as PostgresAdapter).close()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("two control-plane processes racing on one finished build deploy and activate it once", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();

    const dir = mkdtempSync(join(tmpdir(), "easier-pg-test-"));
    const opened: ControlPlaneStore[] = [];
    try {
      // Two stores = two connection pools, like two ECS tasks.
      const open = () =>
        ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
      const [a, b] = [await open(), await open()];
      opened.push(a, b);
      const deploys: FunctionSpec[] = [];
      const aws: RuntimeAws = {
        uploadBuildSource: async () => {},
        startBuild: async ({ releaseId }) => ({ buildId: `b:${releaseId}` }),
        getBuilds: async (ids) => ids.map((id): ContainerBuildStatus => ({ id, status: "SUCCEEDED" })),
        getBuildLogTail: async () => [],
        ensureExecutionRole: async ({ roleName }, fence) => {
          await fence();
          return { roleArn: `arn:aws:iam::1:role/${roleName}` };
        },
        stopBuild: async () => {},
        deployFunction: async (spec, fence) => {
          await fence();
          deploys.push(spec);
          await Bun.sleep(50);
          await fence();
          return { versionArn: `arn:aws:lambda:eu-west-1:1:function:${spec.functionName}:${deploys.length}` };
        },
      };
      const config = { envId: "pg-env", ecrRepositoryUri: "ecr/apps" };
      const runtimes = [a, b].map((s) => new LambdaRuntime(s, new IapSseHub(s.db), aws, config));

      const alice = await a.users.upsert("alice@acme.com");
      const { app } = await a.apps.createOrGet(alice, "pg-server");
      const files = { "server.ts": new TextEncoder().encode("Bun.serve({ fetch: () => new Response('hi') })") };
      const release = await a.releases.create(app, alice, files, { actorType: "human" });
      await runtimes[0]!.startBuild(app, release, files, alice, "human");

      for (let round = 0; round < 3; round++) {
        await Promise.all(runtimes.map((r) => r.tick()));
        await Promise.all(runtimes.map((r) => r.idle()));
      }
      expect(deploys).toHaveLength(1);
      const live = (await b.apps.getById(app.id))!;
      expect(live.active_release_id).toBe(release.id);
      expect(live.lambda_arn).toMatch(/:function:easier-pg-env-app-[0-9a-f]+:1$/);
      const routes = (await b.db.all<{ event_json: string }>("SELECT event_json FROM iap_events")).map(
        (r) => JSON.parse(r.event_json) as { type: string; route?: { lambda_arn?: string } },
      );
      expect(routes.find((e) => e.type === "route.upsert")?.route?.lambda_arn).toBe(live.lambda_arn);
      expect((await a.builds.get(release.id))!.status).toBe("succeeded");
      expect((await a.audit.listAppLogs(app.id, 50)).filter((e) => e.event_type === "app.deployed")).toHaveLength(1);

      // Lease exclusion and env generations on Postgres.
      const fn = (await a.lambdaFunctions.get(app.id))!;
      expect(fn.deployed_release_id).toBe(release.id);
      const now = Date.now();
      const leases = await Promise.all([
        a.lambdaFunctions.acquireLease(app.id, "x", now, 60_000),
        b.lambdaFunctions.acquireLease(app.id, "y", now, 60_000),
      ]);
      expect(leases.filter(Boolean)).toHaveLength(1);
      await a.lambdaFunctions.releaseLease(app.id, leases[0] ? "x" : "y");
      await a.appConfig.setSecrets(live, alice, { KEY: "value" });
      expect(await b.lambdaFunctions.dueForSync(Date.now())).toEqual([app.id]);
      await Promise.all(runtimes.map((r) => r.tick()));
      await Promise.all(runtimes.map((r) => r.idle()));
      expect(deploys).toHaveLength(2);
      expect(deploys[1]!.environment["KEY"]).toBe("value");
      expect((await a.apps.getById(app.id))!.lambda_arn).toMatch(/:2$/);
      expect((await a.builds.get(release.id))!.version_arn).toMatch(/:2$/);
      expect(await a.lambdaFunctions.dueForSync(Date.now())).toEqual([]);
      expect(await a.builds.latestForApp(app.id)).toMatchObject({
        release_id: release.id,
        seq_num: 1,
        status: "succeeded",
      });
    } finally {
      await Promise.all(opened.map((s) => (s.db as PostgresAdapter).close()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("container capacity: concurrent reservations never exceed the caps", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();

    const dir = mkdtempSync(join(tmpdir(), "easier-pg-test-"));
    try {
      const open = () =>
        ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
      const [a, b] = [await open(), await open()];
      const alice = await a.users.upsert("alice@acme.com");
      const bob = await a.users.upsert("bob@acme.com");
      const apps = await Promise.all(
        [
          ...Array.from({ length: 6 }, (_, i) => [alice, `alice-${i}`] as const),
          [bob, "bob-0"] as const,
          [bob, "bob-1"] as const,
        ].map(async ([owner, slug]) => (await a.apps.createOrGet(owner, slug)).app),
      );
      const limits = { perEnvironment: 4, perOwner: 3 };
      const results = await Promise.all(
        apps.map((app, i) =>
          (i % 2 ? a : b).containerServices.reserveCapacity(app.id, "pg-env", app.owner_email, limits, Date.now()),
        ),
      );
      const reserved = apps.filter((_, i) => results[i]!.reserved);
      expect(reserved).toHaveLength(4);
      expect(reserved.filter((app) => app.owner_email === "alice@acme.com").length).toBeLessThanOrEqual(3);
      // Asking again for an app that holds a slot keeps it.
      const again = await a.containerServices.reserveCapacity(
        reserved[0]!.id,
        "pg-env",
        reserved[0]!.owner_email,
        limits,
        Date.now(),
      );
      expect(again.reserved).toBe(true);
      await Promise.all([a, b].map((s) => (s.db as PostgresAdapter).close()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("two control-plane processes racing on one container rollout register, start and activate it once", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();

    const dir = mkdtempSync(join(tmpdir(), "easier-pg-test-"));
    try {
      const open = () =>
        ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
      const [a, b] = [await open(), await open()];
      const clock = { now: Date.now() };
      const ecs = new FakeEcs(clock);
      const builder = new FakeBuilder();
      const lambda = new LambdaRuntime(a, new IapSseHub(a.db), builder, {
        envId: "pg-env",
        ecrRepositoryUri: "ecr/apps",
        runtimeShimVersion: "0.2.0",
        runtimeShimRepositoryUri: SHIM_REPO,
      });
      const settings = { envId: "pg-env", shimRepositoryUri: SHIM_REPO, capacity: { perEnvironment: 25, perOwner: 3 } };
      const runtimes = [a, b].map(
        (s) => new ContainerRuntime(s, new IapSseHub(s.db), ecs, settings, { now: () => clock.now }),
      );

      const alice = await a.users.upsert("alice@acme.com");
      const { app } = await a.apps.createOrGet(alice, "pg-sqlite");
      const files = { "server.ts": new TextEncoder().encode(SQLITE_SERVER) };
      await runtimes[0]!.reserveCapacity(app);
      const release = await a.releases.create(app, alice, files, { actorType: "human", serverTier: "container" });
      await lambda.startBuild(app, release, files, alice, "human");
      builder.finish(release.id, "SUCCEEDED");
      await lambda.tick();
      await lambda.idle();

      for (let round = 0; round < 8; round++) {
        await Promise.all(runtimes.map((r) => r.tick()));
        await Promise.all(runtimes.map((r) => r.idle()));
        ecs.advance();
        clock.now += 5_000;
      }
      expect(ecs.calls.filter((c) => c.startsWith("Register"))).toHaveLength(1);
      expect(ecs.calls.filter((c) => c.startsWith("CreateService"))).toHaveLength(1);
      const live = (await b.apps.getById(app.id))!;
      expect(live.active_release_id).toBe(release.id);
      expect(live.container_state).toBe("running");
      expect((await a.builds.get(release.id))!.status).toBe("succeeded");
      expect((await a.audit.listAppLogs(app.id, 50)).filter((e) => e.event_type === "app.deployed")).toHaveLength(1);
      const row = (await a.containerServices.get(app.id))!;
      expect([row.phase, row.capacity_reserved, row.applied_op_gen]).toEqual(["steady", 1, row.op_gen]);

      // A stop pre-empting from the other process wins over the lease holder's later writes.
      await b.containerServices.preemptStop(b.db, app.id, { id: alice.id, type: "human" });
      for (let round = 0; round < 6; round++) {
        await Promise.all(runtimes.map((r) => r.tick()));
        await Promise.all(runtimes.map((r) => r.idle()));
        ecs.advance();
        clock.now += 5_000;
      }
      // Past the grace period of the reservation made for the deploy: the slot goes back.
      clock.now += 2 * 60_000;
      await Promise.all(runtimes.map((r) => r.tick()));
      await Promise.all(runtimes.map((r) => r.idle()));
      const stopped = (await a.containerServices.get(app.id))!;
      expect([stopped.phase, stopped.desired_count, stopped.capacity_reserved]).toEqual(["idle", 0, 0]);
      await Promise.all([a, b].map((s) => (s.db as PostgresAdapter).close()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
