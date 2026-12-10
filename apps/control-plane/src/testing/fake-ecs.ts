import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainerBuildStatus, ServiceObservation, TaskObservation } from "@easier/aws-reconciler";
import {
  AwsRequestError,
  ContainerRuntime,
  type ContainerAws,
  type Fence,
  type TaskDefinitionInput,
} from "../container-runtime.ts";
import { LambdaRuntime, type RuntimeAws } from "../lambda-runtime.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";

/** How a task of a given revision behaves once ECS launched it. */
export type TaskBehaviour = "healthy" | "crash" | "pull-error" | "init-error" | "unhealthy";

interface FakeTask {
  taskArn: string;
  taskDefinitionArn: string;
  lastStatus: string;
  desiredStatus: string;
  healthStatus: string;
  stopCode: string;
  stoppedReason: string;
  startedBy: string;
  createdAt: number;
  stoppedAt: number;
  exitCode: number | null;
  containerReason: string;
  /** Launched in the current advance() round: it starts on the next one. */
  fresh: boolean;
  /** Never finishes stopping on its own (a slow shutdown); StopTask ends it. */
  stuck: boolean;
  stopRequested: boolean;
}

interface FakeService {
  serviceName: string;
  desiredCount: number;
  taskDefinition: string;
  deployment: {
    id: string;
    taskDefinition: string;
    rolloutState: string;
    reason: string;
    createdAt: number;
    updatedAt: number;
    failures: number;
  };
  events: Array<{ at: number; message: string }>;
}

/**
 * A small model of ECS for one cluster: services with one PRIMARY deployment, tasks moving PENDING → RUNNING or
 * failing, scale-downs going through STOPPING. Nothing happens until the test calls `advance()`. Every write goes
 * through the caller's fence, like the real reconciler.
 */
export class FakeEcs implements ContainerAws {
  readonly taskDefs = new Map<string, TaskDefinitionInput>();
  readonly services = new Map<string, FakeService>();
  readonly tasks = new Map<string, FakeTask[]>();
  /** Every mutation, in order (e.g. "UpdateService svc desired=0"). */
  readonly calls: string[] = [];
  readonly resources: string[] = [];
  readonly logs = new Map<string, readonly string[]>();
  /** Behaviour of new tasks, by the release id in their image tag (default healthy). */
  readonly behaviour = new Map<string, TaskBehaviour>();
  /** Behaviour by revision (checked before `behaviour`), e.g. from its environment. */
  behaviourFor: ((td: TaskDefinitionInput) => TaskBehaviour | undefined) | null = null;
  /** Scale-downs leave tasks STOPPING until StopTask. */
  slowStop = false;
  /** With slowStop: StopTask doesn't help either (until this is cleared). */
  ignoreStopTask = false;
  /** Fails the next N calls of an operation (e.g. to simulate a crash between registering and the desired write). */
  readonly failNext = new Map<string, number>();
  /** The next N forced starts are rejected by AWS (a 4xx: nothing applied). */
  rejectForced = 0;
  /** The next N forced starts are applied, but the answer never arrives (a timeout: the outcome is unknown). */
  ambiguousForced = 0;
  /** Hooks run inside an operation (after its fence), e.g. to let something race it. */
  readonly hooks = new Map<string, () => Promise<void>>();
  private seq = 0;
  private lastTime = 0;

  constructor(private readonly clock: { now: number }) {}

  private ecsTime(): number {
    this.lastTime = Math.max(this.clock.now, this.lastTime + 1);
    return this.lastTime;
  }

  private maybeFail(op: string): void {
    const n = this.failNext.get(op) ?? 0;
    if (n > 0) {
      this.failNext.set(op, n - 1);
      throw new Error(`${op} failed (simulated)`);
    }
  }

  async ensureAppResources(
    input: Parameters<ContainerAws["ensureAppResources"]>[0],
    fence: Fence,
  ): ReturnType<ContainerAws["ensureAppResources"]> {
    await fence();
    this.maybeFail("ensureAppResources");
    this.resources.push(input.roleName);
    return {
      accessPointId: input.accessPointId || `fsap-${input.appId}`,
      taskRoleArn: `arn:aws:iam::123456789012:role/${input.roleName}`,
      discoveryServiceArn:
        input.discoveryServiceArn || `arn:aws:servicediscovery:eu-west-1:123456789012:service/srv-${input.appId}`,
    };
  }

  async registerTaskDefinition(
    input: TaskDefinitionInput,
    fence: Fence,
  ): Promise<{ readonly taskDefinitionArn: string }> {
    await fence();
    this.maybeFail("registerTaskDefinition");
    const arn = `arn:aws:ecs:eu-west-1:123456789012:task-definition/${input.family}:${this.taskDefs.size + 1}`;
    this.taskDefs.set(arn, input);
    this.calls.push(`Register ${arn}`);
    await this.hooks.get("registerTaskDefinition")?.();
    return { taskDefinitionArn: arn };
  }

  async ensureService(
    input: Parameters<ContainerAws["ensureService"]>[0],
    fence: Fence,
  ): Promise<{ readonly serviceArn: string }> {
    if (!this.services.has(input.serviceName)) {
      await fence();
      this.maybeFail("ensureService");
      const now = this.ecsTime();
      this.services.set(input.serviceName, {
        serviceName: input.serviceName,
        desiredCount: 0,
        taskDefinition: input.taskDefinitionArn,
        deployment: {
          id: `ecs-svc/${++this.seq}`,
          taskDefinition: input.taskDefinitionArn,
          rolloutState: "COMPLETED",
          reason: "",
          createdAt: now,
          updatedAt: now,
          failures: 0,
        },
        events: [],
      });
      this.tasks.set(input.serviceName, []);
      this.calls.push(`CreateService ${input.serviceName} desired=0`);
    }
    return { serviceArn: `arn:aws:ecs:eu-west-1:123456789012:service/easier-test-env/${input.serviceName}` };
  }

  async updateService(
    input: Parameters<ContainerAws["updateService"]>[0],
    fence: Fence,
  ): Promise<{ readonly deploymentId: string }> {
    await fence();
    this.maybeFail("updateService");
    if (input.forceNewDeployment && this.rejectForced > 0) {
      this.rejectForced--;
      this.calls.push(`UpdateService ${input.serviceName} rejected`);
      throw new AwsRequestError(
        "InvalidParameterException: the service is being updated",
        400,
        "InvalidParameterException",
      );
    }
    this.applyUpdate(input);
    if (input.forceNewDeployment && this.ambiguousForced > 0) {
      this.ambiguousForced--;
      throw new AwsRequestError("socket hang up");
    }
    await this.hooks.get("updateService")?.();
    return { deploymentId: this.services.get(input.serviceName)!.deployment.id };
  }

  /** UpdateService as ECS applies it (also used by tests to play a stale writer behind the control plane's back). */
  applyUpdate(input: Parameters<ContainerAws["updateService"]>[0]): void {
    const svc = this.services.get(input.serviceName)!;
    const parts = [`UpdateService ${input.serviceName}`];
    if (input.taskDefinitionArn) parts.push(`td=${input.taskDefinitionArn.split(":").pop()}`);
    if (input.desiredCount !== undefined) parts.push(`desired=${input.desiredCount}`);
    if (input.forceNewDeployment) parts.push("force");
    this.calls.push(parts.join(" "));
    const newDeployment =
      (input.taskDefinitionArn && input.taskDefinitionArn !== svc.taskDefinition) || input.forceNewDeployment;
    if (input.taskDefinitionArn) svc.taskDefinition = input.taskDefinitionArn;
    if (input.desiredCount !== undefined) svc.desiredCount = input.desiredCount;
    if (newDeployment) {
      const now = this.ecsTime();
      svc.deployment = {
        id: `ecs-svc/${++this.seq}`,
        taskDefinition: svc.taskDefinition,
        rolloutState: "IN_PROGRESS",
        reason: "",
        createdAt: now,
        updatedAt: now,
        failures: 0,
      };
    } else if (input.desiredCount !== undefined && svc.deployment.rolloutState === "COMPLETED") {
      svc.deployment.rolloutState = "IN_PROGRESS";
    }
  }

  /** DescribeServices calls, by service. */
  readonly describes = new Map<string, number>();
  /** Answers the next DescribeServices through this (e.g. a stale read), once. */
  lagOnce: ((observed: ServiceObservation) => ServiceObservation) | null = null;

  async describeService(serviceName: string): Promise<ServiceObservation | null> {
    this.describes.set(serviceName, (this.describes.get(serviceName) ?? 0) + 1);
    const observed = this.observe(serviceName);
    const lag = this.lagOnce;
    if (!observed || !lag) return observed;
    this.lagOnce = null;
    return lag(observed);
  }

  private observe(serviceName: string): ServiceObservation | null {
    const svc = this.services.get(serviceName);
    if (!svc) return null;
    const tasks = this.tasks.get(serviceName)!;
    const d = svc.deployment;
    return {
      serviceArn: `arn:aws:ecs:eu-west-1:123456789012:service/easier-test-env/${serviceName}`,
      status: "ACTIVE",
      desiredCount: svc.desiredCount,
      // As in ECS: a STOPPING task is neither running nor pending any more.
      runningCount: tasks.filter((t) => t.lastStatus === "RUNNING" && t.desiredStatus === "RUNNING").length,
      pendingCount: tasks.filter((t) => t.lastStatus === "PENDING").length,
      taskDefinition: svc.taskDefinition,
      deployments: [
        {
          id: d.id,
          status: "PRIMARY",
          taskDefinition: d.taskDefinition,
          rolloutState: d.rolloutState,
          rolloutStateReason: d.reason,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
        },
      ],
      events: svc.events.slice(-5).reverse(),
    };
  }

  async listTasks(serviceName: string): Promise<readonly TaskObservation[]> {
    await this.hooks.get("listTasks")?.();
    return (this.tasks.get(serviceName) ?? []).map((t) => ({
      taskArn: t.taskArn,
      taskDefinitionArn: t.taskDefinitionArn,
      lastStatus: t.lastStatus,
      desiredStatus: t.desiredStatus,
      healthStatus: t.healthStatus,
      stopCode: t.stopCode,
      stoppedReason: t.stoppedReason,
      startedBy: t.startedBy,
      createdAt: t.createdAt,
      stoppedAt: t.stoppedAt,
      containers: [
        { name: "proxy", lastStatus: t.lastStatus, exitCode: null, reason: "", healthStatus: "HEALTHY" },
        {
          name: "app",
          lastStatus: t.lastStatus,
          exitCode: t.exitCode,
          reason: t.containerReason,
          healthStatus: t.healthStatus,
        },
      ],
    }));
  }

  async stopTask(taskArn: string, reason: string, fence: Fence): Promise<void> {
    await fence();
    this.calls.push(`StopTask ${taskArn.split("/").pop()}`);
    for (const tasks of this.tasks.values()) {
      for (const t of tasks) {
        if (t.taskArn !== taskArn || t.lastStatus === "STOPPED") continue;
        t.desiredStatus = "STOPPED";
        t.stopRequested = true;
        t.stopCode ||= "UserInitiated";
        t.stoppedReason ||= reason;
        if (t.lastStatus === "RUNNING" || t.lastStatus === "PENDING") t.lastStatus = "STOPPING";
      }
    }
  }

  async getLogTail(logGroupName: string, logStreamName: string): Promise<readonly string[]> {
    return this.logs.get(`${logGroupName}|${logStreamName}`) ?? [];
  }

  /** Adds a task directly (e.g. one stopped by the control plane), for setting up fast-fail cases. */
  addTask(serviceName: string, task: Partial<FakeTask> & { taskDefinitionArn: string }): FakeTask {
    const created: FakeTask = {
      taskArn: `arn:aws:ecs:eu-west-1:123456789012:task/easier-test-env/t${++this.seq}`,
      lastStatus: "PENDING",
      desiredStatus: "RUNNING",
      healthStatus: "UNKNOWN",
      stopCode: "",
      stoppedReason: "",
      startedBy: this.services.get(serviceName)?.deployment.id ?? "",
      createdAt: this.ecsTime(),
      stoppedAt: 0,
      exitCode: null,
      containerReason: "",
      fresh: false,
      stuck: false,
      stopRequested: false,
      ...task,
    };
    this.tasks.get(serviceName)!.push(created);
    return created;
  }

  private behaviourOf(taskDefinitionArn: string): TaskBehaviour {
    const td = this.taskDefs.get(taskDefinitionArn);
    const own = td && this.behaviourFor?.(td);
    if (own) return own;
    const image = td?.appImage ?? "";
    for (const [releaseId, behaviour] of this.behaviour) if (image.endsWith(`-${releaseId}`)) return behaviour;
    return "healthy";
  }

  private stop(t: FakeTask, now: number): void {
    t.lastStatus = "STOPPED";
    t.desiredStatus = "STOPPED";
    t.stoppedAt = now;
    if (t.healthStatus === "HEALTHY") t.healthStatus = "UNKNOWN";
  }

  /** One round of the ECS scheduler for every service. */
  advance(): void {
    for (const [name, svc] of this.services) {
      const tasks = this.tasks.get(name)!;
      const now = this.ecsTime();
      for (const t of tasks) {
        t.fresh = false;
        if (t.desiredStatus === "STOPPED" && t.lastStatus !== "STOPPED") {
          const stopTaskWorks = t.stopRequested && !this.ignoreStopTask;
          if ((!t.stuck && !this.slowStop) || stopTaskWorks) this.stop(t, now);
        }
      }
      // Pending tasks start (or fail) according to their revision's behaviour.
      for (const t of tasks) {
        if (t.lastStatus !== "PENDING" || t.fresh) continue;
        const behaviour = this.behaviourOf(t.taskDefinitionArn);
        if (behaviour === "healthy" || behaviour === "unhealthy") {
          t.lastStatus = "RUNNING";
          t.healthStatus = behaviour === "healthy" ? "HEALTHY" : "UNHEALTHY";
          continue;
        }
        this.stop(t, now);
        if (behaviour === "crash") {
          t.stopCode = "EssentialContainerExited";
          t.stoppedReason = "Essential container in task exited";
          t.exitCode = 1;
        } else {
          t.stopCode = "TaskFailedToStart";
          t.stoppedReason =
            behaviour === "pull-error"
              ? "CannotPullContainerError: pull image manifest has been retried 5 time(s)"
              : "ResourceInitializationError: failed to invoke EFS utils commands to set up EFS volumes";
        }
        if (t.startedBy === svc.deployment.id && ++svc.deployment.failures >= 3) {
          svc.deployment.rolloutState = "FAILED";
          svc.deployment.reason = "ECS deployment circuit breaker: tasks failed to start.";
          svc.deployment.updatedAt = now;
        }
      }
      // A new deployment replaces tasks of other revisions (minimum healthy 0%).
      for (const t of tasks) {
        if (t.desiredStatus === "RUNNING" && t.taskDefinitionArn !== svc.taskDefinition) {
          t.desiredStatus = "STOPPED";
          t.lastStatus = "STOPPING";
          t.stopCode = "ServiceSchedulerInitiated";
          t.stoppedReason = "Deployment replaced the task";
          if (this.slowStop) t.stuck = true;
        }
      }
      // Scale to the desired count: extra tasks go STOPPING (scheduler-initiated), missing ones are launched.
      const active = tasks.filter((t) => t.desiredStatus === "RUNNING");
      for (const extra of active.slice(svc.desiredCount)) {
        extra.desiredStatus = "STOPPED";
        extra.lastStatus = extra.lastStatus === "PENDING" ? "STOPPED" : "STOPPING";
        extra.stopCode = "ServiceSchedulerInitiated";
        extra.stoppedReason = "Scaling activity initiated by (deployment)";
        if (extra.lastStatus === "STOPPED") extra.stoppedAt = now;
        if (this.slowStop) extra.stuck = true;
      }
      if (svc.deployment.rolloutState !== "FAILED") {
        for (let i = active.length; i < svc.desiredCount; i++) {
          const t = this.addTask(name, { taskDefinitionArn: svc.taskDefinition, startedBy: svc.deployment.id });
          t.fresh = true;
        }
      }
      const running = tasks.filter((t) => t.desiredStatus === "RUNNING");
      if (
        svc.deployment.rolloutState === "IN_PROGRESS" &&
        running.length === svc.desiredCount &&
        running.every(
          (t) =>
            t.lastStatus === "RUNNING" && t.healthStatus === "HEALTHY" && t.taskDefinitionArn === svc.taskDefinition,
        ) &&
        tasks.every((t) => t.desiredStatus === "RUNNING" || t.lastStatus === "STOPPED")
      ) {
        svc.deployment.rolloutState = "COMPLETED";
        svc.deployment.updatedAt = now;
      }
    }
  }

  /** The running tasks of a service. */
  running(serviceName: string): FakeTask[] {
    return (this.tasks.get(serviceName) ?? []).filter((t) => t.lastStatus !== "STOPPED");
  }

  /** The app image's release id and the sidecar's token of a registered revision. */
  revision(arn: string): {
    readonly releaseId: string;
    readonly token: string;
    readonly env: Readonly<Record<string, string>>;
  } {
    const td = this.taskDefs.get(arn)!;
    return { releaseId: td.releaseId, token: td.servingToken, env: td.environment };
  }
}

/** CodeBuild as the deploy pipeline sees it; Lambda operations are never expected here. */
export class FakeBuilder implements RuntimeAws {
  readonly builds = new Map<string, ContainerBuildStatus>();
  readonly started: Array<{ readonly releaseId: string; readonly shimImage?: string }> = [];
  readonly stopped: string[] = [];

  async uploadBuildSource(): Promise<void> {}

  async startBuild(input: {
    readonly releaseId: string;
    readonly shimImage?: string;
  }): Promise<{ readonly buildId: string }> {
    const id = `easier-test-env-builder:${input.releaseId}`;
    this.builds.set(id, { id, status: "IN_PROGRESS" });
    this.started.push(input);
    return { buildId: id };
  }

  async stopBuild(buildId: string): Promise<void> {
    this.stopped.push(buildId);
  }

  async getBuilds(buildIds: readonly string[]): Promise<readonly ContainerBuildStatus[]> {
    return buildIds.flatMap((id) => this.builds.get(id) ?? []);
  }

  async getBuildLogTail(): Promise<readonly string[]> {
    return [];
  }

  async ensureExecutionRole(): Promise<{ readonly roleArn: string }> {
    throw new Error("unexpected Lambda call");
  }

  async deployFunction(): Promise<{ readonly versionArn: string }> {
    throw new Error("unexpected Lambda call");
  }

  finish(releaseId: string, status: ContainerBuildStatus["status"]): void {
    const id = `easier-test-env-builder:${releaseId}`;
    this.builds.set(id, { id, status, ...(status === "FAILED" ? { reason: "BUILD phase failed" } : {}) });
  }
}

export const ECR = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-test-env/apps";
export const SHIM_REPO = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-test-env/runtime-shim";
export const SQLITE_SERVER =
  "import { Database } from 'bun:sqlite';\nBun.serve({ port: 8080, fetch: () => new Response('hi') });\n";
const BASE = "http://localhost:4000";

export interface HarnessOptions {
  /** EASIER_CONTAINER_RUNTIME_ALLOWLIST (undefined: unset). */
  readonly allowlist?: string;
  readonly perOwner?: number;
  readonly perEnvironment?: number;
  readonly databaseUrl?: string;
  readonly cleanups: Array<() => void>;
}

/** Control plane with both runtimes on fakes, a logged-in owner and one app. */
export async function containerHarness(options: HarnessOptions) {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  const dir = mkdtempSync(join(tmpdir(), "easier-ecs-test-"));
  options.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = await ControlPlaneStore.open({
    dbPath: ":memory:",
    databaseUrl: options.databaseUrl,
    storageDir: join(dir, "storage"),
    appDomain: "localhost",
    defaultEnvId: "test-env",
  });
  const sse = new IapSseHub(store.db);
  const clock = { now: 1_800_000_000_000 };
  const ecs = new FakeEcs(clock);
  const builder = new FakeBuilder();
  const lambda = new LambdaRuntime(
    store,
    sse,
    builder,
    { envId: "test-env", ecrRepositoryUri: ECR, runtimeShimVersion: "0.2.0", runtimeShimRepositoryUri: SHIM_REPO },
    { logRetryDelayMs: 0 },
  );
  const settings = {
    envId: "test-env",
    shimRepositoryUri: SHIM_REPO,
    capacity: { perEnvironment: options.perEnvironment ?? 25, perOwner: options.perOwner ?? 3 },
  };
  const newRuntime = () =>
    new ContainerRuntime(store, sse, ecs, settings, {
      now: () => clock.now,
      stopBuilds: (ids) => lambda.stopBuildsById(ids),
    });
  const runtime = newRuntime();

  const saved = {
    dynamic: process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"],
    container: process.env["EASIER_CONTAINER_RUNTIME_ALLOWLIST"],
  };
  process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"] = "*";
  if (options.allowlist === undefined) delete process.env["EASIER_CONTAINER_RUNTIME_ALLOWLIST"];
  else process.env["EASIER_CONTAINER_RUNTIME_ALLOWLIST"] = options.allowlist;
  const handle = createControlPlaneHandler(
    store,
    sse,
    { iapPort: 8080, webOrigin: "http://localhost:3000" },
    lambda,
    runtime,
  );
  for (const [key, value] of [
    ["EASIER_DYNAMIC_RUNTIME_ALLOWLIST", saved.dynamic],
    ["EASIER_CONTAINER_RUNTIME_ALLOWLIST", saved.container],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const login = async (email: string) => {
    const res = await handle(new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email }) }));
    const token = ((await res.json()) as { token: string }).token;
    return (method: string, path: string, body?: unknown) =>
      handle(
        new Request(`${BASE}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
  };
  const api = await login("alice@acme.com");
  const createApp = async (as = api, name = "sqlite-app") =>
    ((await (await as("POST", "/v1/apps", { name })).json()) as { app: { id: string } }).app.id;
  const appId = await createApp();

  const deploy = async (files: Record<string, string> = { "server.ts": SQLITE_SERVER }, id = appId, as = api) => {
    const res = await as("POST", `/v1/apps/${id}/deploy`, { files });
    return { res, body: (await res.json()) as Record<string, any> };
  };
  /** Both runtimes take a pass and finish the work it started. */
  const reconcile = async (r: ContainerRuntime = runtime) => {
    await lambda.tick();
    await lambda.idle();
    await r.tick();
    await r.idle();
  };
  /** Rounds of: control plane pass, ECS scheduler round, 5 seconds pass. */
  const rounds = async (n: number, stepMs = 5_000) => {
    for (let i = 0; i < n; i++) {
      await reconcile();
      ecs.advance();
      clock.now += stepMs;
    }
    await reconcile();
  };
  const service = async (id = appId) => (await store.containerServices.get(id))!;
  /** Runs rounds until the app's op settled (steady or idle, nothing queued), up to `max` rounds. */
  const settle = async (id = appId, max = 30) => {
    for (let i = 0; i < max; i++) {
      await rounds(1);
      const row = await service(id);
      const building = await store.builds.listDeploying("container");
      if ((row.phase === "steady" || row.phase === "idle") && !row.next_op_kind && building.length === 0) return row;
    }
    return service(id);
  };
  /** Moves past the grace period of a fresh capacity reservation, and takes one round. */
  const afterGrace = async () => {
    clock.now += 2 * 60_000;
    await rounds(1);
  };
  /** A SQLite deploy whose build succeeds, rolled out until settled. Returns the release id. */
  const deployLive = async (files?: Record<string, string>, id = appId, as = api) => {
    const { res, body } = await deploy(files, id, as);
    if (res.status !== 202) throw new Error(`deploy answered ${res.status}: ${JSON.stringify(body)}`);
    builder.finish(body["release"].id, "SUCCEEDED");
    await settle(id);
    return body["release"].id as string;
  };
  const app = async (id = appId) => (await store.apps.getById(id))!;
  const route = async (id = appId) => store.dataplane.routeRecord(await app(id));
  const status = async (id = appId) =>
    (await (await api("GET", `/v1/apps/${id}/status`)).json()) as Record<string, any>;
  const serviceName = async (id = appId) => runtime.serviceName(await app(id));
  const outbox = async () =>
    (await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq")).map(
      (r) => JSON.parse(r.event_json) as Record<string, any>,
    );
  const alice = async () => (await store.users.getByEmail("alice@acme.com"))!;

  return {
    store,
    sse,
    clock,
    ecs,
    builder,
    lambda,
    runtime,
    newRuntime,
    handle,
    api,
    login,
    createApp,
    appId,
    deploy,
    deployLive,
    reconcile,
    rounds,
    settle,
    afterGrace,
    service,
    app,
    route,
    status,
    serviceName,
    outbox,
    alice,
  };
}
