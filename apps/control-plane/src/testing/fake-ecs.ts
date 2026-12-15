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
import { createZip } from "../zip.ts";
import { ControlPlaneStore } from "../store/index.ts";

/** How a task of a given revision behaves once ECS launched it. */
export type TaskBehaviour =
  | "healthy"
  | "crash"
  | "pull-error"
  | "init-error"
  /** Runs but never gets a health verdict ECS acts on (stays UNHEALTHY). */
  | "unhealthy"
  /** As on ECS when the app doesn't listen on $PORT: stopped for failed container health checks. */
  | "health-check-failure";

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
  /** The app container's health (the task's own may say UNKNOWN when ECS stops it). */
  appHealth?: string;
  /** Launched in the current advance() round: it starts on the next one. */
  fresh: boolean;
  /** Never finishes stopping on its own (a slow shutdown); StopTask ends it. */
  stuck: boolean;
  /** Its app container started (by default: once the task ran; a task added as RUNNING or stopping did). */
  appRan: boolean;
  /** A stray ECS keeps (its older deployment holds the desired count): it starts, and isn't replaced. */
  kept?: boolean;
  stopRequested: boolean;
  /** advance() rounds it has been RUNNING and HEALTHY (Cloud Map follows after discoveryLag of them). */
  healthyRounds: number;
}

interface FakeDeployment {
  id: string;
  taskDefinition: string;
  status: "PRIMARY" | "ACTIVE" | "DRAINING";
  /** Rounds left until a DRAINING deployment is gone. */
  drainingRounds?: number;
  rolloutState: string;
  reason: string;
  createdAt: number;
  updatedAt: number;
  failures: number;
  /** Tasks this (previous) deployment launches on the next round although a newer one took over (see applyUpdate). */
  strays: number;
}

class FakeService {
  desiredCount = 0;
  discoveryServiceArn = "";
  /** Newest first; [0] is the PRIMARY deployment. */
  readonly deployments: FakeDeployment[] = [];
  readonly events: Array<{ at: number; message: string }> = [];

  constructor(readonly serviceName: string) {}

  get deployment(): FakeDeployment {
    return this.deployments[0]!;
  }

  get taskDefinition(): string {
    return this.deployment.taskDefinition;
  }
}

/**
 * A model of ECS for one cluster, with its deployment semantics as observed on real ECS: UpdateService creates a new
 * PRIMARY deployment when the task definition changes or a new deployment is forced, and that deployment replaces the
 * tasks of older ones (pending tasks are stopped, and stay DEPROVISIONING for a round); a desired-count-only change
 * scales the PRIMARY deployment. Tasks move PENDING → RUNNING or fail; scale-downs go through STOPPING. Nothing happens
 * until the test calls `advance()`. Every write goes through the caller's fence, like the real reconciler.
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
  /** The next N count-only scale-ups to 1 are rejected by AWS (a 4xx: nothing applied). */
  rejectScaleUp = 0;
  /** The next N forced starts are applied, but the answer never arrives (a timeout: the outcome is unknown). */
  ambiguousForced = 0;
  /** The same for the next N count-only scale-ups to 1. */
  ambiguousScaleUp = 0;
  /** Hooks run inside an operation (after its fence), e.g. to let something race it. */
  readonly hooks = new Map<string, () => Promise<void>>();
  /** Deployments created by UpdateService (not CreateService). */
  deploymentsCreated = 0;
  /** Pending tasks ECS stopped before they ran (replaced by a newer deployment, or scaled in). */
  readonly abortedPending: string[] = [];
  /**
   * Older deployments stay listed while the PRIMARY is at desired 0 (as seen on ECS, where they lingered for at least
   * 40 s); by default they go once the desired-0 PRIMARY completed.
   */
  lingerOlderDeployments = false;
  /** Strays start and stay (as ECS might keep them: the older deployment got the desired count); default: replaced. */
  keepStrays = false;
  /** As on ECS: a finished older deployment is DRAINING for this many rounds before it goes (0: it goes at once). */
  drainRounds = 0;
  /**
   * Deployments stay IN_PROGRESS once their task is healthy (on ECS, COMPLETED came 1.5–3 minutes after the task was
   * HEALTHY in the canaries), until this is cleared.
   */
  holdRollout = false;
  /** Rounds a task is RUNNING and HEALTHY before Cloud Map answers it as HEALTHY (0: in the same round). */
  discoveryLag = 0;
  /** Cloud Map health reads fail with this (e.g. AccessDenied before the IAM update). */
  discoveryError: Error | null = null;
  /** Cloud Map health reads. */
  discoveryReads = 0;
  /** Other instances registered in Cloud Map (e.g. a stale registration), by instance id: their health. */
  readonly discoveryInstances = new Map<string, string>();
  /** Cloud Map doesn't list the tasks yet (ECS's registration not done; with no other instance: InstanceNotFound). */
  discoveryUnlisted = false;
  /** The cost tags each ensureService call asked a new service to be created with, by service name. */
  readonly createTags = new Map<string, Parameters<ContainerAws["ensureService"]>[0]["costTags"]>();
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
      const svc = new FakeService(input.serviceName);
      svc.deployments.push(this.newDeployment(input.taskDefinitionArn, "COMPLETED", now));
      this.services.set(input.serviceName, svc);
      this.tasks.set(input.serviceName, []);
      this.calls.push(`CreateService ${input.serviceName} desired=0`);
    }
    this.services.get(input.serviceName)!.discoveryServiceArn = input.discoveryServiceArn;
    this.createTags.set(input.serviceName, input.costTags);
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
    if (!input.forceNewDeployment && input.desiredCount === 1 && this.rejectScaleUp > 0) {
      this.rejectScaleUp--;
      this.calls.push(`UpdateService ${input.serviceName} rejected`);
      throw new AwsRequestError("ThrottlingException: Rate exceeded", 400, "ThrottlingException");
    }
    this.applyUpdate(input);
    if (input.forceNewDeployment && this.ambiguousForced > 0) {
      this.ambiguousForced--;
      throw new AwsRequestError("socket hang up");
    }
    if (!input.forceNewDeployment && input.desiredCount === 1 && this.ambiguousScaleUp > 0) {
      this.ambiguousScaleUp--;
      throw new AwsRequestError("socket hang up");
    }
    await this.hooks.get("updateService")?.();
    return { deploymentId: this.services.get(input.serviceName)!.deployment.id };
  }

  private newDeployment(taskDefinition: string, rolloutState: string, now: number): FakeDeployment {
    return {
      id: `ecs-svc/${++this.seq}`,
      taskDefinition,
      status: "PRIMARY",
      rolloutState,
      reason: "",
      createdAt: now,
      updatedAt: now,
      failures: 0,
      strays: 0,
    };
  }

  /** UpdateService as ECS applies it (also used by tests to play a stale writer behind the control plane's back). */
  applyUpdate(input: Parameters<ContainerAws["updateService"]>[0]): void {
    const svc = this.services.get(input.serviceName)!;
    const parts = [`UpdateService ${input.serviceName}`];
    if (input.taskDefinitionArn) parts.push(`td=${input.taskDefinitionArn.split(":").pop()}`);
    if (input.desiredCount !== undefined) parts.push(`desired=${input.desiredCount}`);
    if (input.forceNewDeployment) parts.push("force");
    this.calls.push(parts.join(" "));
    const taskDefinition = input.taskDefinitionArn ?? svc.taskDefinition;
    const newDeployment = taskDefinition !== svc.taskDefinition || input.forceNewDeployment;
    const scaleUp = input.desiredCount !== undefined && input.desiredCount > svc.desiredCount;
    if (input.desiredCount !== undefined) svc.desiredCount = input.desiredCount;
    if (newDeployment) {
      const previous = svc.deployment;
      previous.status = "ACTIVE";
      // Observed on ECS (canary, December 2026): scaling up in the same call that creates a deployment makes the
      // previous deployment launch tasks too, which the new one then replaces ("stopped 1 pending tasks").
      if (scaleUp) previous.strays = svc.desiredCount;
      svc.deployments.unshift(this.newDeployment(taskDefinition, "IN_PROGRESS", this.ecsTime()));
      this.deploymentsCreated++;
    } else if (input.desiredCount !== undefined && svc.deployment.rolloutState === "COMPLETED") {
      svc.deployment.rolloutState = "IN_PROGRESS";
    }
    if (!newDeployment && scaleUp) {
      // Observed on ECS (production canary, December 2026, wakes): scaling up while an older deployment of the same
      // task definition is still listed makes that one launch the task (a stray), which ECS then replaces.
      const twin = svc.deployments
        .slice(1)
        .find((d) => d.status === "ACTIVE" && d.taskDefinition === svc.taskDefinition);
      if (twin) twin.strays = svc.desiredCount;
    }
  }

  /** DescribeServices calls, by service. */
  readonly describes = new Map<string, number>();
  /** Answers the next DescribeServices through this (e.g. a stale read), once. */
  lagOnce: ((observed: ServiceObservation) => ServiceObservation) | null = null;
  /** Answers every DescribeServices through this, until cleared (e.g. a state the fake can't otherwise reach). */
  observeThrough: ((observed: ServiceObservation) => ServiceObservation) | null = null;

  async describeService(serviceName: string): Promise<ServiceObservation | null> {
    this.describes.set(serviceName, (this.describes.get(serviceName) ?? 0) + 1);
    const raw = this.observe(serviceName);
    const observed = raw && this.observeThrough ? this.observeThrough(raw) : raw;
    const lag = this.lagOnce;
    if (!observed || !lag) return observed;
    this.lagOnce = null;
    return lag(observed);
  }

  private observe(serviceName: string): ServiceObservation | null {
    const svc = this.services.get(serviceName);
    if (!svc) return null;
    const tasks = this.tasks.get(serviceName)!;
    const count = (d: FakeDeployment, status: string) =>
      tasks.filter((t) => t.startedBy === d.id && t.desiredStatus === "RUNNING" && t.lastStatus === status).length;
    return {
      serviceArn: `arn:aws:ecs:eu-west-1:123456789012:service/easier-test-env/${serviceName}`,
      status: "ACTIVE",
      desiredCount: svc.desiredCount,
      // As in ECS: a STOPPING task is neither running nor pending any more.
      runningCount: tasks.filter((t) => t.lastStatus === "RUNNING" && t.desiredStatus === "RUNNING").length,
      pendingCount: tasks.filter((t) => t.lastStatus === "PENDING").length,
      taskDefinition: svc.taskDefinition,
      deployments: svc.deployments.map((d) => ({
        id: d.id,
        status: d.status,
        taskDefinition: d.taskDefinition,
        rolloutState: d.rolloutState,
        rolloutStateReason: d.reason,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        desiredCount: d.status === "PRIMARY" ? svc.desiredCount : 0,
        runningCount: count(d, "RUNNING"),
        pendingCount: count(d, "PENDING"),
      })),
      events: svc.events.slice(-5).reverse(),
    };
  }

  /** Listing the IAP service's tasks fails with this. */
  listIapTasksError: Error | null = null;

  async listTasks(serviceName: string): Promise<readonly TaskObservation[]> {
    await this.hooks.get("listTasks")?.();
    if (serviceName === "easier-test-env-iap") {
      if (this.listIapTasksError) throw this.listIapTasksError;
      return (await this.describeTasks([...this.iapTasks.keys()])).tasks;
    }
    return (this.tasks.get(serviceName) ?? []).map((t) => ({
      taskArn: t.taskArn,
      taskDefinitionArn: t.taskDefinitionArn,
      lastStatus: t.lastStatus,
      desiredStatus: t.desiredStatus,
      healthStatus: t.healthStatus,
      stopCode: t.stopCode,
      stoppedReason: t.stoppedReason,
      startedBy: t.startedBy,
      group: `service:${serviceName}`,
      createdAt: t.createdAt,
      stoppedAt: t.stoppedAt,
      containers: [
        { name: "proxy", lastStatus: t.lastStatus, exitCode: null, reason: "", healthStatus: "HEALTHY" },
        {
          name: "app",
          lastStatus: t.lastStatus === "STOPPED" ? "STOPPED" : t.appRan ? "RUNNING" : "PENDING",
          exitCode: t.exitCode,
          reason: t.containerReason,
          healthStatus: t.appHealth ?? t.healthStatus,
        },
      ],
    }));
  }

  async discoveryHealth(discoveryServiceArn: string): Promise<Readonly<Record<string, string>>> {
    this.discoveryReads++;
    if (this.discoveryError) throw this.discoveryError;
    const health: Record<string, string> = { ...Object.fromEntries(this.discoveryInstances) };
    for (const [name, svc] of this.services) {
      if (svc.discoveryServiceArn !== discoveryServiceArn) continue;
      for (const t of this.tasks.get(name)!) {
        if (t.lastStatus !== "RUNNING" || this.discoveryUnlisted) continue;
        // As on ECS: registered UNHEALTHY (AWS_INIT_HEALTH_STATUS); HEALTHY once ECS reported it and Cloud Map
        // applied it (discoveryLag).
        health[t.taskArn.split("/").pop()!] =
          t.healthStatus === "HEALTHY" && t.healthyRounds > this.discoveryLag ? "HEALTHY" : "UNHEALTHY";
      }
    }
    // As AWS answers (seen live, December 2026) when the service has no instance registered.
    if (Object.keys(health).length === 0) {
      throw new AwsRequestError(
        `InstanceNotFound: Instance(s) not found for service '${discoveryServiceArn}' when trying to retreive: All instances`,
        400,
        "InstanceNotFound",
      );
    }
    return health;
  }

  /** IAP tasks by ARN, with their lastStatus (absent: MISSING), for the membership checks. */
  readonly iapTasks = new Map<string, string>();
  /** Their ECS group, when not the IAP service's (`service:easier-test-env-iap`). */
  readonly iapTaskGroups = new Map<string, string>();
  /** DescribeTasks fails with this (e.g. throttling): an inconclusive answer. */
  describeTasksError: Error | null = null;
  readonly describedTasks: string[] = [];

  async describeTasks(
    taskArns: readonly string[],
  ): Promise<{ readonly tasks: readonly TaskObservation[]; readonly missing: readonly string[] }> {
    this.describedTasks.push(...taskArns);
    if (this.describeTasksError) throw this.describeTasksError;
    const tasks: TaskObservation[] = [];
    const missing: string[] = [];
    for (const arn of taskArns) {
      const lastStatus = this.iapTasks.get(arn);
      if (lastStatus === undefined) {
        missing.push(arn);
        continue;
      }
      tasks.push({
        taskArn: arn,
        taskDefinitionArn: "arn:aws:ecs:eu-west-1:123456789012:task-definition/easier-test-env-iap:1",
        lastStatus,
        desiredStatus: lastStatus === "STOPPED" ? "STOPPED" : "RUNNING",
        healthStatus: "UNKNOWN",
        stopCode: "",
        stoppedReason: "",
        startedBy: "ecs-svc/iap",
        group: this.iapTaskGroups.get(arn) ?? "service:easier-test-env-iap",
        createdAt: 0,
        stoppedAt: 0,
        containers: [],
      });
    }
    return { tasks, missing };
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
      healthyRounds: 0,
      appRan: !["PROVISIONING", "PENDING", "ACTIVATING"].includes(task.lastStatus ?? "PENDING"),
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

  /** A pending task stopped before it ran: DEPROVISIONING for a round, as on ECS. */
  private abort(t: FakeTask, reason: string): void {
    t.desiredStatus = "STOPPED";
    t.lastStatus = "DEPROVISIONING";
    t.stopCode = "ServiceSchedulerInitiated";
    t.stoppedReason = reason;
    this.abortedPending.push(t.taskArn);
  }

  /** One round of the ECS scheduler for every service. */
  advance(): void {
    for (const [name, svc] of this.services) {
      const tasks = this.tasks.get(name)!;
      const primary = svc.deployment;
      const now = this.ecsTime();
      for (const t of tasks) {
        t.fresh = false;
        if (t.desiredStatus === "STOPPED" && t.lastStatus !== "STOPPED") {
          const stopTaskWorks = t.stopRequested && !this.ignoreStopTask;
          const deprovisioned = t.lastStatus === "DEPROVISIONING";
          if (deprovisioned || (!t.stuck && !this.slowStop) || stopTaskWorks) this.stop(t, now);
        }
      }
      // A previous deployment's stray launches (see applyUpdate).
      for (const d of svc.deployments) {
        for (; d.strays > 0; d.strays--) {
          const stray = this.addTask(name, { taskDefinitionArn: d.taskDefinition, startedBy: d.id });
          stray.fresh = true;
          stray.kept = this.keepStrays;
        }
      }
      // Pending tasks start (or fail) according to their revision's behaviour. An older deployment's pending task
      // doesn't: the PRIMARY replaces it first (on ECS the strays never pulled their image).
      for (const t of tasks) {
        if (t.lastStatus !== "PENDING" || t.fresh || t.desiredStatus !== "RUNNING") continue;
        if (t.startedBy !== primary.id && !t.kept && svc.deployments.some((d) => d.id === t.startedBy)) continue;
        const behaviour = this.behaviourOf(t.taskDefinitionArn);
        if (behaviour === "healthy" || behaviour === "unhealthy" || behaviour === "health-check-failure") {
          t.lastStatus = "RUNNING";
          t.appRan = true;
          t.healthStatus = behaviour === "healthy" ? "HEALTHY" : "UNHEALTHY";
          continue;
        }
        this.stop(t, now);
        if (behaviour === "crash") {
          t.appRan = true;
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
        if (t.startedBy === primary.id && ++primary.failures >= 3) {
          primary.rolloutState = "FAILED";
          primary.reason = "ECS deployment circuit breaker: tasks failed to start.";
          primary.updatedAt = now;
        }
      }
      // Failed health checks (after the start period): ECS stops the task.
      for (const t of tasks) {
        if (t.lastStatus !== "RUNNING" || t.healthStatus !== "UNHEALTHY") continue;
        if (this.behaviourOf(t.taskDefinitionArn) !== "health-check-failure" || t.fresh) continue;
        t.desiredStatus = "STOPPED";
        t.lastStatus = "STOPPING";
        t.stopCode = "ServiceSchedulerInitiated";
        t.stoppedReason = "Task failed container health checks";
        t.healthStatus = "UNKNOWN";
        t.appHealth = "UNHEALTHY";
      }
      // The PRIMARY deployment replaces the tasks of older ones (minimum healthy 0%), same revision or not.
      for (const t of tasks) {
        if (t.desiredStatus !== "RUNNING" || t.startedBy === primary.id || t.fresh || t.kept) continue;
        const reason = `Scaling activity initiated by (deployment ${primary.id})`;
        if (t.lastStatus === "PENDING") {
          this.abort(t, reason);
          continue;
        }
        t.desiredStatus = "STOPPED";
        t.lastStatus = "STOPPING";
        t.stopCode = "ServiceSchedulerInitiated";
        t.stoppedReason = reason;
        if (this.slowStop) t.stuck = true;
      }
      // Scale the PRIMARY deployment to the desired count (maximum 100%: only tasks meant to run count).
      const active = tasks.filter((t) => t.desiredStatus === "RUNNING");
      for (const extra of active.slice(svc.desiredCount)) {
        const reason = `Scaling activity initiated by (deployment ${primary.id})`;
        if (extra.lastStatus === "PENDING") {
          this.abort(extra, reason);
          continue;
        }
        extra.desiredStatus = "STOPPED";
        extra.lastStatus = "STOPPING";
        extra.stopCode = "ServiceSchedulerInitiated";
        extra.stoppedReason = reason;
        if (this.slowStop) extra.stuck = true;
      }
      if (primary.rolloutState !== "FAILED") {
        for (let i = active.length; i < svc.desiredCount; i++) {
          this.addTask(name, { taskDefinitionArn: primary.taskDefinition, startedBy: primary.id }).fresh = true;
        }
      }
      const running = tasks.filter((t) => t.desiredStatus === "RUNNING");
      if (
        primary.rolloutState === "IN_PROGRESS" &&
        // Held only once it has tasks: a desired-0 deployment completes at once.
        !(this.holdRollout && svc.desiredCount > 0) &&
        running.length === svc.desiredCount &&
        running.every(
          (t) => t.lastStatus === "RUNNING" && t.healthStatus === "HEALTHY" && t.startedBy === primary.id,
        ) &&
        tasks.every((t) => t.desiredStatus === "RUNNING" || t.lastStatus === "STOPPED")
      ) {
        primary.rolloutState = "COMPLETED";
        primary.updatedAt = now;
      }
      for (const t of tasks) if (t.lastStatus === "RUNNING" && t.healthStatus === "HEALTHY") t.healthyRounds++;
      // Older deployments go once the PRIMARY completed and nothing of theirs is left.
      if (primary.rolloutState === "COMPLETED" && !(this.lingerOlderDeployments && svc.desiredCount === 0)) {
        for (const d of svc.deployments.slice(1)) {
          if (!d.strays && tasks.every((t) => t.startedBy !== d.id || t.lastStatus === "STOPPED")) {
            if (this.drainRounds && d.status === "ACTIVE") {
              d.status = "DRAINING";
              d.drainingRounds = this.drainRounds;
            }
            if (d.status === "DRAINING" && d.drainingRounds && d.drainingRounds-- > 0) continue;
            svc.deployments.splice(svc.deployments.indexOf(d), 1);
          }
        }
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
  /** Build sources uploaded to the bucket, by key. */
  readonly uploads = new Map<string, Uint8Array>();
  /** Static builds started (their own CodeBuild project): what they were asked to read and write. */
  readonly staticStarted: Array<{
    readonly appId: string;
    readonly releaseId: string;
    readonly sourceS3Key: string;
    readonly outputS3Key: string;
    readonly outputDir?: string;
    readonly sourceUrl: string;
    readonly outputUpload: { readonly url: string; readonly fields: Readonly<Record<string, string>> };
  }> = [];
  /** What static builds asked to have presigned. */
  readonly presigned: Array<{
    readonly sourceS3Key: string;
    readonly outputS3Key: string;
    readonly expiresInSeconds: number;
    readonly maxOutputBytes: number;
    readonly sessionLabel: string;
  }> = [];
  /** What the static builds wrote, by output key (a zip archive). */
  readonly outputs = new Map<string, Uint8Array>();
  /** A static build's log lines by build id. */
  readonly logs = new Map<string, readonly string[]>();
  async uploadBuildSource(key: string, body: Uint8Array): Promise<void> {
    this.uploads.set(key, body);
  }

  async startBuild(input: {
    readonly releaseId: string;
    readonly shimImage?: string;
  }): Promise<{ readonly buildId: string }> {
    const id = `easier-test-env-builder:${input.releaseId}`;
    this.builds.set(id, { id, status: "IN_PROGRESS" });
    this.started.push(input);
    return { buildId: id };
  }

  /** `delete` it to model an environment without a static build project (as before one is configured). */
  startStaticBuild? = async (input: {
    readonly appId: string;
    readonly releaseId: string;
    readonly sourceS3Key: string;
    readonly outputS3Key: string;
    readonly outputDir?: string;
    readonly sourceUrl: string;
    readonly outputUpload: { readonly url: string; readonly fields: Readonly<Record<string, string>> };
  }): Promise<{ readonly buildId: string }> => {
    const id = `easier-test-env-static-builder:${input.releaseId}`;
    this.builds.set(id, { id, status: "IN_PROGRESS" });
    this.staticStarted.push(input);
    return { buildId: id };
  };

  /** Fake URLs that name the key (a test can tell which object each grants). */
  presignStaticBuild? = async (input: {
    readonly sourceS3Key: string;
    readonly outputS3Key: string;
    readonly expiresInSeconds: number;
    readonly maxOutputBytes: number;
    readonly sessionLabel: string;
  }): Promise<{
    readonly sourceUrl: string;
    readonly outputUpload: { readonly url: string; readonly fields: Readonly<Record<string, string>> };
  }> => {
    this.presigned.push(input);
    return {
      sourceUrl: `https://test-bucket.s3.test.amazonaws.com/${input.sourceS3Key}?X-Amz-Signature=fake-source`,
      outputUpload: {
        url: "https://test-bucket.s3.test.amazonaws.com/",
        fields: { key: input.outputS3Key, "X-Amz-Signature": "fake-output", Policy: "fake-policy" },
      },
    };
  };

  readBuildOutput = async (key: string, maxBytes: number): Promise<Uint8Array | null> => {
    const out = this.outputs.get(key);
    if (out && out.byteLength > maxBytes) throw new Error("BuildOutputTooLarge");
    return out ?? null;
  };

  /**
   * A static build ends: `SUCCEEDED` after it wrote `files` (as the archive its buildspec makes; none: it wrote
   * nothing), or `FAILED` with its log lines.
   */
  finishStatic(
    releaseId: string,
    status: ContainerBuildStatus["status"],
    options: { readonly files?: Readonly<Record<string, Uint8Array>>; readonly log?: readonly string[] } = {},
  ): void {
    const id = `easier-test-env-static-builder:${releaseId}`;
    const started = this.staticStarted.find((s) => s.releaseId === releaseId)!;
    if (options.files) this.outputs.set(started.outputS3Key, createZip(options.files));
    if (options.log) this.logs.set(id, options.log);
    this.builds.set(id, {
      id,
      status,
      ...(status === "FAILED"
        ? { reason: "BUILD phase failed", logGroupName: "/easier/test-env/builds", logStreamName: id }
        : {}),
    });
  }

  async stopBuild(buildId: string): Promise<void> {
    this.stopped.push(buildId);
  }

  async getBuilds(buildIds: readonly string[]): Promise<readonly ContainerBuildStatus[]> {
    return buildIds.flatMap((id) => this.builds.get(id) ?? []);
  }

  async getBuildLogTail(build: ContainerBuildStatus): Promise<readonly string[]> {
    return this.logs.get(build.id) ?? [];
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
  /** ContainerRuntimeOptions.fastPollLimit and .random. */
  readonly fastPollLimit?: number;
  readonly random?: () => number;
  /** EASIER_CONTAINER_SLEEP (default disabled). */
  readonly sleep?: "disabled" | "shadow" | "enabled";
  /** EASIER_CONTAINER_SLEEP_ALLOWLIST (default "*" here: every owner's apps sleep when enabled). */
  readonly sleepAllowlist?: string;
  /** ControlPlaneConfig.runNowTimeoutMs. */
  readonly runNowTimeoutMs?: number;
  /** ControlPlaneConfig.runNowPollMs (default 10 ms here: a poll of the production 1 s is real time a test waits for). */
  readonly runNowPollMs?: number;
  /** ContainerRuntimeOptions.beforeSleepWrites. */
  readonly beforeSleepWrites?: () => Promise<void>;
  /** ContainerRuntimeSettings.wakeFastPath. */
  readonly wakeFastPath?: boolean;
  /** ContainerRuntimeSettings.cloudMapOnlyInstance. */
  readonly cloudMapOnlyInstance?: boolean;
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
    sleep: options.sleep,
    sleepAllowlist: options.sleepAllowlist ?? "*",
    accountId: "123456789012",
    wakeFastPath: options.wakeFastPath,
    cloudMapOnlyInstance: options.cloudMapOnlyInstance,
  };
  /** The runtime's info log (phase transitions, ECS writes). */
  const logs: string[] = [];
  /** The runtime's CloudWatch EMF lines (wake-metrics.ts). */
  const metrics: string[] = [];
  /** Another control-plane task on the same database (e.g. after a configuration change: other sleep settings). */
  const newRuntime = (overrides: Partial<typeof settings> = {}) =>
    new ContainerRuntime(
      store,
      sse,
      ecs,
      { ...settings, ...overrides },
      {
        now: () => clock.now,
        stopBuilds: (ids) => lambda.stopBuildsById(ids),
        log: (line) => logs.push(line),
        metric: (line) => metrics.push(line),
        fastPollLimit: options.fastPollLimit,
        random: options.random,
        beforeSleepWrites: options.beforeSleepWrites,
      },
    );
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
    {
      iapPort: 8080,
      webOrigin: "http://localhost:3000",
      runNowTimeoutMs: options.runNowTimeoutMs,
      runNowPollMs: options.runNowPollMs ?? 10,
    },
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
    logs,
    metrics,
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
