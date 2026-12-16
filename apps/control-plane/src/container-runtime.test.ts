import { afterEach, describe, expect, test } from "bun:test";
import {
  AwsRequestError,
  isDefinitiveRejection,
  loadContainerRuntimeConfig,
  shimAtLeast,
} from "./container-runtime.ts";
import { loadLambdaRuntimeConfig } from "./lambda-runtime.ts";
import { containerHold, parseContainerHoldArgs } from "./ops/container-hold.ts";
import { containerHarness, SHIM_REPO, SQLITE_SERVER, type FakeEcs, type HarnessOptions } from "./testing/fake-ecs.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const harness = (options: Partial<Omit<HarnessOptions, "cleanups">> = {}) =>
  containerHarness({ allowlist: "*", ...options, cleanups });

type Harness = Awaited<ReturnType<typeof harness>>;

/** Deploys a SQLite release and lets its build finish, without rolling it out yet. */
async function built(h: Harness, files?: Record<string, string>, id = h.appId) {
  const { res, body } = await h.deploy(files, id);
  expect(res.status).toBe(202);
  h.builder.finish(body["release"].id, "SUCCEEDED");
  return body["release"].id as string;
}

/** The serving token the route advertises and the token baked into the app's running task. */
async function tokens(h: Harness, id = h.appId) {
  const name = await h.serviceName(id);
  const running = h.ecs.running(name)[0];
  return {
    route: (await h.route(id)).serving_token,
    task: running ? h.ecs.revision(running.taskDefinitionArn).token : undefined,
  };
}

const registrations = (h: Harness) => h.ecs.calls.filter((c) => c.startsWith("Register"));

describe("ContainerRuntime", () => {
  test("a SQLite deploy builds, reserves capacity, starts on ECS and goes live with its own serving token", async () => {
    const h = await harness();
    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { API_TOKEN: "tok-secret-123456" });

    const { res, body } = await h.deploy();
    expect(res.status).toBe(202);
    expect(body["release"].runtime_tier).toBe("container");
    expect(body["build"].status).toBe("building");
    const releaseId = body["release"].id as string;
    expect((await h.service()).capacity_reserved).toBe(1);
    // The CP's shim version wraps the image and is recorded on the build.
    expect(h.builder.started[0]!.shimImage).toBe(`${SHIM_REPO}:runtime-shim-0.2.0`);
    expect((await h.store.builds.get(releaseId))!.shim_version).toBe("0.2.0");

    h.builder.finish(releaseId, "SUCCEEDED");
    await h.reconcile();
    const name = await h.serviceName();
    expect(name).toBe(`easier-test-env-app-${(await h.app()).short_id}`);
    // Revision registered first, service created at 0, then a new deployment of it at desired 0 (nothing was running
    // to stop); scaled to 1 once the service's first deployment left (no stray from it), here one ECS round later.
    expect(h.ecs.calls).toEqual([
      `Register arn:aws:ecs:eu-west-1:123456789012:task-definition/${name}:1`,
      `CreateService ${name} desired=0`,
      `UpdateService ${name} td=1 desired=0 force`,
    ]);
    h.ecs.advance();
    h.clock.now += 5_000;
    await h.reconcile();
    expect(h.ecs.calls.at(-1)).toBe(`UpdateService ${name} desired=1`);
    const row = await h.service();
    expect(row.phase).toBe("starting");
    const td = (await h.store.containerServices.getTaskDef(row.target_task_def_id))!;
    const revision = h.ecs.revision(td.arn!);
    expect(revision.token).toBe(td.token);
    expect(td.token).not.toContain(".");
    expect(revision.env).toMatchObject({
      PORT: "8080",
      EASIER_DATA_DIR: "/data",
      EASIER_DB_PATH: "/data/app.db",
      EASIER_WRITER_LOCK: "/data/.easier/writer.lock",
      API_TOKEN: "tok-secret-123456",
      EASIER_REDACT_KEYS: "API_TOKEN",
    });
    expect(h.ecs.taskDefs.get(td.arn!)!.shimImage).toBe(`${SHIM_REPO}:runtime-shim-0.2.0`);
    // Not live before its task is.
    expect((await h.app()).active_release_id).toBe("");

    await h.settle();
    const app = await h.app();
    expect(app.active_release_id).toBe(releaseId);
    expect(app.runtime_tier).toBe("container");
    expect((await h.store.builds.get(releaseId))!.status).toBe("succeeded");
    const route = await h.route();
    expect(route.lambda_arn).toBeUndefined();
    expect(route.container_host).toBe(`app-${app.short_id}.easier-test-env.internal:8088`);
    expect(route.container_state).toBe("running");
    expect(route.serving_token).toBe(td.token);
    const status = await h.status();
    expect(status["runtime"]).toMatchObject({ kind: "container", state: "running", serving_release: { seq_num: 1 } });
    expect(status["app"].container_token).toBeUndefined();
    // The activation and its route reached the outbox.
    const outbox = await h.outbox();
    expect(outbox.some((e) => e["type"] === "route.upsert" && e["route"].serving_token === td.token)).toBe(true);
  });

  test("a deploy from GitHub whose fence went stale isn't rolled out, or doesn't go live when it went stale mid-rollout", async () => {
    const h = await harness();
    const stale = JSON.stringify({ kind: "github_branch", appId: h.appId, linkId: "gone", seq: 1 });
    const fence = (releaseId: string) =>
      h.store.db.run("UPDATE releases SET deploy_fence = ? WHERE id = ?", stale, releaseId);

    // Live first (no fence), then a deploy whose fence is stale by the time its build finished.
    const liveId = await h.deployLive();
    const registered = registrations(h).length;
    const late = await built(h);
    await fence(late);
    await h.settle();
    expect(registrations(h).length).toBe(registered);
    expect((await h.store.builds.get(late))!.status).toBe("failed");
    expect((await h.app()).active_release_id).toBe(liveId);

    // Stale while it rolls out: it never goes live, and the live release is restored.
    const mid = await built(h);
    await h.reconcile();
    expect((await h.service()).target_release_id).toBe(mid);
    await fence(mid);
    await h.settle();
    expect((await h.store.builds.get(mid))!.status).toBe("failed");
    expect((await h.app()).active_release_id).toBe(liveId);
    expect((await h.service()).serving_release_id).toBe(liveId);
    expect(
      (await h.store.audit.listAppLogs(h.appId, 200)).some((e) => e.event_type === "app.build.failed" && e.message.includes("Not activated")),
    ).toBe(true);
  });

  test("cost tags go inline with every create (service, revision); existing resources are the CostTagger's", async () => {
    const h = await harness();
    const costTags = { appId: h.appId, ownerUserId: (await h.alice()).id, envId: "test-env" };
    await h.deployLive();
    const name = await h.serviceName();
    const row = await h.service();
    expect(h.ecs.createTags.get(name)).toEqual(costTags);
    const td = (await h.store.containerServices.getTaskDef(row.serving_task_def_id))!;
    expect(h.ecs.taskDefs.get(td.arn!)!.costTags).toEqual(costTags);
  });

  // Canary on real ECS (December 2026): every op started its task twice or three times.
  test("a start creates exactly one ECS deployment and starts exactly one task, from it", async () => {
    const h = await harness();
    const name = () => h.serviceName();
    await h.deployLive();
    expect(h.ecs.deploymentsCreated).toBe(1);
    expect(h.ecs.tasks.get(await name())!.length).toBe(1);
    for (const op of ["deploy", "rollback"] as const) {
      const before = { deployments: h.ecs.deploymentsCreated, tasks: h.ecs.tasks.get(await name())!.length };
      if (op === "deploy") await h.deployLive();
      else {
        const releases = (await h.store.releases.list(h.appId)).filter((r) => r.activated_at);
        const res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: releases.at(-1)!.id });
        expect(res.status).toBe(202);
        await h.settle();
      }
      expect([op, h.ecs.deploymentsCreated - before.deployments]).toEqual([op, 1]);
      expect([op, h.ecs.tasks.get(await name())!.length - before.tasks]).toEqual([op, 1]);
    }
    expect(h.ecs.abortedPending).toEqual([]);
    expect((await h.service()).state).toBe("running");
  });

  test("stopping: desired > 0 is scaled to 0 first; the new revision starts only after every task is STOPPED", async () => {
    const h = await harness();
    await h.deployLive();
    const before = await tokens(h);
    const name = await h.serviceName();
    const release2 = await built(h);
    await h.reconcile();

    const row = await h.service();
    expect(row.phase).toBe("stopping");
    expect(row.state).toBe("updating");
    expect(h.ecs.calls.slice(-2)).toEqual([
      expect.stringMatching(/^Register .*:2$/),
      `UpdateService ${name} desired=0`,
    ]);
    // The route keeps the serving token; the old release stays active until the new one serves.
    expect(await h.route()).toMatchObject({ container_state: "updating", serving_token: before.route });

    await h.settle();
    // The old task stopped (two ECS scheduler rounds: STOPPING, then STOPPED), then one deployment, then its task.
    expect(h.ecs.calls.slice(-3)).toEqual([
      `UpdateService ${name} desired=0`,
      `UpdateService ${name} td=2 desired=0 force`,
      `UpdateService ${name} desired=1`,
    ]);
    expect((await h.app()).active_release_id).toBe(release2);
    const after = await tokens(h);
    expect(after.route).toBe(after.task);
    expect(after.route).not.toBe(before.route);
  });

  test("STOPPING is not STOPPED: no start while a task is still stopping, even with running = pending = 0", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.slowStop = true;
    await built(h);
    await h.rounds(3);
    const svc = (await h.ecs.describeService(name))!;
    expect([svc.desiredCount, svc.runningCount, svc.pendingCount]).toEqual([0, 0, 0]);
    expect(h.ecs.running(name).map((t) => t.lastStatus)).toEqual(["STOPPING"]);
    expect((await h.service()).phase).toBe("stopping");
    expect(h.ecs.calls.filter((c) => c.includes("desired=1"))).toHaveLength(1); // the first deploy's only
  });

  test("stopping deadline: StopTask after 5 minutes, an error after 10, and the start once STOPPED", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.slowStop = true;
    h.ecs.ignoreStopTask = true;
    await built(h);
    await h.rounds(2);
    expect(h.ecs.calls.some((c) => c.startsWith("StopTask"))).toBe(false);

    h.clock.now += 5 * 60_000;
    await h.rounds(1);
    expect(h.ecs.calls.filter((c) => c.startsWith("StopTask")).length).toBeGreaterThan(0);
    expect((await h.service()).last_error).toBe("");

    h.clock.now += 5 * 60_000;
    await h.rounds(1);
    expect((await h.service()).last_error).toContain("more than 10 minutes to stop");
    expect((await h.service()).phase).toBe("stopping");

    h.ecs.ignoreStopTask = false;
    await h.settle();
    const row = await h.service();
    expect(row.phase).toBe("steady");
    expect(row.last_error).toBe("");
    expect(h.ecs.running(name)).toHaveLength(1);
  });

  test("starting: CannotPullContainerError fails at once and restores the active release (fresh revision)", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    const release2 = await built(h);
    h.ecs.behaviour.set(release2, "pull-error");
    await h.settle();

    const build = (await h.store.builds.get(release2))!;
    expect(build.status).toBe("failed");
    expect(build.error).toContain("CannotPullContainerError");
    const app = await h.app();
    expect(app.active_release_id).toBe(release1);
    const row = await h.service();
    expect(row.state).toBe("running");
    expect(row.serving_release_id).toBe(release1);
    // Restored with a third revision (fresh token, current environment), not the first one.
    expect(registrations(h)).toHaveLength(3);
    const now = await tokens(h);
    expect(now.route).toBe(now.task);
    expect(row.last_error).toMatch(
      /^Deploy of release #2 failed\. Restored release #1; the app was unavailable from \S+ to \S+$/,
    );
    const diagnostics = JSON.parse(row.diagnostics_json) as { tasks: Array<{ stopped_reason: string | null }> };
    expect(diagnostics.tasks.some((t) => t.stopped_reason?.includes("CannotPullContainerError"))).toBe(true);
    expect((await h.status())["runtime"].last_error).toBe(row.last_error);
  });

  test("starting: ResourceInitializationError fails a first deploy at once; stopped, reported, capacity released", async () => {
    const h = await harness();
    const releaseId = await built(h);
    h.ecs.behaviour.set(releaseId, "init-error");
    await h.settle();

    expect((await h.store.builds.get(releaseId))!.status).toBe("failed");
    const row = await h.service();
    expect(row.phase).toBe("idle");
    expect(row.state).toBe("failed");
    expect(row.last_error).toContain("ResourceInitializationError");
    await h.afterGrace();
    const settledRow = await h.service();
    expect(settledRow.capacity_reserved).toBe(0);
    expect((await h.ecs.describeService(await h.serviceName()))!.desiredCount).toBe(0);
    expect((await h.app()).active_release_id).toBe("");
  });

  test("starting: the second failure stop fails; stops by the control plane or the scheduler don't count", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    const release2 = await built(h);
    h.ecs.behaviour.set(release2, "unhealthy");
    await h.rounds(2);
    const row = await h.service();
    expect(row.phase).toBe("starting");
    const target = (await h.store.containerServices.getTaskDef(row.target_task_def_id))!.arn!;
    const stopped = { lastStatus: "STOPPED", desiredStatus: "STOPPED", taskDefinitionArn: target };
    h.ecs.addTask(name, { ...stopped, stopCode: "UserInitiated", exitCode: 137 });
    h.ecs.addTask(name, { ...stopped, stopCode: "ServiceSchedulerInitiated", exitCode: 143 });
    h.ecs.addTask(name, { ...stopped, stopCode: "EssentialContainerExited", exitCode: 1 });
    h.clock.now += 5_000;
    await h.reconcile();
    expect((await h.service()).phase).toBe("starting");

    h.ecs.addTask(name, { ...stopped, stopCode: "TaskFailedToStart", stoppedReason: "Task failed to start" });
    h.clock.now += 5_000;
    await h.reconcile();
    expect((await h.store.builds.get(release2))!.error).toContain(
      "stopped twice while starting; the app must listen on $PORT (8080)",
    );
  });

  test("starting: rolloutState FAILED fails the deploy (never a concurrent change)", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    const release2 = await built(h);
    h.ecs.behaviour.set(release2, "unhealthy");
    await h.rounds(4);
    expect((await h.service()).start_scaled).toBe(1);
    const svc = h.ecs.services.get(name)!;
    svc.deployment.rolloutState = "FAILED";
    svc.deployment.reason = "ECS deployment circuit breaker: tasks failed to start.";
    svc.deployment.updatedAt = h.clock.now + 1_000;
    h.clock.now += 5_000;
    await h.reconcile();
    expect((await h.store.builds.get(release2))!.error).toContain("circuit breaker");
  });

  test("starting: the 10-minute ceiling fails a deploy that never becomes healthy", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    const release2 = await built(h);
    h.ecs.behaviour.set(release2, "unhealthy");
    await h.rounds(3);
    expect((await h.service()).phase).toBe("starting");
    h.clock.now += 10 * 60_000;
    await h.settle();
    expect((await h.store.builds.get(release2))!.error).toContain("didn't become healthy within 10 minutes");
    expect((await h.app()).active_release_id).toBe(release1);
    expect((await h.service()).state).toBe("running");
  });

  test("steady: a stale UpdateService is visible (token mismatch) and corrected with the same revision and token", async () => {
    const h = await harness();
    await h.deployLive();
    await h.deployLive();
    const name = await h.serviceName();
    const serving = await tokens(h);
    const oldArn = [...h.ecs.taskDefs.keys()][0]!;

    // A stale writer (e.g. a control-plane task that lost its lease) rolls the service back to revision 1.
    h.ecs.applyUpdate({ serviceName: name, taskDefinitionArn: oldArn });
    h.ecs.advance();
    h.ecs.advance();
    h.ecs.advance();
    const stale = await tokens(h);
    expect(stale.task).toBeDefined();
    expect(stale.task).not.toBe(stale.route); // the sidecar answers 503 "updating" until corrected
    expect(stale.route).toBe(serving.route);

    h.clock.now += 30_000;
    await h.reconcile();
    expect((await h.service()).state).toBe("restarting");
    await h.settle();
    const fixed = await tokens(h);
    expect(fixed).toEqual(serving);
    expect(registrations(h)).toHaveLength(2); // no new revision
    expect((await h.service()).state).toBe("running");
  });

  test("steady: a crashed task shows 'restarting' until ECS has a healthy one again", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    const task = h.ecs.running(name)[0]!;
    Object.assign(task, {
      lastStatus: "STOPPED",
      desiredStatus: "STOPPED",
      stopCode: "EssentialContainerExited",
      exitCode: 1,
    });
    h.ecs.advance(); // ECS launches a replacement (PENDING)
    h.clock.now += 30_000;
    await h.reconcile();
    expect((await h.service()).state).toBe("restarting");
    expect((await h.route()).container_state).toBe("restarting");
    await h.rounds(2);
    expect((await h.service()).state).toBe("running");
    expect(registrations(h)).toHaveLength(1);
  });

  test("steady → failed after 10 minutes without a healthy task, then backoff and a forced new deployment", async () => {
    const h = await harness();
    const releaseId = await h.deployLive();
    const name = await h.serviceName();
    h.ecs.behaviour.set(releaseId, "unhealthy");
    const task = h.ecs.running(name)[0]!;
    Object.assign(task, {
      lastStatus: "STOPPED",
      desiredStatus: "STOPPED",
      stopCode: "EssentialContainerExited",
      exitCode: 1,
    });
    await h.rounds(2, 30_000);
    expect((await h.service()).state).toBe("restarting");
    h.clock.now += 10 * 60_000;
    await h.reconcile();
    let row = await h.service();
    expect(row.phase).toBe("failed");
    expect(row.state).toBe("failed");
    expect((await h.route()).container_state).toBe("failed");
    expect(row.last_error).toContain("didn't come back within 10 minutes");

    // Backoff elapsed: stop → STOPPED → start again with forceNewDeployment (the flag is cleared once sent).
    h.ecs.behaviour.set(releaseId, "healthy");
    h.clock.now += 10_000;
    await h.reconcile();
    row = await h.service();
    expect(row.phase).toBe("stopping");
    expect(row.force_new_deployment).toBe(1);
    expect(row.state).toBe("restarting");
    await h.settle();
    expect(h.ecs.calls.some((c) => c.startsWith(`UpdateService ${name}`) && c.endsWith("force"))).toBe(true);
    row = await h.service();
    expect(row.force_new_deployment).toBe(0);
    expect(row.state).toBe("running");
    expect(registrations(h)).toHaveLength(1); // the same revision throughout
  });

  test("rollback goes live only once its fresh revision serves (new token, current secrets)", async () => {
    const h = await harness();
    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { API_TOKEN: "first-secret-value" });
    const release1 = await h.deployLive();
    const release2 = await h.deployLive();
    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { API_TOKEN: "rotated-secret-value" });
    await h.settle(); // the config change rolls out first
    const served = await tokens(h);

    const res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 });
    expect(res.status).toBe(202);
    expect(((await res.json()) as Record<string, any>)["rollback"]).toEqual({ status: "pending" });
    expect((await h.app()).active_release_id).toBe(release2);

    await h.reconcile();
    const row = await h.service();
    expect(row.op_kind).toBe("rollback");
    const target = (await h.store.containerServices.getTaskDef(row.target_task_def_id))!;
    expect(target.release_id).toBe(release1);
    // Advertised only after completion.
    expect((await h.route()).serving_token).toBe(served.route);
    expect((await h.app()).active_release_id).toBe(release2);

    await h.settle();
    expect((await h.app()).active_release_id).toBe(release1);
    const now = await tokens(h);
    expect(now.route).toBe(target.token);
    expect(now.task).toBe(target.token);
    expect(now.route).not.toBe(served.route);
    expect(h.ecs.revision(target.arn!).env["API_TOKEN"]).toBe("rotated-secret-value");
    const audit = await h.store.audit.listAppLogs(h.appId, 50);
    expect(audit.some((e) => e.event_type === "app.rolled_back")).toBe(true);
  });

  test("a rollback that fails to start restores the previously active release and reports it", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    const release2 = await h.deployLive();
    h.ecs.behaviour.set(release1, "crash");
    expect((await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 })).status).toBe(202);
    await h.settle();

    expect((await h.app()).active_release_id).toBe(release2);
    const row = await h.service();
    expect(row.serving_release_id).toBe(release2);
    expect(row.state).toBe("running");
    expect(row.last_error).toMatch(/^Rollback to release #1 failed\. Restored release #2; the app was unavailable/);
    const audit = await h.store.audit.listAppLogs(h.appId, 50);
    expect(audit.some((e) => e.event_type === "app.rollback.failed")).toBe(true);
    expect(audit.some((e) => e.event_type === "app.rolled_back")).toBe(false);
  });

  test("rollbacks are refused without an image, with an old shim, and across Lambda and ECS", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    await h.deployLive();
    await h.store.db.run("UPDATE release_builds SET shim_version = '0.1.0' WHERE release_id = ?", release1);
    let res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Record<string, string>)["message"]).toContain("older runtime shim; redeploy");

    await h.store.db.run(
      "UPDATE release_builds SET shim_version = '0.2.0', image_uri = '' WHERE release_id = ?",
      release1,
    );
    res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Record<string, string>)["message"]).toContain("no container image; redeploy it");

    // A Lambda release can't come back while the app runs on ECS.
    const files = { "server.ts": new TextEncoder().encode("x") };
    const lambdaRelease = await h.store.releases.create(await h.app(), await h.alice(), files, { actorType: "human" });
    await h.store.db.run("UPDATE releases SET activated_at = created_at WHERE id = ?", lambdaRelease.id);
    res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: lambdaRelease.id });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Record<string, string>)["error"]).toBe("cross_runtime_rollback");
  });

  test("a container rollback is refused while the app runs on Lambda", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    const alice = await h.alice();
    const files = { "server.ts": new TextEncoder().encode("x") };
    const lambdaRelease = await h.store.releases.create(await h.app(), alice, files, { actorType: "human" });
    await h.store.releases.activate(await h.app(), lambdaRelease, alice, "human", "deployed");
    const res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Record<string, string>)["error"]).toBe("cross_runtime_rollback");
  });

  test("an old-shim build is refused when its deploy is applied", async () => {
    const h = await harness();
    await h.deployLive();
    h.ecs.failNext.set("ensureAppResources", 1); // keep the deploy queued for a moment
    const release2 = await built(h);
    await h.reconcile();
    expect((await h.service()).next_op_kind).toBe("deploy");
    await h.store.db.run("UPDATE release_builds SET shim_version = '0.1.0' WHERE release_id = ?", release2);
    h.clock.now += 20_000;
    await h.settle();
    const build = (await h.store.builds.get(release2))!;
    expect(build.status).toBe("failed");
    expect(build.error).toContain("older runtime shim");
  });

  test("one op at a time: a deploy during a rollout waits; among queued ops the latest wins", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    await h.deployLive();
    expect((await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 })).status).toBe(202);
    await h.reconcile();
    expect((await h.service()).op_kind).toBe("rollback");

    const release3 = await built(h);
    await h.reconcile();
    let row = await h.service();
    expect(row.op_kind).toBe("rollback"); // not interrupted
    expect([row.next_op_kind, row.next_release_id]).toEqual(["deploy", release3]);

    // A newer deploy replaces the queued one (its build is superseded and stopped).
    const release4 = await built(h);
    await h.reconcile();
    row = await h.service();
    expect([row.next_op_kind, row.next_release_id]).toEqual(["deploy", release4]);
    expect((await h.store.builds.get(release3))!.superseded).toBe(1);

    await h.settle();
    expect((await h.app()).active_release_id).toBe(release4);
    // What the route served, in commit order (the outbox is strictly ordered).
    const served = (await h.outbox())
      .filter((e) => e["type"] === "route.upsert" && e["route"].app_id === h.appId)
      .map((e) => e["route"].active_release_id as string)
      .filter((id, i, all) => id && id !== all[i - 1]);
    expect(served.slice(-2)).toEqual([release1, release4]);
    expect(served).not.toContain(release3);
  });

  test("a config change never displaces a queued deploy, rollback or resume; they register with the current env", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    await h.deployLive();
    // A rollback in progress, with a deploy queued behind it.
    expect((await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 })).status).toBe(202);
    await h.reconcile();
    const release3 = await built(h);
    await h.reconcile();
    expect([(await h.service()).next_op_kind, (await h.service()).next_release_id]).toEqual(["deploy", release3]);

    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { API_TOKEN: "changed-while-queued" });
    const config = { kind: "config" as const, releaseId: "", actorId: "system", actorType: "system" };
    expect(await h.store.containerServices.queue(h.store.db, h.appId, config)).toBe(false);
    for (const kind of ["rollback", "resume"] as const) {
      await h.store.containerServices.queue(h.store.db, h.appId, { ...config, kind, releaseId: release1 });
      expect(await h.store.containerServices.queue(h.store.db, h.appId, config)).toBe(false);
      expect((await h.service()).next_op_kind).toBe(kind);
    }
    // The deploy, displaced by those, comes back from its build row once the rollback settled.
    await h.settle();
    expect((await h.app()).active_release_id).toBe(release3);
    const row = await h.service();
    const serving = (await h.store.containerServices.getTaskDef(row.serving_task_def_id))!;
    expect(h.ecs.revision(serving.arn!).env["API_TOKEN"]).toBe("changed-while-queued");
    expect(row.synced_env_gen).toBe(row.env_gen);
    // Deploy 1, deploy 2, the rollback, deploy 3 (re-derived over the queued resume): no separate config rollout.
    expect(registrations(h)).toHaveLength(4);
  });

  test("a revision registered for a queued op is registered again when the environment changed before it applied", async () => {
    const h = await harness();
    await h.deployLive();
    h.ecs.failNext.set("ensureService", 1);
    const name = await h.serviceName();
    h.ecs.services.delete(name); // so ensureService has to create it again (and fails once)
    h.ecs.tasks.delete(name);
    const release2 = await built(h);
    await h.reconcile();
    let row = await h.service();
    expect(row.next_op_kind).toBe("deploy");
    const first = (await h.store.containerServices.getTaskDef(row.next_task_def_id))!;
    expect(first.arn).not.toBeNull();

    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { API_TOKEN: "newer-secret-value" });
    h.clock.now += 20_000;
    await h.settle();
    row = await h.service();
    expect((await h.app()).active_release_id).toBe(release2);
    const serving = (await h.store.containerServices.getTaskDef(row.serving_task_def_id))!;
    expect(serving.id).not.toBe(first.id);
    expect(h.ecs.revision(serving.arn!).env["API_TOKEN"]).toBe("newer-secret-value");
  });

  test("deploys are derived again from their deploying builds when displaced from the queue", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    await h.deployLive();
    expect((await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 })).status).toBe(202);
    await h.reconcile();
    const release3 = await built(h);
    await h.reconcile();
    // Latest wins: e.g. a resume displaces the queued deploy...
    await h.store.containerServices.queue(h.store.db, h.appId, {
      kind: "resume",
      releaseId: release1,
      actorId: "system",
      actorType: "system",
    });
    expect((await h.service()).next_op_kind).toBe("resume");
    // ...and the deploy comes back from its build row.
    await h.settle();
    expect((await h.app()).active_release_id).toBe(release3);
    expect((await h.store.builds.get(release3))!.status).toBe("succeeded");
  });

  test("a stop pre-empts the op in flight: its completion is refused and capacity goes back once STOPPED", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    const name = await h.serviceName();
    const release2 = await built(h);
    let quarantined = false;
    h.ecs.hooks.set("listTasks", async () => {
      const row = await h.store.containerServices.get(h.appId);
      // Right before the pass that would complete the deploy, the owner quarantines the app.
      if (!quarantined && row?.phase === "starting" && h.ecs.running(name)[0]?.healthStatus === "HEALTHY") {
        quarantined = true;
        expect((await h.api("POST", `/v1/apps/${h.appId}/quarantine`)).status).toBe(200);
      }
    });
    await h.settle();
    expect(quarantined).toBe(true);
    expect((await h.app()).active_release_id).toBe(release1);
    expect((await h.store.builds.get(release2))!.status).toBe("failed");
    const row = await h.service();
    expect(row.phase).toBe("idle");
    await h.afterGrace();
    const settledRow = await h.service();
    expect(settledRow.capacity_reserved).toBe(0);
    expect((await h.ecs.describeService(name))!.desiredCount).toBe(0);
  });

  test("capacity: the 4th awake app of a free-plan owner gets 402 quota_exceeded; a slot comes back only after its task is confirmed STOPPED", async () => {
    const h = await harness();
    const apps = [h.appId, await h.createApp(h.api, "second"), await h.createApp(h.api, "third")];
    for (const id of apps) await h.deployLive(undefined, id);
    const fourth = await h.createApp(h.api, "fourth");
    const refused = await h.deploy(undefined, fourth);
    expect(refused.res.status).toBe(402);
    expect(refused.body).toMatchObject({ error: "quota_exceeded", limit: "awake_containers", used: 3, max: 3, plan: "free" });

    h.ecs.slowStop = true;
    h.ecs.ignoreStopTask = true;
    expect((await h.api("POST", `/v1/apps/${apps[0]}/quarantine`)).status).toBe(200);
    await h.rounds(3);
    expect((await h.service(apps[0])).capacity_reserved).toBe(1); // still STOPPING: still counts
    expect((await h.deploy(undefined, fourth)).res.status).toBe(402);

    h.ecs.ignoreStopTask = false;
    h.clock.now += 6 * 60_000;
    await h.settle(apps[0]);
    await h.afterGrace();
    expect((await h.service(apps[0])).capacity_reserved).toBe(0);
    expect((await h.deploy(undefined, fourth)).res.status).toBe(202);

    // Resuming the quarantined app needs a slot again.
    const resumed = await h.api("POST", `/v1/apps/${apps[0]}/resume`);
    expect(resumed.status).toBe(402);
    expect((await h.app(apps[0])).state).toBe("quarantined");
  });

  test("a deploy refused for a quota or for capacity leaves neither a reserved slot nor a release behind", async () => {
    const h = await harness();
    const alice = (await h.store.users.getByEmail("alice@acme.com"))!;
    // Two container deploys at once with one deploy left today: one is admitted, the other refused before it reserves.
    await h.store.quotas.setOverrides(alice.id, { deploys_per_day: 1 }, "ops@easier.test", "test");
    const second = await h.createApp(h.api, "second");
    const results = await Promise.all([h.deploy(undefined, h.appId), h.deploy(undefined, second)]);
    expect(results.map((r) => r.res.status).sort()).toEqual([202, 429]);
    const refusedId = results[0]!.res.status === 429 ? h.appId : second;
    expect((await h.store.containerServices.get(refusedId))?.capacity_reserved ?? 0).toBe(0);
    expect(await h.store.releases.list(refusedId)).toHaveLength(0);

    // Refused for capacity (awake apps at the plan's cap): the release it created goes again.
    await h.store.quotas.setOverrides(alice.id, { awake_containers: 1 }, "ops@easier.test", "test");
    const third = await h.createApp(h.api, "third");
    const full = await h.deploy(undefined, third);
    expect(full.res.status).toBe(402);
    expect(full.body).toMatchObject({ limit: "awake_containers" });
    expect(await h.store.releases.list(third)).toHaveLength(0);
  });

  test("the environment cap applies across owners", async () => {
    const h = await harness({ perEnvironment: 1 });
    await h.deployLive();
    const bob = await h.login("bob@acme.com");
    const bobs = await h.createApp(bob, "bobs-app");
    const refused = await h.deploy(undefined, bobs, bob);
    expect(refused.res.status).toBe(409);
    expect(refused.body["scope"]).toBe("environment");
  });

  test("resume after quarantine starts the active release with a fresh revision", async () => {
    const h = await harness();
    const releaseId = await h.deployLive();
    expect((await h.api("POST", `/v1/apps/${h.appId}/quarantine`)).status).toBe(200);
    await h.settle();
    await h.afterGrace();
    expect((await h.service()).capacity_reserved).toBe(0);
    expect((await h.api("POST", `/v1/apps/${h.appId}/resume`)).status).toBe(200);
    expect((await h.service()).capacity_reserved).toBe(1);
    await h.settle();
    const row = await h.service();
    expect([row.state, row.serving_release_id, row.op_kind]).toEqual(["running", releaseId, "resume"]);
    expect(registrations(h)).toHaveLength(2);
  });

  test("deleting an app stops its task and releases its slot", async () => {
    const h = await harness();
    await h.deployLive();
    expect((await h.api("DELETE", `/v1/apps/${h.appId}`)).status).toBe(200);
    await h.settle();
    await h.afterGrace();
    const row = await h.service();
    expect([row.phase, row.capacity_reserved, row.desired_count]).toEqual(["idle", 0, 0]);
    expect(h.ecs.running(await h.serviceName())).toHaveLength(0);
  });

  test("leaving the container tier: a static deploy stops the task and releases the slot", async () => {
    const h = await harness();
    await h.deployLive();
    const { res } = await h.deploy({ "index.html": "<h1>static now</h1>" });
    expect(res.status).toBe(200);
    expect((await h.app()).runtime_tier).toBe("static");
    expect((await h.service()).op_kind).toBe("stop");
    await h.settle();
    await h.afterGrace();
    const row = await h.service();
    expect([row.phase, row.capacity_reserved, row.desired_count]).toEqual(["idle", 0, 0]);
    expect(h.ecs.running(await h.serviceName())).toHaveLength(0);
    expect((await h.route()).container_host).toBeUndefined();
  });

  test("rolling back from a static release to a container release reserves a slot and goes live on completion", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    await h.deploy({ "index.html": "<h1>static</h1>" });
    await h.settle();
    await h.afterGrace();
    expect((await h.service()).capacity_reserved).toBe(0);
    const res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 });
    expect(res.status).toBe(202);
    expect((await h.service()).capacity_reserved).toBe(1);
    expect((await h.app()).runtime_tier).toBe("static");
    await h.settle();
    expect((await h.app()).active_release_id).toBe(release1);
    expect((await h.app()).runtime_tier).toBe("container");
    expect((await h.route()).container_state).toBe("running");
  });

  test("maintenance hold: stops once settled, keeps the slot, deploys wait; clearing it starts again", async () => {
    const h = await harness();
    await h.deployLive();
    expect(await h.store.containerServices.setHold(h.appId, true)).toBe(true);
    await h.settle();
    let row = await h.service();
    expect([row.phase, row.op_kind, row.capacity_reserved, row.state]).toEqual(["idle", "stop", 1, "updating"]);
    expect((await h.route()).container_state).toBe("updating");
    expect(h.ecs.running(await h.serviceName())).toHaveLength(0);

    const release2 = await built(h);
    await h.rounds(5);
    row = await h.service();
    expect(row.phase).toBe("idle"); // the deploy waits
    expect((await h.store.builds.get(release2))!.status).toBe("deploying");
    expect(row.capacity_reserved).toBe(1);

    await h.store.containerServices.setHold(h.appId, false);
    await h.settle();
    expect((await h.app()).active_release_id).toBe(release2);
    expect((await h.service()).state).toBe("running");
  });

  test("clearing a hold without a queued op restores the active release", async () => {
    const h = await harness();
    const releaseId = await h.deployLive();
    await h.store.containerServices.setHold(h.appId, true);
    await h.settle();
    await h.store.containerServices.setHold(h.appId, false);
    await h.settle();
    const row = await h.service();
    expect([row.state, row.serving_release_id, row.op_kind]).toEqual(["running", releaseId, "restore"]);
  });

  test("the operator's hold script refuses non-container apps and audits what it does", async () => {
    const h = await harness();
    const staticApp = await h.createApp(h.api, "static-one");
    await h.deploy({ "index.html": "<h1>hi</h1>" }, staticApp);
    const refused = await containerHold(h.store, { app: staticApp, action: "on", operator: "ops@acme.com" });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("not a container app");

    await h.deployLive();
    const slug = (await h.app()).slug;
    expect((await containerHold(h.store, { app: slug, action: "on", operator: "ops@acme.com" })).ok).toBe(true);
    expect((await h.service()).maintenance_hold).toBe(1);
    await h.settle();
    const status = await containerHold(h.store, { app: h.appId, action: "status", operator: "" });
    expect(status.message).toContain("(confirmed STOPPED)");
    expect((await containerHold(h.store, { app: h.appId, action: "off", operator: "ops@acme.com" })).ok).toBe(true);
    await h.settle();
    expect((await h.service()).state).toBe("running");
    const audit = (await h.store.audit.listAppLogs(h.appId, 50)).filter((e) =>
      e.event_type.startsWith("app.maintenance_hold"),
    );
    expect(audit.map((e) => `${e.event_type} ${e.actor_email}`).sort()).toEqual([
      "app.maintenance_hold.off ops@acme.com",
      "app.maintenance_hold.on ops@acme.com",
    ]);

    expect(parseContainerHoldArgs(["--app", "x", "--on"])).toContain("--operator <email> is required");
    expect(parseContainerHoldArgs(["--app", "x", "--on", "--off", "--operator", "a@b.c"])).toContain("Usage");
    expect(parseContainerHoldArgs(["--app", "x", "--status"])).toEqual({ app: "x", action: "status", operator: "" });
  });

  test("config changes roll out as a fresh revision; a failing one goes back to the last good revision, unsynced", async () => {
    const h = await harness();
    await h.deployLive();
    h.ecs.behaviourFor = (td) => (td.environment["CRASH"] === "1" ? "crash" : undefined);
    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { CRASH: "0" });
    await h.settle();
    let row = await h.service();
    expect(row.synced_env_gen).toBe(row.env_gen);
    const good = (await h.store.containerServices.getTaskDef(row.serving_task_def_id))!;
    expect(h.ecs.revision(good.arn!).env["CRASH"]).toBe("0");

    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { CRASH: "1" });
    await h.settle();
    row = await h.service();
    expect(row.state).toBe("running");
    expect(row.serving_task_def_id).toBe(good.id); // the previous revision, with the previous environment
    expect(row.synced_env_gen).toBeLessThan(row.env_gen);
    expect(row.last_error).toContain("Applying the configuration change failed");
    expect((await h.route()).serving_token).toBe(good.token);
    const count = registrations(h).length;
    await h.rounds(10, 30_000);
    expect(registrations(h)).toHaveLength(count); // not retried until the config changes again

    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { CRASH: "0" });
    await h.settle();
    row = await h.service();
    expect(row.synced_env_gen).toBe(row.env_gen);
    expect(row.serving_task_def_id).not.toBe(good.id);
    expect(row.last_error).toBe("");
  });

  test("config and secrets a container's environment can't hold are refused with 413", async () => {
    const h = await harness();
    await h.deployLive();
    const res = await h.api("POST", `/v1/apps/${h.appId}/secrets`, { secrets: { BIG: "x".repeat(5_000) } });
    expect(res.status).toBe(413);
  });

  test("resume with a persisted ARN: a crash after registering never registers again", async () => {
    const h = await harness();
    h.ecs.failNext.set("ensureService", 1);
    const releaseId = await built(h);
    await h.reconcile();
    let row = await h.service();
    expect(row.next_op_kind).toBe("deploy");
    expect(row.last_error).toContain("ensureService failed");
    const td = (await h.store.containerServices.getTaskDef(row.next_task_def_id))!;
    expect(td.arn).not.toBeNull();

    h.clock.now += 20_000;
    await h.settle();
    expect(registrations(h)).toHaveLength(1);
    row = await h.service();
    expect(row.serving_task_def_id).toBe(td.id);
    expect((await h.app()).active_release_id).toBe(releaseId);
  });

  test("a crash between the revision's row and RegisterTaskDefinition registers again with the same token", async () => {
    const h = await harness();
    h.ecs.failNext.set("registerTaskDefinition", 1);
    await built(h);
    await h.reconcile();
    const row = await h.service();
    const td = (await h.store.containerServices.getTaskDef(row.next_task_def_id))!;
    expect(td.arn).toBeNull();
    h.clock.now += 20_000;
    await h.settle();
    expect(h.ecs.taskDefs.size).toBe(1);
    expect([...h.ecs.taskDefs.values()][0]!.servingToken).toBe(td.token);
    expect((await h.service()).serving_task_def_id).toBe(td.id);
  });

  test("another control-plane task resumes a rollout from the database", async () => {
    const h = await harness();
    await h.deployLive();
    const release2 = await built(h);
    await h.rounds(2);
    expect((await h.service()).phase).toBe("starting");
    // This task goes away; a fresh one (no memory of the rollout) carries on.
    const other = h.newRuntime();
    for (let i = 0; i < 6; i++) {
      await h.reconcile(other);
      h.ecs.advance();
      h.clock.now += 5_000;
    }
    expect((await h.app()).active_release_id).toBe(release2);
    expect(registrations(h)).toHaveLength(2);
  });

  test("a worker that lost its lease aborts before its next AWS write", async () => {
    const h = await harness();
    h.ecs.hooks.set("registerTaskDefinition", async () => {
      await h.store.db.run(
        "UPDATE container_services SET lease_owner = 'someone-else', lease_until = ? WHERE app_id = ?",
        h.clock.now + 90_000,
        h.appId,
      );
    });
    await built(h);
    await h.reconcile();
    expect(h.ecs.calls).toHaveLength(1); // the registration, then nothing
    expect((await h.service()).phase).toBe("idle");
  });

  // Council round 1 (GPT's reproduction): a late stale write while the app is stopped must not run it indefinitely.
  test("idle: a late stale write that starts the app is undone and reported (back through confirmed STOPPED)", async () => {
    const h = await harness();
    await h.deployLive();
    expect((await h.api("POST", `/v1/apps/${h.appId}/quarantine`)).status).toBe(200);
    await h.settle();
    await h.afterGrace();
    expect((await h.service()).capacity_reserved).toBe(0);
    const name = await h.serviceName();

    // A control-plane task that lost its lease long ago finally sends its UpdateService.
    h.ecs.applyUpdate({ serviceName: name, desiredCount: 1 });
    h.ecs.advance();
    h.ecs.advance();
    expect(h.ecs.running(name)).toHaveLength(1);
    h.clock.now += 10 * 60_000; // the longest idle poll interval
    await h.reconcile();
    expect(h.ecs.calls.slice(-2)).toEqual([`UpdateService ${name} desired=0`, expect.stringMatching(/^StopTask /)]);
    let row = await h.service();
    expect(row.last_error).toContain("meant to be stopped");
    await h.settle();
    row = await h.service();
    expect([row.phase, row.desired_count, row.capacity_reserved]).toEqual(["idle", 0, 0]);
    expect(h.ecs.running(name)).toHaveLength(0);
    // And it stays stopped.
    await h.rounds(10, 30_000);
    expect(h.ecs.running(name)).toHaveLength(0);
  });

  test("starting: drift goes back through confirmed STOPPED instead of being overwritten in place", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    const oldArn = [...h.ecs.taskDefs.keys()][0]!;
    await built(h);
    await h.rounds(2);
    let row = await h.service();
    expect(row.phase).toBe("starting");
    expect(row.deployment_id).not.toBe("");

    // A stale writer puts the old revision back (and scales it up) while the new one starts.
    h.ecs.applyUpdate({ serviceName: name, taskDefinitionArn: oldArn, desiredCount: 1 });
    h.ecs.advance();
    const before = h.ecs.calls.length;
    // Seen once: maybe ECS's read lag, so nothing happens yet; seen on the next pass too: drift.
    h.clock.now += 5_000;
    await h.reconcile();
    row = await h.service();
    expect([row.phase, row.start_drift_seen]).toEqual(["starting", 1]);
    expect(h.ecs.calls.slice(before)).toEqual([]);
    h.clock.now += 5_000;
    await h.reconcile();
    row = await h.service();
    expect(row.phase).toBe("stopping");
    expect(h.ecs.calls.slice(before)).toEqual([`UpdateService ${name} desired=0`]);
    expect(h.logs.some((l) => l.includes("starting → stopping: drift while starting: the service runs"))).toBe(true);
    await h.settle();
    const now = await tokens(h);
    expect(now.route).toBe(now.task);
    expect(h.ecs.revision(h.ecs.running(name)[0]!.taskDefinitionArn).releaseId).toBe((await h.app()).active_release_id);
  });

  // Council round 2 (GPT's reproduction): ECS accepted the forced start, but the control plane never learnt its id.
  test("a lost start response never forces another deployment before confirmed STOPPED", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    let armed = false;
    let crashed = false;
    const forcedWhileRunning: string[] = [];
    h.ecs.hooks.set("updateService", async () => {
      const call = h.ecs.calls.at(-1)!;
      if (!armed || !call.endsWith("force")) return;
      if (!crashed) {
        crashed = true;
        throw new Error("the control plane crashed before recording the deployment"); // ECS applied it already
      }
      if (h.ecs.running(name).length > 0) forcedWhileRunning.push(call);
    });
    const release2 = await built(h);
    armed = true;
    for (let i = 0; i < 10 && !crashed; i++) {
      await h.reconcile();
      if (crashed) break;
      h.ecs.advance();
      h.clock.now += 5_000;
    }
    expect(crashed).toBe(true);
    let row = await h.service();
    expect(row.start_requested_at).toBeGreaterThan(0);
    expect(row.deployment_id).toBe("");
    // The new deployment is at desired 0, but something (e.g. a stale writer) scales it up: ECS runs a task.
    h.ecs.applyUpdate({ serviceName: name, desiredCount: 1 });
    h.ecs.advance();
    h.ecs.advance();
    expect(h.ecs.running(name)).toHaveLength(1);

    const before = h.ecs.calls.length;
    h.clock.now += 5_000;
    await h.reconcile();
    expect(h.ecs.calls.slice(before)).toEqual([`UpdateService ${name} desired=0`]);
    row = await h.service();
    expect([row.phase, row.start_requested_at]).toEqual(["stopping", 0]);
    await h.settle();
    expect(forcedWhileRunning).toEqual([]);
    expect((await h.app()).active_release_id).toBe(release2);
  });

  test("starting: a single mismatching read (ECS lag) is not drift", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    const release2 = await built(h);
    await h.rounds(2);
    expect((await h.service()).deployment_id).not.toBe("");
    const before = h.ecs.calls.length;
    h.ecs.lagOnce = (observed) => ({
      ...observed,
      desiredCount: 0,
      deployments: observed.deployments.map((d) => ({ ...d, id: "ecs-svc/previous" })),
    });
    h.clock.now += 5_000;
    await h.reconcile();
    expect((await h.service()).start_drift_seen).toBe(1);
    h.clock.now += 5_000;
    await h.reconcile();
    expect((await h.service()).start_drift_seen).toBe(0);
    await h.settle();
    expect(h.ecs.calls.slice(before).some((c) => c.endsWith("desired=0"))).toBe(false);
    expect((await h.app()).active_release_id).toBe(release2);
    expect(name).toContain("easier-test-env-app-");
  });

  test("idle checks back off to 10 minutes; any change makes the next pass immediate", async () => {
    const h = await harness();
    await h.deployLive();
    expect((await h.api("POST", `/v1/apps/${h.appId}/quarantine`)).status).toBe(200);
    await h.settle();
    expect((await h.service()).idle_checks).toBe(1); // the first clean check: next one in 1 minute
    const intervals: number[] = [];
    for (let i = 0; i < 6; i++) {
      const row = await h.service();
      h.clock.now = Math.max(h.clock.now, row.retry_at);
      await h.reconcile();
      const next = await h.service();
      intervals.push((next.retry_at - h.clock.now) / 60_000);
    }
    expect(intervals).toEqual([2, 4, 8, 10, 10, 10]);
    expect((await h.api("POST", `/v1/apps/${h.appId}/resume`)).status).toBe(200);
    const row = await h.service();
    expect([row.retry_at, row.idle_checks]).toEqual([0, 0]);
  });

  // Council round 3 (GPT's reproduction): a deleted app must not be resurrected by a late stale write.
  test("a deleted app keeps its capped checks: a late stale write days later is stopped on the next one", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    expect((await h.api("DELETE", `/v1/apps/${h.appId}`)).status).toBe(200);
    await h.settle();
    await h.afterGrace();
    await h.rounds(8, 10 * 60_000);
    let row = await h.service();
    expect([row.phase, row.capacity_reserved]).toEqual(["idle", 0]);
    expect(row.retry_at - h.clock.now).toBeLessThanOrEqual(10 * 60_000);

    // Days later, a stale control-plane task's UpdateService lands.
    h.clock.now += 3 * 24 * 3_600_000;
    h.ecs.applyUpdate({ serviceName: name, desiredCount: 1 });
    h.ecs.advance();
    h.ecs.advance();
    expect(h.ecs.running(name)).toHaveLength(1);
    await h.reconcile(); // the next capped check is long due
    expect(h.ecs.calls.slice(-2)).toEqual([`UpdateService ${name} desired=0`, expect.stringMatching(/^StopTask /)]);
    await h.settle();
    row = await h.service();
    expect([row.phase, row.desired_count, row.capacity_reserved]).toEqual(["idle", 0, 0]);
    expect(row.last_error).toContain("meant to be stopped");
    expect(h.ecs.running(name)).toHaveLength(0);
  });

  // Council round 3: a definitive rejection of the forced start is reported, retried with backoff, then fails the start.
  test("a rejected forced start clears the marker, is reported, and fails the deploy after 5 attempts", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    const name = await h.serviceName();
    const release2 = await built(h);
    h.ecs.rejectForced = 5;
    for (let i = 0; i < 3; i++) await h.rounds(1);
    let row = await h.service();
    expect(row.phase).toBe("starting");
    expect(row.start_requested_at).toBe(0); // nothing was applied
    expect(row.start_attempts).toBe(1);
    expect(row.last_error).toBe(
      "Amazon ECS refused to start the app: InvalidParameterException: the service is being updated",
    );
    expect(h.ecs.calls.filter((c) => c === `UpdateService ${name} rejected`)).toHaveLength(1);

    await h.rounds(12, 60_000);
    expect(h.ecs.calls.filter((c) => c === `UpdateService ${name} rejected`)).toHaveLength(5);
    const build = (await h.store.builds.get(release2))!;
    expect(build.status).toBe("failed");
    expect(build.error).toContain("Amazon ECS refused to start the app");
    await h.settle();
    row = await h.service();
    expect([row.state, row.serving_release_id]).toEqual(["running", release1]);
    expect(row.last_error).toMatch(/^Deploy of release #2 failed\. Restored release #1/);
  });

  test("ambiguous start failures go through STOPPED each time and are bounded by the start's 10-minute window", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    const name = await h.serviceName();
    const forcedWhileRunning: string[] = [];
    h.ecs.hooks.set("updateService", async () => {
      const call = h.ecs.calls.at(-1)!;
      // ECS applied the update just now; any other task still up means it was forced blind.
      if (call.endsWith("force") && h.ecs.running(name).some((t) => !t.fresh && t.lastStatus !== "PENDING")) {
        forcedWhileRunning.push(call);
      }
    });
    const release2 = await built(h);
    h.ecs.ambiguousForced = 1_000;
    await h.rounds(60, 15_000);
    expect(forcedWhileRunning).toEqual([]);
    const build = (await h.store.builds.get(release2))!;
    expect(build.status).toBe("failed");
    expect(build.error).toContain("couldn't start the app within 10 minutes");
    h.ecs.ambiguousForced = 0;
    await h.settle();
    expect((await h.service()).serving_release_id).toBe(release1);
  });

  test("an older FAILED deployment doesn't fail the retry: the forced deployment is issued first and judged alone", async () => {
    const h = await harness();
    const releaseId = await h.deployLive();
    const name = await h.serviceName();
    h.ecs.behaviour.set(releaseId, "unhealthy");
    const task = h.ecs.running(name)[0]!;
    Object.assign(task, {
      lastStatus: "STOPPED",
      desiredStatus: "STOPPED",
      stopCode: "EssentialContainerExited",
      exitCode: 1,
    });
    await h.rounds(2, 30_000);
    h.clock.now += 10 * 60_000;
    await h.reconcile();
    expect((await h.service()).phase).toBe("failed");
    // ECS's circuit breaker marked the deployment FAILED, late (after every task it created).
    const svc = h.ecs.services.get(name)!;
    svc.deployment.rolloutState = "FAILED";
    svc.deployment.updatedAt = h.clock.now + 60_000;
    const failedDeployment = svc.deployment.id;

    h.ecs.behaviour.set(releaseId, "healthy");
    h.clock.now += 2 * 60_000;
    await h.settle();
    const row = await h.service();
    expect(row.state).toBe("running");
    expect(row.deployment_id).not.toBe(failedDeployment);
    expect(h.ecs.calls.filter((c) => c.endsWith("force")).length).toBeGreaterThanOrEqual(2);
  });

  // Council round 1 (GPT's reproduction): quarantine must survive a crash between the two writes.
  test("quarantine commits the app's state and the stop together; the loop also derives the stop from the state", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    // The stop can't be recorded: the state change rolls back with it.
    const preempt = h.store.containerServices.preemptStop.bind(h.store.containerServices);
    h.store.containerServices.preemptStop = async () => {
      throw new Error("database went away");
    };
    expect((await h.api("POST", `/v1/apps/${h.appId}/quarantine`)).status).toBe(500);
    expect((await h.app()).state).toBe("active");
    h.store.containerServices.preemptStop = preempt;

    // A state change that reached the database without its stop (e.g. written by an older control plane).
    await h.store.apps.setState(h.appId, "quarantined");
    expect((await h.service()).desired_count).toBe(1);
    h.clock.now += 30_000; // the steady app's next pass
    await h.settle();
    const row = await h.service();
    expect([row.phase, row.desired_count, row.op_kind]).toEqual(["idle", 0, "stop"]);
    expect(h.ecs.running(name)).toHaveLength(0);
  });

  test("deleting an app commits the deletion and the stop together", async () => {
    const h = await harness();
    await h.deployLive();
    expect((await h.api("DELETE", `/v1/apps/${h.appId}`)).status).toBe(200);
    const row = await h.service();
    expect([row.op_kind, row.desired_count]).toEqual(["stop", 0]);
  });

  test("a fresh reservation is in use before its build row exists (no release in between)", async () => {
    const h = await harness();
    await h.runtime.reserveCapacity(await h.app());
    // The loop runs before the deploy creates its build row.
    await h.rounds(3);
    expect((await h.service()).capacity_reserved).toBe(1);
    await h.afterGrace();
    expect((await h.service()).capacity_reserved).toBe(0);
  });

  /**
   * Runs passes until the start created its deployment. `beforeGate` runs inside the forced UpdateService (once ECS
   * applied it), i.e. before that pass's scale-up gate.
   */
  async function untilDeploymentCreated(h: Harness, beforeGate?: () => void) {
    if (beforeGate) {
      h.ecs.hooks.set("updateService", async () => {
        if (!h.ecs.calls.at(-1)!.endsWith(" force")) return;
        h.ecs.hooks.delete("updateService");
        beforeGate();
      });
    }
    let row = await h.service();
    for (let i = 0; i < 10; i++) {
      await h.reconcile();
      row = await h.service();
      if (row.phase === "starting" && row.deployment_id) break;
      h.ecs.advance();
      h.clock.now += 5_000;
    }
    expect(row.phase).toBe("starting");
    return row;
  }

  // Council round 5 (Opus; GPT reproduced it): with every deployment count at zero, a task ECS already wants stopped
  // can still be running its app (STOPPING, during its stop timeout).
  test("the scale-up waits until every task of another deployment is down (STOPPED or DEPROVISIONING)", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    await built(h);
    // E.g. started by a stale desiredCount=1 between confirmed STOPPED and the forced deployment, then replaced.
    let foreign!: ReturnType<FakeEcs["addTask"]>;
    const row = await untilDeploymentCreated(h, () => {
      foreign = h.ecs.addTask(name, {
        taskDefinitionArn: [...h.ecs.taskDefs.keys()][0]!,
        startedBy: "ecs-svc/stale",
        lastStatus: "STOPPING",
        desiredStatus: "STOPPED",
        stopCode: "ServiceSchedulerInitiated",
        stuck: true,
      });
    });
    expect(row.start_scaled).toBe(0);
    const svc = (await h.ecs.describeService(name))!;
    expect(svc.deployments.map((d) => [d.desiredCount, d.runningCount, d.pendingCount])).toEqual(
      svc.deployments.map(() => [0, 0, 0]),
    );
    const baseline = h.ecs.calls.length;
    const scaled = () => h.ecs.calls.slice(baseline).includes(`UpdateService ${name} desired=1`);
    for (const status of ["STOPPING", "DEACTIVATING", "RUNNING", "PENDING"]) {
      foreign.lastStatus = status;
      h.clock.now += 5_000;
      await h.reconcile();
      expect([status, scaled(), (await h.service()).phase]).toEqual([status, false, "starting"]);
      expect(h.logs.at(-1)).toContain(
        `waiting to scale deployment ${row.deployment_id} to 1: task ${foreign.taskArn.split("/").pop()} of another deployment is ${status}`,
      );
    }
    // Bounded like any stop: StopTask once the 5-minute stopping deadline passed.
    foreign.lastStatus = "STOPPING";
    h.clock.now += 5 * 60_000;
    await h.reconcile();
    expect(h.ecs.calls.slice(baseline)).toContain(`StopTask ${foreign.taskArn.split("/").pop()}`);
    expect(scaled()).toBe(false);

    // Down: the scale-up goes ahead once the service's older deployment left too (one ECS round here).
    foreign.lastStatus = "DEPROVISIONING";
    h.ecs.advance();
    h.clock.now += 5_000;
    await h.reconcile();
    expect(scaled()).toBe(true);
    foreign.lastStatus = "STOPPED";
    await h.settle();
    expect((await h.service()).state).toBe("running");
  });

  /** Runs passes (and ECS rounds) until the start scaled its deployment to 1. */
  async function untilScaled(h: Harness) {
    await untilDeploymentCreated(h);
    for (let i = 0; i < 5 && !(await h.service()).start_scaled; i++) {
      h.ecs.advance();
      h.clock.now += 5_000;
      await h.reconcile();
    }
    expect((await h.service()).start_scaled).toBe(1);
  }

  // Production canary (December 2026): ECS replaces such tasks on its own; going back through STOPPED looped.
  test("a stray (its app never started) that ECS is stopping after the scale-up is waited out (bounded)", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    await built(h);
    await untilScaled(h);
    const foreign = h.ecs.addTask(name, {
      taskDefinitionArn: [...h.ecs.taskDefs.keys()][0]!,
      startedBy: "ecs-svc/stale",
      lastStatus: "STOPPING",
      desiredStatus: "STOPPED",
      stopCode: "ServiceSchedulerInitiated",
      appRan: false,
      stuck: true,
    });
    const id = foreign.taskArn.split("/").pop();
    const baseline = h.ecs.calls.length;
    h.clock.now += 5_000;
    await h.reconcile();
    expect((await h.service()).phase).toBe("starting");
    expect(h.logs.at(-1)).toContain(`waiting out task ${id} of an older deployment (ecs-svc/stale; STOPPING`);
    // Past the bound it's still stopping: StopTask, and the start waits on (only a task meant to run goes back).
    h.clock.now += 91_000;
    await h.reconcile();
    expect((await h.service()).phase).toBe("starting");
    expect(h.ecs.calls.slice(baseline)).toEqual([`StopTask ${id}`]);
    foreign.lastStatus = "STOPPED";
    await h.settle();
    expect((await h.service()).state).toBe("running");
    expect(h.logs.some((l) => l.includes(`stray task ${id} gone after 96 s`))).toBe(true);
  });

  // Council round (Opus): single writer by orchestration. A task whose app ran may still be writing while it stops.
  test("a task of another deployment whose app ran, even while ECS replaces it, sends the start back through STOPPED", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    await built(h);
    await untilScaled(h);
    const foreign = h.ecs.addTask(name, {
      taskDefinitionArn: [...h.ecs.taskDefs.keys()][0]!,
      startedBy: "ecs-svc/stale",
      lastStatus: "STOPPING",
      desiredStatus: "STOPPED",
      stopCode: "ServiceSchedulerInitiated",
      stuck: true,
    });
    h.clock.now += 5_000;
    await h.reconcile();
    const row = await h.service();
    expect([row.phase, row.deployment_id, row.start_scaled]).toEqual(["stopping", "", 0]);
    expect(
      h.logs.some((l) => l.includes(`task ${foreign.taskArn.split("/").pop()} of another deployment is STOPPING`)),
    ).toBe(true);
    foreign.lastStatus = "STOPPED";
    await h.settle();
    expect((await h.service()).state).toBe("running");
  });

  test("a task of another deployment that runs (not being replaced) after the scale-up sends the start back through STOPPED", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    await built(h);
    await untilScaled(h);
    const foreign = h.ecs.addTask(name, {
      taskDefinitionArn: [...h.ecs.taskDefs.keys()][0]!,
      startedBy: "ecs-svc/stale",
      lastStatus: "RUNNING",
      desiredStatus: "RUNNING",
      stuck: true,
    });
    const baseline = h.ecs.calls.length;
    // Drift, acted on when seen on two passes in a row (one may be ECS's read lag).
    for (let i = 0; i < 2; i++) {
      h.clock.now += 5_000;
      await h.reconcile();
    }
    const row = await h.service();
    expect([row.phase, row.deployment_id, row.start_scaled]).toEqual(["stopping", "", 0]);
    expect(h.ecs.calls.slice(baseline)[0]).toBe(`UpdateService ${name} desired=0`);
    expect(h.logs.some((l) => l.includes("drift while starting: a task of another deployment is meant to run"))).toBe(
      true,
    );
    foreign.desiredStatus = "STOPPED";
    foreign.lastStatus = "STOPPED";
    await h.settle();
    expect((await h.service()).state).toBe("running");
  });

  test("a rejected scale-up is reported, retried with backoff, and fails the start after 5 attempts", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    const name = await h.serviceName();
    const release2 = await built(h);
    h.ecs.rejectScaleUp = 5;
    await untilDeploymentCreated(h);
    h.ecs.advance();
    h.clock.now += 5_000;
    await h.reconcile();
    let row = await h.service();
    expect([row.phase, row.start_scaled, row.start_attempts]).toEqual(["starting", 0, 1]);
    expect(row.last_error).toBe("Amazon ECS refused to start the app: ThrottlingException: Rate exceeded");
    await h.rounds(12, 60_000);
    expect(h.ecs.calls.filter((c) => c === `UpdateService ${name} rejected`)).toHaveLength(5);
    expect((await h.store.builds.get(release2))!.error).toContain("Amazon ECS refused to start the app");
    await h.settle();
    row = await h.service();
    expect([row.state, row.serving_release_id]).toEqual(["running", release1]);
    // The failed deploy says when the app was down.
    expect(row.last_error).toMatch(
      /^Deploy of release #2 failed\. Restored release #1; the app was unavailable from \S+ to \S+$/,
    );
  });

  /** Passes until the start completes, while it's starting and its task is HEALTHY in ECS, and the log of them. */
  async function passesHealthyInEcs(h: Harness, name: string) {
    const healthy = () =>
      h.ecs.running(name).some((t) => t.healthStatus === "HEALTHY" && t.desiredStatus === "RUNNING");
    const logged = h.logs.length;
    let passes = 0;
    for (let i = 0; i < 20; i++) {
      await h.reconcile();
      const phase = (await h.service()).phase;
      if (phase === "steady") break;
      if (phase === "starting" && healthy()) passes++;
      h.ecs.advance();
      h.clock.now += 5_000;
    }
    return { passes, logs: h.logs.slice(logged) };
  }

  // Cold start (item 4b.2, part A): on ECS the deployment was COMPLETED 1.5–3 minutes after the task was HEALTHY.
  // Canary (December 2026): Cloud Map's HEALTHY came ~45–55 s after ECS's, while its DNS answered the task (the only
  // record of the name) from its registration on.
  test("a start completes once its task is healthy and Cloud Map's DNS answers it, before ECS completes the deployment", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    h.ecs.discoveryLag = 100;
    const release2 = await built(h);
    const { passes } = await passesHealthyInEcs(h, name);
    // The pass that sees it HEALTHY in ECS completes: registered as the service's only instance, it's answered.
    expect(passes).toBe(0);
    const row = await h.service();
    expect([row.phase, row.state, row.serving_release_id]).toEqual(["steady", "running", release2]);
    expect((await h.app()).active_release_id).toBe(release2);
    expect((await h.ecs.describeService(name))!.deployments[0]!.rolloutState).toBe("IN_PROGRESS");
    expect(
      h.logs.some((l) =>
        l.includes(`of deployment ${row.deployment_id} is healthy (Cloud Map's only instance, UNHEALTHY: its DNS`),
      ),
    ).toBe(true);
  });

  test("with another instance in Cloud Map, a start waits for Cloud Map's HEALTHY, and logs the wait once", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    h.ecs.discoveryLag = 2;
    // A registration Cloud Map still has (Route 53 would answer only it while ours is unhealthy).
    h.ecs.discoveryInstances.set("stale-task", "HEALTHY");
    await built(h);
    const { passes, logs } = await passesHealthyInEcs(h, name);
    expect(passes).toBe(2);
    const row = await h.service();
    expect(row.phase).toBe("steady");
    const waits = logs.filter((l) => l.includes("is HEALTHY in ECS"));
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatch(
      /is HEALTHY in ECS \d+ s into the start \(path forced\); still waiting: it is UNHEALTHY in Cloud Map, which also lists stale-task HEALTHY$/,
    );
    expect(logs.some((l) => /is healthy \(healthy in Cloud Map; 10 s after ECS reported it HEALTHY\)$/.test(l))).toBe(
      true,
    );
  });

  // Council round 1 (GPT, seen live): with no instance registered, AWS answers GetInstancesHealthStatus with
  // InstanceNotFound. That is "not listed yet", not an unreadable health.
  test("a start waits while Cloud Map doesn't list its task yet (InstanceNotFound), not counting failed reads", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    h.ecs.discoveryUnlisted = true;
    await built(h);
    const arn = (await h.service()).discovery_service_arn;
    await expect(h.ecs.discoveryHealth(arn)).rejects.toMatchObject({ code: "InstanceNotFound" });
    const task = await untilHealthyTask(h, name);
    await h.rounds(2);
    expect((await h.service()).phase).toBe("starting");
    const id = task.taskArn.split("/").pop();
    expect(h.logs.filter((l) => l.includes(`task ${id} is HEALTHY in ECS`))).toHaveLength(1);
    expect(h.logs.some((l) => l.endsWith("still waiting: Cloud Map doesn't list it yet"))).toBe(true);
    expect(h.logs.some((l) => l.includes("Cloud Map health unavailable"))).toBe(false);
    // A real failure after those reads is the first in a row.
    h.ecs.discoveryError = new AwsRequestError("ThrottlingException: Rate exceeded", 400, "ThrottlingException");
    await h.rounds(1);
    expect(h.logs.filter((l) => l.includes("Cloud Map health unavailable")).at(-1)).toContain("1 failed reads in a row");
    h.ecs.discoveryError = null;
    h.ecs.discoveryUnlisted = false;
    await h.rounds(1);
    expect((await h.service()).phase).toBe("steady");
  });

  test("CloudMapOnlyInstance=disabled: a start waits for Cloud Map's HEALTHY even as its only instance", async () => {
    const h = await harness({ cloudMapOnlyInstance: false });
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    h.ecs.discoveryLag = 2;
    await built(h);
    const { passes, logs } = await passesHealthyInEcs(h, name);
    expect(passes).toBe(2);
    expect((await h.service()).phase).toBe("steady");
    expect(logs.some((l) => l.endsWith("(CloudMapOnlyInstance disabled: waiting for HEALTHY)"))).toBe(true);
    expect(logs.some((l) => /is healthy \(healthy in Cloud Map; 10 s after ECS reported it HEALTHY\)$/.test(l))).toBe(
      true,
    );
  });

  // Council round 1 (Opus): a start that ends without completing leaves no wait behind.
  test("a start past its ceiling while waiting on Cloud Map clears its wait", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    h.ecs.discoveryUnlisted = true;
    await built(h);
    await untilHealthyTask(h, name);
    const waits = (h.runtime as unknown as { healthyWaits: Map<string, unknown> }).healthyWaits;
    expect(waits.has(h.appId)).toBe(true);
    h.clock.now += 11 * 60_000;
    await h.reconcile();
    const row = await h.service();
    expect(row.phase).not.toBe("starting");
    expect(row.last_error).toContain("didn't become healthy within 10 minutes");
    expect(waits.has(h.appId)).toBe(false);
  });

  test("without Cloud Map's health (e.g. IAM not updated yet), a start completes when ECS completes the deployment", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    h.ecs.discoveryError = new AwsRequestError("AccessDeniedException: not authorized", 400, "AccessDeniedException");
    const release2 = await built(h);
    await h.rounds(8);
    expect(h.ecs.running(name).filter((t) => t.healthStatus === "HEALTHY")).toHaveLength(1);
    expect((await h.service()).phase).toBe("starting");
    const unavailable = () => h.logs.filter((l) => l.includes("Cloud Map health unavailable"));
    expect(unavailable()).toHaveLength(1);
    // Logged again every 20th failed read in a row, not on every 3-second pass.
    for (let i = 0; i < 40 && h.ecs.discoveryReads < 20; i++) {
      h.clock.now += 5_000;
      await h.reconcile();
    }
    expect(h.ecs.discoveryReads).toBe(20);
    expect(unavailable()).toHaveLength(2);
    expect(unavailable()[1]).toContain("20 failed reads in a row");
    h.ecs.holdRollout = false;
    const row = await h.settle();
    expect([row.phase, row.serving_release_id]).toEqual(["steady", release2]);
    expect(h.logs.some((l) => l.includes("is healthy (deployment completed)"))).toBe(true);
  });

  test("a healthy task completes the start only while it is the service's only task", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    await built(h);
    await untilScaled(h);
    expect((await h.service()).phase).toBe("starting");
    // A task of our own deployment, alongside ours (not foreign, so only the single-task check stands in the way).
    const row = await h.service();
    const extra = h.ecs.addTask(name, {
      taskDefinitionArn: (await h.store.containerServices.getTaskDef(row.target_task_def_id))!.arn!,
      startedBy: row.deployment_id,
      lastStatus: "STOPPING",
      desiredStatus: "STOPPED",
      stuck: true,
    });
    for (let i = 0; i < 3; i++) {
      h.ecs.advance();
      h.clock.now += 5_000;
      await h.reconcile();
    }
    expect(h.ecs.running(name).filter((t) => t.healthStatus === "HEALTHY")).toHaveLength(1);
    expect((await h.service()).phase).toBe("starting");
    extra.lastStatus = "STOPPED";
    h.clock.now += 5_000;
    await h.reconcile();
    expect((await h.service()).phase).toBe("steady");
  });

  /** Runs rounds until our deployment's task is RUNNING and HEALTHY (Cloud Map not listing it yet); returns it. */
  async function untilHealthyTask(h: Harness, name: string) {
    for (let i = 0; i < 20; i++) {
      await h.rounds(1);
      const row = await h.service();
      const task = h.ecs.running(name).find((t) => t.startedBy === row.deployment_id && t.healthStatus === "HEALTHY");
      if (row.phase === "starting" && task) return task;
    }
    throw new Error("no healthy task of the start's deployment");
  }

  // Council round on 5ab3ef2 (GPT, reproduced): ECS may already want the task stopped while Cloud Map still has it.
  test("a healthy task ECS already wants stopped never completes the start", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    h.ecs.discoveryUnlisted = true;
    const release2 = await built(h);
    const task = await untilHealthyTask(h, name);
    task.desiredStatus = "STOPPED";
    task.stopCode = "ServiceSchedulerInitiated";
    h.ecs.discoveryUnlisted = false;
    const logged = h.logs.length;
    expect(await h.ecs.discoveryHealth((await h.service()).discovery_service_arn)).toEqual({
      [task.taskArn.split("/").pop()!]: "HEALTHY",
    });
    for (let i = 0; i < 3; i++) {
      h.clock.now += 5_000;
      await h.reconcile();
    }
    expect((await h.service()).phase).toBe("starting");
    expect((await h.app()).active_release_id).not.toBe(release2);
    expect(h.logs.slice(logged).some((l) => l.includes("is healthy ("))).toBe(false);
  });

  // Council round on 5ab3ef2 (Sonnet): a task that is down doesn't count against "the only task", as for the gate.
  test("a lingering DEPROVISIONING task of an older deployment doesn't hold back the completion", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    h.ecs.discoveryUnlisted = true;
    const release2 = await built(h);
    await untilHealthyTask(h, name);
    h.ecs.addTask(name, {
      taskDefinitionArn: [...h.ecs.taskDefs.keys()][0]!,
      startedBy: "ecs-svc/older",
      lastStatus: "DEPROVISIONING",
      desiredStatus: "STOPPED",
      stopCode: "ServiceSchedulerInitiated",
    });
    h.ecs.discoveryUnlisted = false;
    h.clock.now += 5_000;
    await h.reconcile();
    const row = await h.service();
    expect([row.phase, row.serving_release_id]).toEqual(["steady", release2]);
  });

  test("ECS failing the deployment after an early completion restores the app through confirmed STOPPED", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    h.ecs.holdRollout = true;
    const release2 = await built(h);
    let row = await h.settle();
    expect([row.phase, row.serving_release_id]).toEqual(["steady", release2]);
    const failed = h.ecs.services.get(name)!.deployment;
    expect(failed.rolloutState).toBe("IN_PROGRESS");
    failed.rolloutState = "FAILED";
    failed.reason = "ECS deployment circuit breaker: tasks failed to start.";
    const baseline = h.ecs.calls.length;
    h.clock.now += 30_000;
    await h.reconcile();
    row = await h.service();
    expect([row.op_kind, row.phase, row.state]).toEqual(["restore", "stopping", "restarting"]);
    expect(h.ecs.calls.slice(baseline)).toEqual([`UpdateService ${name} desired=0`]);
    expect(
      h.logs.some((l) => l.includes(`Amazon ECS failed deployment ${failed.id}: ECS deployment circuit breaker`)),
    ).toBe(true);
    h.ecs.holdRollout = false;
    row = await h.settle();
    expect([row.phase, row.state, row.serving_release_id]).toEqual(["steady", "running", release2]);
    expect(row.deployment_id).not.toBe(failed.id);
    expect((await h.app()).active_release_id).toBe(release2);
  });

  test("a pending start is polled every 3 s ± 0.5 s, for at most fastPollLimit apps at once (others every 5 s)", async () => {
    const h = await harness({ fastPollLimit: 1, random: () => 0.5 });
    const second = await h.createApp(h.api, "second-app");
    await built(h);
    await built(h, undefined, second);
    for (let i = 0; i < 10; i++) {
      await h.reconcile();
      const rows = await Promise.all([h.service(), h.service(second)]);
      if (rows.every((r) => r.start_scaled === 1)) break;
      h.ecs.advance();
      h.clock.now += 5_000;
    }
    const rows = await Promise.all([h.service(), h.service(second)]);
    expect(rows.map((r) => r.start_scaled)).toEqual([1, 1]);
    expect(rows.map((r) => r.retry_at - h.clock.now).sort()).toEqual([3_000, 5_000]);

    const jittered = await harness();
    await built(jittered);
    for (let i = 0; i < 10; i++) {
      await jittered.reconcile();
      if ((await jittered.service()).start_scaled) break;
      jittered.ecs.advance();
      jittered.clock.now += 5_000;
    }
    const delay = (await jittered.service()).retry_at - jittered.clock.now;
    expect(delay).toBeGreaterThanOrEqual(2_500);
    expect(delay).toBeLessThanOrEqual(3_500);
  });

  // Canary on real ECS: a wrong-port release took two health-check failures (and the 10-minute ceiling) to fail.
  test("the first health-check failure stop fails the start, with a hint about $PORT", async () => {
    const h = await harness();
    await h.deployLive();
    const name = await h.serviceName();
    const release2 = await built(h);
    h.ecs.behaviour.set(release2, "unhealthy");
    await h.rounds(4);
    const row = await h.service();
    expect([row.phase, row.start_scaled]).toEqual(["starting", 1]);
    const target = (await h.store.containerServices.getTaskDef(row.target_task_def_id))!.arn!;
    // As on ECS: the task's own health reads UNKNOWN once stopped; the app container's reads UNHEALTHY.
    h.ecs.addTask(name, {
      taskDefinitionArn: target,
      startedBy: row.deployment_id,
      lastStatus: "STOPPING",
      desiredStatus: "STOPPED",
      healthStatus: "UNKNOWN",
      appHealth: "UNHEALTHY",
      stopCode: "ServiceSchedulerInitiated",
      stoppedReason: "Task failed container health checks",
    });
    h.clock.now += 5_000;
    await h.reconcile();
    expect((await h.store.builds.get(release2))!.error).toBe(
      "The release failed to start: The app failed its health checks; the app must listen on $PORT (8080)",
    );
  });

  test("a release that doesn't listen on $PORT fails at its first health-check failure and is restored", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    const name = await h.serviceName();
    const deployments = h.ecs.deploymentsCreated;
    const release2 = await built(h);
    h.ecs.behaviour.set(release2, "health-check-failure");
    const started = h.clock.now;
    await h.settle();
    expect((await h.store.builds.get(release2))!.error).toContain("failed its health checks");
    const row = await h.service();
    expect([row.state, row.serving_release_id]).toEqual(["running", release1]);
    // One deployment for the failed start, one for the restore; no pending task replaced; well within the window.
    expect(h.ecs.deploymentsCreated - deployments).toBe(2);
    expect(h.ecs.abortedPending).toEqual([]);
    expect(h.clock.now - started).toBeLessThan(5 * 60_000);
    expect(name).toContain("easier-test-env-app-");
  });

  test("every phase transition and ECS write is logged", async () => {
    const h = await harness();
    await h.deployLive();
    const lines = h.logs.join("\n");
    expect(lines).toMatch(/RegisterTaskDefinition → :1 \(deploy of rel_/);
    expect(lines).toMatch(
      /UpdateService td=:1 desired=0 force=true → deployment ecs-svc\/\d+ \(start deploy: new deployment/,
    );
    expect(lines).toMatch(/UpdateService desired=1 → deployment ecs-svc\/\d+ \(start deploy: scale deployment ecs-svc/);
    expect(lines).toContain("deploy op idle → stopping");
    expect(lines).toContain("deploy op stopping → starting");
    expect(lines).toMatch(/deploy op starting → steady \[updating → running\]/);
  });

  test("the same op queued again keeps the revision already registered for it", async () => {
    const h = await harness();
    await h.deployLive();
    h.ecs.failNext.set("ensureService", 1);
    const name = await h.serviceName();
    h.ecs.services.delete(name); // so ensureService runs (and fails once) after the registration
    h.ecs.tasks.delete(name);
    const release2 = await built(h);
    await h.reconcile();
    const first = (await h.service()).next_task_def_id;
    expect(first).not.toBe("");
    // Queued again (e.g. re-derived from its build): same op, same revision.
    await h.store.containerServices.queue(h.store.db, h.appId, {
      kind: "deploy",
      releaseId: release2,
      actorId: "system",
      actorType: "system",
    });
    expect((await h.service()).next_task_def_id).toBe(first);
    h.clock.now += 20_000;
    await h.settle();
    expect(registrations(h)).toHaveLength(2);
    expect((await h.service()).serving_task_def_id).toBe(first);
  });

  test("the task size follows resources.memory (valid Fargate combinations)", async () => {
    const h = await harness();
    const sizes: Array<[string | null, number, number]> = [
      [null, 256, 512],
      ["512mb", 256, 512],
      ["1gb", 512, 1024],
      ["2gb", 1024, 2048],
    ];
    for (const [memory, cpu, memoryMiB] of sizes) {
      const files: Record<string, string> = { "server.ts": SQLITE_SERVER };
      if (memory) files["easier.toml"] = `[resources]\nmemory = "${memory}"\n`;
      await h.deployLive(files);
      const td = h.ecs.taskDefs.get([...h.ecs.taskDefs.keys()].at(-1)!)!;
      expect([memory, td.cpu, td.memoryMiB]).toEqual([memory, cpu, memoryMiB]);
    }
  });

  test("the Lambda runtime never times out a container rollout waiting behind another op", async () => {
    const h = await harness();
    await h.deployLive();
    await h.store.containerServices.setHold(h.appId, true);
    await h.settle();
    const release2 = await built(h);
    await h.reconcile();
    expect((await h.store.builds.get(release2))!.status).toBe("deploying");
    await h.store.db.run(
      "UPDATE release_builds SET updated_at = ?, created_at = ? WHERE release_id = ?",
      "2000-01-01T00:00:00.000Z",
      "2000-01-01T00:00:00.000Z",
      release2,
    );
    await h.lambda.tick();
    await h.lambda.idle();
    expect((await h.store.builds.get(release2))!.status).toBe("deploying");
  });

  test("no API payload carries the serving token; the runtime's error is for editors only", async () => {
    const h = await harness();
    const release1 = await h.deployLive();
    await h.deployLive();
    expect((await h.app()).container_token).not.toBe("");
    const responses = [
      await h.api("GET", "/v1/apps"),
      await h.api("GET", `/v1/apps/${h.appId}/status`),
      await h.api("PATCH", `/v1/apps/${h.appId}`, { slug: "renamed-sqlite-app" }),
      await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: release1 }),
      await h.api("POST", `/v1/apps/${h.appId}/quarantine`),
      await h.api("POST", `/v1/apps/${h.appId}/resume`),
    ];
    for (const res of responses) {
      const text = await res.text();
      expect([res.status, text.includes("container_token")]).toEqual([res.status, false]);
      expect(res.status).toBeLessThan(300);
    }

    await h.store.containerServices.patch(h.store.db, h.appId, {
      last_error: "Deploy of release #3 failed: secret-ish",
    });
    const shared = await h.api("PUT", `/v1/apps/${h.appId}/shares`, { grant: { email: "bob@acme.com", role: "user" } });
    expect(shared.status).toBe(200);
    const bob = await h.login("bob@acme.com");
    const asViewer = (await (await bob("GET", `/v1/apps/${h.appId}/status`)).json()) as Record<string, any>;
    expect(asViewer["runtime"].last_error).toBeNull();
    expect((await h.status())["runtime"].last_error).toContain("secret-ish");
  });

  test("the allowlist decides who may deploy SQLite apps: empty is nobody, `*` everyone", async () => {
    for (const [allowlist, status] of [
      [undefined, 422],
      ["", 422],
      ["bob@acme.com", 422],
      ["*", 202],
      ["alice@acme.com", 202],
    ] as const) {
      const h = await harness({ allowlist });
      const { res, body } = await h.deploy({ "server.ts": SQLITE_SERVER });
      expect([allowlist, res.status]).toEqual([allowlist, status]);
      if (status === 422) expect(body["error"]).toBe("persistent_storage_unavailable");
    }
  });

  const STREAMLIT_FILES = {
    "app.py": "import streamlit as st\nst.title('Hello')\n",
    "requirements.txt": "streamlit==1.40.0\n",
  };

  test("a Streamlit app (no SQLite) runs on the container tier, and a redeploy keeps it there", async () => {
    const h = await harness();
    const first = await h.deploy(STREAMLIT_FILES);
    expect(first.res.status).toBe(202);
    expect(first.body["release"].runtime_tier).toBe("container");
    expect(first.body["release"].db_engine).toBe("none");
    expect((await h.service()).capacity_reserved).toBe(1);
    h.builder.finish(first.body["release"].id, "SUCCEEDED");
    await h.settle();
    expect(await h.app()).toMatchObject({ runtime_tier: "container", db_engine: "none" });
    expect((await h.route()).container_state).toBe("running");

    // A second Streamlit release, and a plain Python one (the app stays on ECS: a Lambda release would leave its task
    // running), both on the container tier.
    for (const files of [{ ...STREAMLIT_FILES, "app.py": "import streamlit as st\nst.title('v2')\n" }, { "app.py": "print('plain')\n" }]) {
      const release = await h.deployLive(files);
      expect((await h.store.releases.get(h.appId, release))!.runtime_tier).toBe("container");
      expect(await h.app()).toMatchObject({ runtime_tier: "container", db_engine: "none", active_release_id: release });
    }
  });

  test("a Python app without Streamlit or SQLite stays a Lambda app", async () => {
    const h = await harness();
    const { res, body } = await h.deploy({ "app.py": "print('plain')\n", "requirements.txt": "flask\n" });
    expect(res.status).toBe(202);
    expect(body["release"].runtime_tier).toBe("serverless");
    expect(await h.service().catch(() => null)).toBeNull();
  });

  test("Streamlit and Gradio apps are refused with 422 websocket_runtime_unavailable where containers aren't allowed", async () => {
    const h = await harness({ allowlist: "bob@acme.com" });
    const cases: Array<Record<string, string>> = [
      STREAMLIT_FILES,
      { "app.py": "import gradio as gr\n" },
      { "app.py": "x = 1\n", "pyproject.toml": '[project]\ndependencies = ["gradio>=4"]\n' },
    ];
    for (const files of cases) {
      const { res, body } = await h.deploy(files);
      expect(res.status).toBe(422);
      expect(body["error"]).toBe("websocket_runtime_unavailable");
      expect(body["message"]).toContain("WebSockets");
    }
    expect(await h.store.releases.list(h.appId)).toHaveLength(0);
    // SQLite keeps its own refusal.
    const sqlite = await h.deploy({ "server.ts": SQLITE_SERVER });
    expect(sqlite.body["error"]).toBe("persistent_storage_unavailable");
  });

  /** A plain Python (Lambda) release of `h`'s app, built and live. */
  const lambdaLive = async (h: Harness) => {
    // The harness's builder refuses Lambda calls (no test needed them); this app's function deploys.
    let versions = 0;
    h.builder.ensureExecutionRole = async () => ({ roleArn: "arn:aws:iam::123456789012:role/fn" });
    h.builder.deployFunction = async () => ({
      versionArn: `arn:aws:lambda:eu-west-1:123456789012:function:fn:${++versions}`,
    });
    const { res, body } = await h.deploy({ "app.py": "print('plain')\n", "requirements.txt": "flask\n" });
    expect(res.status).toBe(202);
    h.builder.finish(body["release"].id, "SUCCEEDED");
    await h.reconcile();
    expect(await h.app()).toMatchObject({ runtime_tier: "serverless", active_release_id: body["release"].id });
    return body["release"].id as string;
  };

  test("an existing Lambda app redeployed with Streamlit moves to containers, and can't roll back to its Lambda release", async () => {
    const h = await harness();
    const lambdaRelease = await lambdaLive(h);
    expect(await h.service().catch(() => null)).toBeNull();

    const { res, body } = await h.deploy(STREAMLIT_FILES);
    expect(res.status).toBe(202);
    expect(body["release"].runtime_tier).toBe("container");
    // Capacity is reserved at deploy time; the Lambda release keeps serving until the new one is built and live.
    expect((await h.service()).capacity_reserved).toBe(1);
    expect(await h.app()).toMatchObject({ runtime_tier: "serverless", active_release_id: lambdaRelease });
    h.builder.finish(body["release"].id, "SUCCEEDED");
    await h.settle();
    expect(await h.app()).toMatchObject({ runtime_tier: "container", active_release_id: body["release"].id });
    expect((await h.route()).container_state).toBe("running");

    const rollback = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: lambdaRelease });
    expect(rollback.status).toBe(409);
    expect(((await rollback.json()) as Record<string, string>)["error"]).toBe("cross_runtime_rollback");
    expect((await h.app()).active_release_id).toBe(body["release"].id);
  });

  test("a refused capacity reservation leaves the Lambda app serving", async () => {
    const h = await harness({ perEnvironment: 1 });
    const bob = await h.login("bob@acme.com");
    const bobs = await h.createApp(bob, "bobs-app");
    await h.deployLive(undefined, bobs, bob); // takes the environment's only slot
    const lambdaRelease = await lambdaLive(h);

    const refused = await h.deploy(STREAMLIT_FILES);
    expect(refused.res.status).toBe(409);
    expect(refused.body["error"]).toBe("container_capacity_reached");
    expect(await h.app()).toMatchObject({ runtime_tier: "serverless", active_release_id: lambdaRelease });
    expect(await h.store.releases.list(h.appId)).toHaveLength(1);
    expect((await h.service().catch(() => null))?.capacity_reserved ?? 0).toBe(0);
  });

  test("a container app whose owner can no longer use containers isn't moved to Lambda: the server deploy is refused", async () => {
    const h = await harness({ allowlist: "bob@acme.com" });
    const bob = await h.login("bob@acme.com");
    const appId = await h.createApp(bob, "bobs-streamlit");
    const live = await h.deployLive(STREAMLIT_FILES, appId, bob);
    expect(await h.app(appId)).toMatchObject({ runtime_tier: "container", active_release_id: live });
    // Bob's app changes hands (carol isn't on the container allowlist), and bob keeps editing it.
    await h.login("carol@acme.com");
    expect((await bob("PUT", `/v1/apps/${appId}/shares`, { grant: { email: "alice@acme.com", role: "editor" } })).status).toBe(200);
    await h.store.db.run("UPDATE apps SET owner_email = ? WHERE id = ?", "carol@acme.com", appId);

    // A plain Python release would have been built for Lambda, leaving the ECS task and its slot running forever.
    const plain = await h.deploy({ "app.py": "print('plain')\n" }, appId);
    expect(plain.res.status).toBe(422);
    expect(plain.body["error"]).toBe("container_runtime_unavailable");
    expect(plain.body["message"]).toContain("containers");
    // Streamlit and SQLite releases get the same, accurate reason: the app is on containers and can't use them now.
    expect((await h.deploy(STREAMLIT_FILES, appId)).body["error"]).toBe("container_runtime_unavailable");
    expect((await h.deploy({ "server.ts": SQLITE_SERVER }, appId)).body["error"]).toBe("container_runtime_unavailable");
    expect(await h.app(appId)).toMatchObject({ runtime_tier: "container", active_release_id: live });
    expect(await h.store.releases.list(appId)).toHaveLength(1);
    expect((await h.route(appId)).container_state).toBe("running");
    // A static deploy is how it leaves the tier (it stops the task).
    expect((await h.deploy({ "index.html": "<p>static</p>" }, appId)).res.status).toBe(200);
    expect((await h.app(appId)).runtime_tier).toBe("static");
  });

  test("a rollback from a container Streamlit release to a Lambda one is refused", async () => {
    const h = await harness();
    const streamlit = await h.deployLive(STREAMLIT_FILES);
    const lambdaRelease = await h.store.releases.create(await h.app(), await h.alice(), { "app.py": new TextEncoder().encode("print('x')\n") }, {
      actorType: "human",
    });
    await h.store.db.run("UPDATE releases SET activated_at = ? WHERE id = ?", new Date().toISOString(), lambdaRelease.id);
    const res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: lambdaRelease.id });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Record<string, string>)["error"]).toBe("cross_runtime_rollback");
    expect((await h.app()).active_release_id).toBe(streamlit);
  });

  test("only AWS's 4xx answers (throttling included) count as definitive rejections", () => {
    const cases: Array<[unknown, boolean]> = [
      [new AwsRequestError("AccessDeniedException: no", 400, "AccessDeniedException"), true],
      [new AwsRequestError("ThrottlingException: slow down", 429, "ThrottlingException"), true],
      [new AwsRequestError("ClientException: bad", undefined, "ClientException"), true],
      [new AwsRequestError("ServerException: oops", 500, "ServerException"), false],
      [new AwsRequestError("socket hang up"), false],
      [new AwsRequestError("TimeoutError: timed out", undefined, "TimeoutError"), false],
      [new Error("InvalidParameterException: not from AWS"), false],
    ];
    for (const [err, definitive] of cases)
      expect([String(err), isDefinitiveRejection(err)]).toEqual([String(err), definitive]);
  });

  test("loading the configuration requires shim >= 0.2.0 and the Lambda runtime", () => {
    expect(shimAtLeast("0.2.0")).toBe(true);
    expect(shimAtLeast("0.10.0")).toBe(true);
    expect(shimAtLeast("0.1.9")).toBe(false);
    expect(shimAtLeast("")).toBe(false);
    const env = {
      EASIER_DYNAMIC_RUNTIME: "lambda",
      EASIER_DEFAULT_ENV_ID: "hosted-dev",
      EASIER_ENV_ROLE_ARN: "arn:aws:iam::123456789012:role/EasierControlPlaneRole-hosted-dev",
      EASIER_ENV_EXTERNAL_ID: "x".repeat(16),
      EASIER_BUILD_PROJECT: "easier-hosted-dev-builder",
      EASIER_ECR_REPOSITORY_URI: "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-hosted-dev/apps",
      EASIER_S3_BUCKET: "bucket",
      EASIER_APP_BOUNDARY_ARN: "arn:aws:iam::123456789012:policy/b",
      EASIER_CONTAINER_RUNTIME: "ecs",
      EASIER_CONTAINER_SUBNETS: "subnet-a, subnet-b",
      EASIER_CONTAINER_SECURITY_GROUP: "sg-1",
      EASIER_CONTAINER_NAMESPACE_ID: "ns-1",
      EASIER_EFS_FILE_SYSTEM_ID: "fs-1",
    };
    expect(() => loadContainerRuntimeConfig(env, loadLambdaRuntimeConfig(env))).toThrow(
      "EASIER_RUNTIME_SHIM_VERSION >= 0.2.0",
    );
    const withShim = { ...env, EASIER_RUNTIME_SHIM_VERSION: "0.2.0" };
    expect(() => loadContainerRuntimeConfig(withShim, null)).toThrow("EASIER_DYNAMIC_RUNTIME=lambda");
    expect(loadContainerRuntimeConfig(withShim, loadLambdaRuntimeConfig(withShim))).toMatchObject({
      cluster: "easier-hosted-dev",
      subnets: ["subnet-a", "subnet-b"],
      executionRoleArn: "arn:aws:iam::123456789012:role/EasierAppTaskExecRole-hosted-dev",
      shimRepositoryUri: "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-hosted-dev/runtime-shim",
      // Owners' caps come from their plans; EASIER_CONTAINER_CAP_PER_OWNER is an optional ceiling.
      capacity: { perEnvironment: 25, perOwner: undefined },
    });
    expect(
      loadContainerRuntimeConfig({ ...withShim, EASIER_CONTAINER_CAP_PER_OWNER: "2" }, loadLambdaRuntimeConfig(withShim))!
        .capacity,
    ).toEqual({ perEnvironment: 25, perOwner: 2 });
    expect(loadContainerRuntimeConfig({ ...withShim, EASIER_CONTAINER_RUNTIME: "disabled" }, null)).toBeNull();
    // The wake fast path's kill switch: on unless EASIER_WAKE_FAST_PATH=0.
    const lambda = loadLambdaRuntimeConfig(withShim);
    expect(loadContainerRuntimeConfig(withShim, lambda)!.wakeFastPath).toBe(true);
    expect(loadContainerRuntimeConfig({ ...withShim, EASIER_WAKE_FAST_PATH: "1" }, lambda)!.wakeFastPath).toBe(true);
    expect(loadContainerRuntimeConfig({ ...withShim, EASIER_WAKE_FAST_PATH: "0" }, lambda)!.wakeFastPath).toBe(false);
    expect(() => loadContainerRuntimeConfig({ ...withShim, EASIER_WAKE_FAST_PATH: "off" }, lambda)).toThrow(
      "EASIER_WAKE_FAST_PATH must be '1' or '0'",
    );
    // The only-instance completion's kill switch: on unless EASIER_CLOUDMAP_ONLY_INSTANCE=0, whatever the fast path's.
    const onlyInstance = (extra: Record<string, string>) =>
      loadContainerRuntimeConfig({ ...withShim, ...extra }, lambda)!.cloudMapOnlyInstance;
    expect(onlyInstance({})).toBe(true);
    expect(onlyInstance({ EASIER_CLOUDMAP_ONLY_INSTANCE: "1" })).toBe(true);
    expect(onlyInstance({ EASIER_CLOUDMAP_ONLY_INSTANCE: "0" })).toBe(false);
    expect(onlyInstance({ EASIER_WAKE_FAST_PATH: "0" })).toBe(true);
    expect(loadContainerRuntimeConfig({ ...withShim, EASIER_CLOUDMAP_ONLY_INSTANCE: "0" }, lambda)!.wakeFastPath).toBe(
      true,
    );
    expect(() => onlyInstance({ EASIER_CLOUDMAP_ONLY_INSTANCE: "no" })).toThrow(
      "EASIER_CLOUDMAP_ONLY_INSTANCE must be '1' or '0'",
    );
  });

  test("the control-plane stack's kill-switch parameters set EASIER_WAKE_FAST_PATH and EASIER_CLOUDMAP_ONLY_INSTANCE", async () => {
    const template = await Bun.file(
      new URL("../../../infra/control-plane/easier-control-plane.yaml", import.meta.url),
    ).text();
    for (const [param, env] of [
      ["WakeFastPath", "EASIER_WAKE_FAST_PATH"],
      ["CloudMapOnlyInstance", "EASIER_CLOUDMAP_ONLY_INSTANCE"],
    ]) {
      // Default enabled: a CI change set that introduces the parameter leaves it out, so the default applies.
      expect(template).toContain(
        `  ${param}:\n    Type: String\n    Default: enabled\n    AllowedValues: ["enabled", "disabled"]\n`,
      );
      expect(template).toContain(`  ${param}Disabled: !Equals [!Ref ${param}, "disabled"]\n`);
      expect(template).toContain(
        `              - Name: ${env}\n                Value: !If [${param}Disabled, "0", "1"]\n`,
      );
    }
  });
});
