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
import { deploySuperseded, isDeploySuperseded } from "./store/deploy-fence.ts";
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

  test("an unlink committing during a fenced activation on another connection: the release never goes live", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-fence-"));
    const opened: ControlPlaneStore[] = [];
    try {
      const open = async () => {
        const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
        opened.push(s);
        return s;
      };
      // Two control-plane tasks, each with its own connection pool.
      const a = await open();
      const b = await open();
      const alice = await a.users.upsert("alice@acme.com");
      const files = { "index.html": new TextEncoder().encode("hi") };
      // Whether a backend is waiting on a row lock now (the activation's fence read blocked by the other transaction).
      const waitingOnLock = async () => {
        for (let i = 0; i < 60; i++) {
          const [row] = await admin.unsafe(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
          );
          if (row.n > 0) return true;
          await Bun.sleep(50);
        }
        return false;
      };
      const fencedRelease = async (slug: string) => {
        const { app } = await a.apps.createOrGet(alice, slug);
        const link = await a.github.setLink(
          { appId: app.id, installationId: 1, repoId: 2, fullName: "acme/site", branch: "main", linkedBy: alice.id },
          alice.email,
        );
        const seq = (await a.github.claimBranchDeploy(app.id, link.linkId))!;
        const release = await a.releases.create(app, alice, files, {
          actorType: "git",
          fence: { kind: "github_branch", appId: app.id, linkId: link.linkId, seq },
        });
        return { app, link, release };
      };
      // The static path's activation (deploy.ts): the fence checked in the transaction that makes the release live.
      const activate = (app: Awaited<ReturnType<typeof fencedRelease>>["app"], release: Awaited<ReturnType<typeof fencedRelease>>["release"], during?: () => Promise<void>) =>
        a.releases.activate(app, release, alice, "git", "deployed", async (tx) => {
          if (!(await a.releases.fenceHolds(tx, release))) throw deploySuperseded();
          await during?.();
        });

      // 1. Task B's unlink deleted the link and hasn't committed when task A activates: A's fence read waits for B's
      //    commit, then finds no link. Nothing goes live.
      {
        const { app, release } = await fencedRelease("pg-fence-unlink");
        let unlinkPaused!: () => void;
        const paused = new Promise<void>((r) => (unlinkPaused = r));
        let resume!: () => void;
        const gate = new Promise<void>((r) => (resume = r));
        const record = b.audit.record.bind(b.audit);
        b.audit.record = (async (...args: Parameters<typeof record>) => {
          if (args[3] === "github.unlinked") {
            unlinkPaused();
            await gate;
          }
          return record(...args);
        }) as typeof record;
        const unlinked = b.github.unlink(app.id, alice.email, "human", "test");
        await paused; // B's DELETE ran; its transaction is open
        const activation = activate(app, release).then(
          () => "live" as const,
          (err) => (isDeploySuperseded(err) ? ("superseded" as const) : Promise.reject(err)),
        );
        expect(await waitingOnLock()).toBe(true);
        resume();
        expect(await unlinked).toBe(true);
        expect(await activation).toBe("superseded");
        b.audit.record = record;
        expect((await a.apps.getById(app.id))!.active_release_id || null).toBeNull();
        expect(await a.github.link(app.id)).toBeNull();
      }

      // 2. Task A's activation read the fence first: B's unlink and a newer claim wait for A's commit (the release went
      //    live while still linked; the unlink comes after it).
      {
        const { app, link, release } = await fencedRelease("pg-fence-first");
        let readFence!: () => void;
        const fenceRead = new Promise<void>((r) => (readFence = r));
        let resume!: () => void;
        const gate = new Promise<void>((r) => (resume = r));
        const activation = activate(app, release, async () => {
          readFence();
          await gate;
        });
        await fenceRead;
        let claimedAt = 0;
        const claimed = b.github.claimBranchDeploy(app.id, link.linkId).then((seq) => ((claimedAt = Date.now()), seq));
        expect(await waitingOnLock()).toBe(true);
        expect(claimedAt).toBe(0);
        resume();
        const live = await activation;
        expect(live.active_release_id).toBe(release.id);
        expect(await claimed).toBe(2);
        expect(await b.github.unlink(app.id, alice.email, "human", "test")).toBe(true);
      }

      // 3. Linking again (apps row, then the link) while an activation holds the app's row and reads the fence: no
      //    deadlock, and the activation that read the old link first goes live before the new link replaces it.
      {
        const { app, release } = await fencedRelease("pg-fence-relink");
        let readFence!: () => void;
        const fenceRead = new Promise<void>((r) => (readFence = r));
        let resume!: () => void;
        const gate = new Promise<void>((r) => (resume = r));
        const activation = activate(app, release, async () => {
          readFence();
          await gate;
        });
        await fenceRead;
        const relinked = b.github.setLink(
          { appId: app.id, installationId: 1, repoId: 2, fullName: "acme/site", branch: "next", linkedBy: alice.id },
          alice.email,
        );
        expect(await waitingOnLock()).toBe(true);
        resume();
        expect((await activation).active_release_id).toBe(release.id);
        expect((await relinked).branch).toBe("next");
      }
    } finally {
      await admin.close();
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
        readBuildOutput: async () => null,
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

  test("a wake completing on a preview while its PR closes on another connection: no deadlock, both finish", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-lockorder-"));
    const opened: ControlPlaneStore[] = [];
    try {
      const open = async () => {
        const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
        opened.push(s);
        return s;
      };
      // Two control-plane tasks: one completes the wake, the other handles the PR's close.
      const [a, b] = [await open(), await open()];
      const clock = { now: Date.now() };
      const settings = { envId: "pg-env", shimRepositoryUri: SHIM_REPO, capacity: { perEnvironment: 25, perOwner: 3 } };
      const [wakeRuntime, closeRuntime] = [a, b].map(
        (s) => new ContainerRuntime(s, new IapSseHub(s.db), new FakeEcs(clock), settings, { now: () => clock.now }),
      ) as [ContainerRuntime, ContainerRuntime];

      const alice = await a.users.upsert("alice@acme.com");
      const { app: parent } = await a.apps.createOrGet(alice, "pg-parent");
      const key = { parentAppId: parent.id, repo: "github:42", prNumber: 7 };
      const { generation } = await a.prPreviews.record(key, alice, { action: "opened", at: 1 });
      const claim = await a.prPreviews.claim(key, alice, "pg-parent-pr-7", generation);
      if (claim.kind !== "ready") throw new Error(`no preview: ${claim.kind}`);
      const preview = claim.app;
      await a.db.run("UPDATE apps SET runtime_tier = 'container', container_state = 'waking' WHERE id = ?", preview.id);

      // The preview is asleep and a wake finished starting: its service row holds the op the completion is conditional on.
      const release = await a.releases.create(preview, alice, { "server.ts": new TextEncoder().encode(SQLITE_SERVER) }, {
        actorType: "git",
        serverTier: "container",
      });
      await a.containerServices.ensure(preview.id);
      const td = await a.containerServices.createTaskDef(a.db, {
        appId: preview.id,
        releaseId: release.id,
        envGen: 0,
        shimVersion: "0.2.0",
      });
      await a.containerServices.patch(a.db, preview.id, {
        lease_owner: "wake-task",
        lease_until: clock.now + 3_600_000,
        op_kind: "wake",
        op_gen: 1,
        phase: "starting",
        state: "waking",
        wake_trigger: "request",
        serving_release_id: release.id,
        next_task_def_id: td.id,
      });
      const row = (await a.containerServices.get(preview.id))!;

      // The wake's completion pauses once it has written the service row (its audit line is recorded in the transaction).
      let wakeWritten!: () => void;
      const written = new Promise<void>((r) => (wakeWritten = r));
      let resumeWake!: () => void;
      const gate = new Promise<void>((r) => (resumeWake = r));
      const record = a.audit.record.bind(a.audit);
      a.audit.record = (async (...args: Parameters<typeof record>) => {
        if (args[3] === "app.woke") {
          wakeWritten();
          await gate;
        }
        return record(...args);
      }) as typeof record;
      const waitingOnLock = async () => {
        for (let i = 0; i < 60; i++) {
          const [r] = await admin.unsafe(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
          );
          if (r.n > 0) return true;
          await Bun.sleep(50);
        }
        return false;
      };

      const completing = (
        wakeRuntime as unknown as { completeInTx: (...args: unknown[]) => Promise<unknown> }
      ).completeInTx(
        { appId: preview.id, owner: "wake-task", lost: false },
        row,
        preview,
        td,
        { via: "deployment_completed", afterEcsHealthyMs: 0 },
        release,
        alice,
        clock.now,
        "",
      );
      await written;
      // The PR closes: its row, the owner's, the preview's row, then its task's stop (the service row).
      const closing = b.prPreviews.record(key, alice, { action: "closed", at: 2 }, (tx, appId) =>
        closeRuntime.stopAppInTx(tx, appId, alice),
      );
      // One of them now waits for the other's row. Held in the other order, the wake would ask for the preview's row
      // while holding the service row the close's stop is waiting for: a deadlock.
      expect(await waitingOnLock()).toBe(true);
      resumeWake();
      a.audit.record = record;

      const [woke, closed] = await Promise.allSettled([completing, closing]);
      expect(woke.status === "rejected" ? String(woke.reason) : "ok").toBe("ok");
      expect(closed.status === "rejected" ? String(closed.reason) : "ok").toBe("ok");
      expect((await a.apps.getById(preview.id))!.state).toBe("deleted");
      const after = (await a.containerServices.get(preview.id))!;
      expect([after.op_kind, after.desired_count, after.state]).toEqual(["stop", 0, "stopped"]);
    } finally {
      await admin.close();
      await Promise.all(opened.map((s) => (s.db as PostgresAdapter).close()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // An IAP's activity report on one control-plane task, an operator's walk over several apps on another (issue #50). The
  // report pauses once it has updated its first `container_services` row (the lock it then holds until it commits); the
  // walk then starts. Taking the rows in opposite orders deadlocks them.
  async function reportVersusWalk(
    walk: "quarantine-parent" | "suspend-account",
    reportOrder: "preview-first" | "parent-first",
  ): Promise<void> {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-activity-lockorder-"));
    const opened: ControlPlaneStore[] = [];
    try {
      const open = async () => {
        const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
        opened.push(s);
        return s;
      };
      const [a, b] = [await open(), await open()];
      const clock = { now: Date.now() };
      const settings = { envId: "pg-env", shimRepositoryUri: SHIM_REPO, capacity: { perEnvironment: 25, perOwner: 3 } };
      const walkRuntime = new ContainerRuntime(b, new IapSseHub(b.db), new FakeEcs(clock), settings, { now: () => clock.now });

      const alice = await a.users.upsert("alice@acme.com");
      const { app: parent } = await a.apps.createOrGet(alice, "pg-parent");
      const key = { parentAppId: parent.id, repo: "github:42", prNumber: 7 };
      const { generation } = await a.prPreviews.record(key, alice, { action: "opened", at: 1 });
      const claim = await a.prPreviews.claim(key, alice, "pg-parent-pr-7", generation);
      if (claim.kind !== "ready") throw new Error(`no preview: ${claim.kind}`);
      const preview = claim.app;
      for (const app of [parent, preview]) {
        await a.db.run("UPDATE apps SET runtime_tier = 'container' WHERE id = ?", app.id);
        await a.containerServices.ensure(app.id);
      }
      await a.iapActivity.register("pg-env", "iap-task-1", clock.now);

      // The report's transaction pauses right after its first service-row update.
      let firstRowUpdated!: () => void;
      const updated = new Promise<void>((r) => (firstRowUpdated = r));
      let resume!: () => void;
      const gate = new Promise<void>((r) => (resume = r));
      let paused = false;
      const transaction = a.db.transaction.bind(a.db);
      a.db.transaction = ((fn: Parameters<typeof transaction>[0]) =>
        transaction((tx) =>
          fn(
            new Proxy(tx, {
              get(target, prop) {
                if (prop !== "run") {
                  const v = Reflect.get(target, prop);
                  return typeof v === "function" ? v.bind(target) : v;
                }
                return async (sql: string, ...params: unknown[]) => {
                  const res = await target.run(sql, ...params);
                  if (!paused && sql.includes("UPDATE container_services SET") && sql.includes("last_request_at")) {
                    paused = true;
                    firstRowUpdated();
                    await gate;
                  }
                  return res;
                };
              },
            }),
          ),
        )) as typeof transaction;

      const line = { ms_since_last_request: 10, in_flight: 0 };
      const apps =
        reportOrder === "preview-first"
          ? { [preview.id]: line, [parent.id]: line }
          : { [parent.id]: line, [preview.id]: line };
      const reporting = a.iapActivity.report("pg-env", { task_arn: "iap-task-1", seq: 1, bye: false, apps }, clock.now);
      await updated;

      const stopContainerInTx = (tx: Parameters<typeof walkRuntime.stopAppInTx>[0], app: { id: string }) =>
        walkRuntime.stopAppInTx(tx, app.id, alice);
      const walking =
        walk === "quarantine-parent"
          ? b.abuse.operatorQuarantineApp(parent.id, "operator@acme.com", "abuse", { stopContainerInTx })
          : b.abuse.suspendAccount(alice.id, "operator@acme.com", "abuse", { stopContainerInTx });
      // The walk now waits: for the activity lock, or (unordered) for the row the report holds.
      let waiting = false;
      for (let i = 0; i < 60 && !waiting; i++) {
        const [r] = await admin.unsafe(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
        );
        waiting = r.n > 0;
        if (!waiting) await Bun.sleep(50);
      }
      expect(waiting).toBe(true);
      resume();

      // Unordered, the report then asks for the row the walk holds while the walk waits for the report's: a deadlock.
      const [reported, walked] = await Promise.allSettled([reporting, walking]);
      expect(reported.status === "rejected" ? String(reported.reason) : "ok").toBe("ok");
      expect(walked.status === "rejected" ? String(walked.reason) : "ok").toBe("ok");
      for (const app of [parent, preview]) {
        expect((await a.apps.getById(app.id))!.state).toBe("quarantined");
        expect((await a.containerServices.get(app.id))!.op_kind).toBe("stop");
      }
    } finally {
      await admin.close();
      await Promise.all(opened.map((s) => (s.db as PostgresAdapter).close()));
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("an activity report of [preview, parent] while an operator quarantines the parent: no deadlock, both finish", async () => {
    await reportVersusWalk("quarantine-parent", "preview-first");
  });

  test("an activity report while an account is suspended, whichever app it lists first: no deadlock, both finish", async () => {
    await reportVersusWalk("suspend-account", "preview-first");
    await reportVersusWalk("suspend-account", "parent-first");
  });

  // An app-domain move (an operator's script) rewrites an environment's apps, an account's suspension quarantines them,
  // on two control-plane connections. Two apps, the one with the smaller id created first, then the other's
  // `created_at` set earlier: the move's plan (creation order) visits the larger id first, the suspension (id order)
  // the smaller. The move pauses after its first app update; unordered, the suspension takes the other app's row and
  // each then waits for the other's.
  test("an app-domain move while an account is suspended, the apps' ids against their creation order: no deadlock, both finish", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-domain-lockorder-"));
    const opened: ControlPlaneStore[] = [];
    try {
      const open = async () => {
        const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
        opened.push(s);
        return s;
      };
      const [a, b] = [await open(), await open()];
      const alice = await a.users.upsert("alice@acme.com");
      const created = [(await a.apps.createOrGet(alice, "pg-one")).app, (await a.apps.createOrGet(alice, "pg-two")).app];
      const [low, high] = [...created].sort((x, y) => (x.id < y.id ? -1 : 1));
      // `high` (the larger id) was created first.
      await a.db.run("UPDATE apps SET created_at = ? WHERE id = ?", "2026-01-01T00:00:00.000Z", high!.id);
      await a.db.run("UPDATE apps SET created_at = ? WHERE id = ?", "2026-01-02T00:00:00.000Z", low!.id);

      let firstRowUpdated!: () => void;
      const updated = new Promise<void>((r) => (firstRowUpdated = r));
      let resume!: () => void;
      const gate = new Promise<void>((r) => (resume = r));
      let paused = false;
      const transaction = a.db.transaction.bind(a.db);
      a.db.transaction = ((fn: Parameters<typeof transaction>[0]) =>
        transaction((tx) =>
          fn(
            new Proxy(tx, {
              get(target, prop) {
                if (prop !== "run") {
                  const v = Reflect.get(target, prop);
                  return typeof v === "function" ? v.bind(target) : v;
                }
                return async (sql: string, ...params: unknown[]) => {
                  const res = await target.run(sql, ...params);
                  if (!paused && sql.includes("UPDATE apps SET slug = ?, hostname = ?")) {
                    paused = true;
                    firstRowUpdated();
                    await gate;
                  }
                  return res;
                };
              },
            }),
          ),
        )) as typeof transaction;

      const moving = a.apps.moveAppDomain("pg-env", "moved.example.com", "operator@acme.com", { apply: true });
      await updated;
      const suspending = b.abuse.suspendAccount(alice.id, "operator@acme.com", "abuse");
      // The suspension now waits: for the environment's activity lock, or (unordered) for the row the move holds.
      let waiting = false;
      for (let i = 0; i < 60 && !waiting; i++) {
        const [r] = await admin.unsafe(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
        );
        waiting = r.n > 0;
        if (!waiting) await Bun.sleep(50);
      }
      expect(waiting).toBe(true);
      resume();

      const [moved, suspended] = await Promise.allSettled([moving, suspending]);
      expect(moved.status === "rejected" ? String(moved.reason) : "ok").toBe("ok");
      expect(suspended.status === "rejected" ? String(suspended.reason) : "ok").toBe("ok");
      for (const app of [low!, high!]) {
        const row = (await a.apps.getById(app.id))!;
        expect(row.state).toBe("quarantined");
        expect(row.hostname).toEndWith(".moved.example.com");
      }
    } finally {
      await admin.close();
      await Promise.all(opened.map((s) => (s.db as PostgresAdapter).close()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A parent's sharing change (directly, and through an approval's decision) while an app-domain move rewrites its
  // environment, on two control-plane connections. The move updates apps in id order and holds no owner's row; the
  // sharing change holds the owner's row and writes the parent, then its PR preview. App ids are random, so each case
  // is made with the preview's id below the parent's or above it. The move pauses after updating the lower of the two
  // ids. Locking the parent first (alone) deadlocked when the preview's id was the lower: the move held the preview and
  // waited for the parent, the sharing change held the parent and waited for the preview.
  async function sharingVersusMove(via: "sharing" | "approval", previewId: "below" | "above") {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-sharing-lockorder-"));
    const opened: ControlPlaneStore[] = [];
    try {
      const open = async () => {
        const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
        opened.push(s);
        return s;
      };
      const [a, b] = [await open(), await open()];
      const alice = await a.users.upsert("alice@acme.com");
      const bob = await a.users.upsert("bob@acme.com");
      let parent: Awaited<ReturnType<typeof a.apps.createOrGet>>["app"] | undefined;
      let preview: typeof parent;
      for (let i = 1; i <= 60 && !parent; i++) {
        const candidate = (await a.apps.createOrGet(alice, `pg-parent-${i}`)).app;
        const key = { parentAppId: candidate.id, repo: "github:42", prNumber: i };
        const { generation } = await a.prPreviews.record(key, alice, { action: "opened", at: 1 });
        const claim = await a.prPreviews.claim(key, alice, `pg-parent-${i}-pr-${i}`, generation);
        if (claim.kind !== "ready") throw new Error(`no preview: ${claim.kind}`);
        if ((claim.app.id < candidate.id) === (previewId === "below")) [parent, preview] = [candidate, claim.app];
        else {
          // The wrong id order (ids are random): out of the way, so the apps allowance isn't used up.
          await a.apps.delete(claim.app.id, alice);
          await a.apps.delete(candidate.id, alice);
        }
      }
      if (!parent || !preview) throw new Error("no parent and preview with the wanted id order");
      const [first] = [parent.id, preview.id].sort((x, y) => (x < y ? -1 : 1));

      let firstRowUpdated!: () => void;
      const updated = new Promise<void>((r) => (firstRowUpdated = r));
      let resume!: () => void;
      const gate = new Promise<void>((r) => (resume = r));
      let paused = false;
      const transaction = a.db.transaction.bind(a.db);
      a.db.transaction = ((fn: Parameters<typeof transaction>[0]) =>
        transaction((tx) =>
          fn(
            new Proxy(tx, {
              get(target, prop) {
                if (prop !== "run") {
                  const v = Reflect.get(target, prop);
                  return typeof v === "function" ? v.bind(target) : v;
                }
                return async (sql: string, ...params: unknown[]) => {
                  const res = await target.run(sql, ...params);
                  if (!paused && sql.includes("UPDATE apps SET slug = ?, hostname = ?") && params.includes(first)) {
                    paused = true;
                    firstRowUpdated();
                    await gate;
                  }
                  return res;
                };
              },
            }),
          ),
        )) as typeof transaction;

      // The request is filed before the move starts: filing takes no app locks.
      const request = via === "approval" ? await b.approvals.createAccessRequest(parent, bob) : null;
      const moving = a.apps.moveAppDomain("pg-env", "moved.example.com", "operator@acme.com", { apply: true });
      await updated;
      const sharing = request
        ? b.approvals.decide(request.id, alice, "approved")
        : b.apps.updateSharing(parent.id, alice, { upsertGrant: { email: bob.email, role: "user" } });
      // The sharing change now waits for a row the move holds (the preview's or the parent's).
      let waiting = false;
      for (let i = 0; i < 60 && !waiting; i++) {
        const [r] = await admin.unsafe(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
        );
        waiting = r.n > 0;
        if (!waiting) await Bun.sleep(50);
      }
      expect(waiting).toBe(true);
      resume();

      const [moved, shared] = await Promise.allSettled([moving, sharing]);
      expect(moved.status === "rejected" ? String(moved.reason) : "ok").toBe("ok");
      expect(shared.status === "rejected" ? String(shared.reason) : "ok").toBe("ok");
      for (const app of [parent, preview]) expect((await a.apps.getById(app.id))!.hostname).toEndWith(".moved.example.com");
      for (const app of [parent, preview]) {
        const grants = await a.apps.grants(app.id);
        expect(grants.some((g) => g.principal_id === bob.id || g.principal_id === bob.email)).toBe(true);
      }
    } finally {
      await admin.close();
      await Promise.all(opened.map((s) => (s.db as PostgresAdapter).close()));
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a sharing change on a parent while an app-domain move runs, the preview's id below the parent's: no deadlock, both finish", async () => {
    await sharingVersusMove("sharing", "below");
  });
  test("a sharing change on a parent while an app-domain move runs, the preview's id above the parent's: no deadlock, both finish", async () => {
    await sharingVersusMove("sharing", "above");
  });
  test("an approval's decision on a parent while an app-domain move runs, the preview's id below the parent's: no deadlock, both finish", async () => {
    await sharingVersusMove("approval", "below");
  });
  test("an approval's decision on a parent while an app-domain move runs, the preview's id above the parent's: no deadlock, both finish", async () => {
    await sharingVersusMove("approval", "above");
  });
});
