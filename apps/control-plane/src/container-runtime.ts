import type { CostTags, ServiceObservation, TaskObservation } from "@easier/aws-reconciler";
import { publishAppChangeInTx } from "./app-events.ts";
import { requestWake, type WakeAnswer, type WakeRequest } from "./container-wake.ts";
import {
  ContainerSleep,
  REPORT_FRESH_MS,
  loadContainerSleepMode,
  sleepAllowlist,
  type ContainerSleepAws,
  type ContainerSleepMode,
} from "./container-sleep.ts";
import type { DbQueries } from "./db/adapter.ts";
import { DomainError } from "./errors.ts";
import { STALE_FENCE_MESSAGE } from "./store/deploy-fence.ts";
import { containerEnvironment, redact, redactedLogTail } from "./lambda-env.ts";
import type { LambdaRuntimeConfig } from "./lambda-runtime.ts";
import type { IapSseHub } from "./sse.ts";
import {
  STUCK_WAKE_AFTER_MS,
  STUCK_WAKE_CHECK_MS,
  stuckWakesLine,
  wakeMetricLine,
  type WakeOutcome,
} from "./wake-metrics.ts";
import {
  ControlDocs,
  makeId,
  type AppRecord,
  type CapacityLimits,
  type CapacityReservation,
  type ContainerServicePatch,
  type ContainerServiceRecord,
  type ContainerSleepFields,
  type ContainerState,
  type ContainerTaskDefRecord,
  type ControlPlaneStore,
  lockActivity,
  prepareActivityLock,
  type QueuedOpKind,
  type ReleaseRecord,
  type UserRecord,
} from "./store/index.ts";
import { lockAppRow } from "./store/deploy-fence.ts";
import { awakeContainersExceeded } from "./store/quotas.ts";

/** The oldest runtime shim with the proxy sidecar, the health check and the writer lock. */
export const MIN_CONTAINER_SHIM = "0.2.0";

/** Production wiring for container apps (SQLite, Streamlit, Gradio) on ECS Fargate + EFS (`EASIER_CONTAINER_RUNTIME=ecs`). */
export interface ContainerRuntimeConfig {
  readonly envId: string;
  readonly region: string;
  readonly accountId: string;
  readonly envRoleArn: string;
  readonly envExternalId: string;
  readonly appBoundaryArn: string;
  readonly cluster: string;
  readonly subnets: readonly string[];
  readonly securityGroupId: string;
  readonly namespaceId: string;
  readonly fileSystemId: string;
  readonly executionRoleArn: string;
  readonly shimRepositoryUri: string;
  readonly shimVersion: string;
  readonly capacity: CapacityLimits;
  readonly writerLock: { readonly stallSeconds?: number; readonly timeoutSeconds?: number };
  /** EASIER_CONTAINER_SLEEP (see container-sleep.ts). */
  readonly sleep: ContainerSleepMode;
  /** EASIER_CONTAINER_SLEEP_ALLOWLIST: with `enabled`, whose apps really sleep (see sleepAllowlist). */
  readonly sleepAllowlist: string;
  /** EASIER_WAKE_FAST_PATH (`1`, the default, or `0`): the kill switch of the wake fast path (stack: WakeFastPath). */
  readonly wakeFastPath: boolean;
  /**
   * EASIER_CLOUDMAP_ONLY_INSTANCE (`1`, the default, or `0`): the kill switch of completing a start on its task being
   * Cloud Map's only instance (stack: CloudMapOnlyInstance).
   */
  readonly cloudMapOnlyInstance: boolean;
}

/** Whether semantic version `version` is at least `min` ('' and malformed versions are not). */
export function shimAtLeast(version: string, min: string = MIN_CONTAINER_SHIM): boolean {
  const parse = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split(".").map(Number) : null);
  const a = parse(version);
  const b = parse(min)!;
  if (!a) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}

function positiveInt(env: Record<string, string | undefined>, name: string, fallback?: number): number | undefined {
  const raw = env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

/**
 * Null unless `EASIER_CONTAINER_RUNTIME=ecs`; throws when that mode is requested but not fully configured. Container
 * apps share the Lambda runtime's builder and environment role, so that mode must be configured too.
 */
export function loadContainerRuntimeConfig(
  env: Record<string, string | undefined>,
  lambda: LambdaRuntimeConfig | null,
): ContainerRuntimeConfig | null {
  const mode = env["EASIER_CONTAINER_RUNTIME"] ?? "disabled";
  if (mode === "disabled" || mode === "") return null;
  if (mode !== "ecs") throw new Error("EASIER_CONTAINER_RUNTIME must be 'ecs' or 'disabled'");
  if (!lambda) throw new Error("EASIER_CONTAINER_RUNTIME=ecs requires EASIER_DYNAMIC_RUNTIME=lambda (shared builder)");
  const shimVersion = env["EASIER_RUNTIME_SHIM_VERSION"] ?? "";
  if (!shimAtLeast(shimVersion)) {
    throw new Error(`EASIER_CONTAINER_RUNTIME=ecs requires EASIER_RUNTIME_SHIM_VERSION >= ${MIN_CONTAINER_SHIM}`);
  }
  const required = [
    "EASIER_CONTAINER_SUBNETS",
    "EASIER_CONTAINER_SECURITY_GROUP",
    "EASIER_CONTAINER_NAMESPACE_ID",
    "EASIER_EFS_FILE_SYSTEM_ID",
  ] as const;
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`EASIER_CONTAINER_RUNTIME=ecs requires ${missing.join(", ")}`);
  const subnets = env["EASIER_CONTAINER_SUBNETS"]!.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    envId: lambda.envId,
    region: lambda.region,
    accountId: lambda.accountId,
    envRoleArn: lambda.envRoleArn,
    envExternalId: lambda.envExternalId,
    appBoundaryArn: lambda.appBoundaryArn,
    cluster: env["EASIER_ECS_CLUSTER"] || `easier-${lambda.envId}`,
    subnets,
    securityGroupId: env["EASIER_CONTAINER_SECURITY_GROUP"]!,
    namespaceId: env["EASIER_CONTAINER_NAMESPACE_ID"]!,
    fileSystemId: env["EASIER_EFS_FILE_SYSTEM_ID"]!,
    executionRoleArn:
      env["EASIER_CONTAINER_EXECUTION_ROLE_ARN"] ||
      `arn:aws:iam::${lambda.accountId}:role/EasierAppTaskExecRole-${lambda.envId}`,
    shimRepositoryUri: lambda.runtimeShimRepositoryUri,
    shimVersion,
    capacity: {
      perEnvironment: positiveInt(env, "EASIER_CONTAINER_CAP_PER_ENV", 25)!,
      // Owners' caps come from their plans (plans.ts); this optional ceiling applies on top.
      perOwner: positiveInt(env, "EASIER_CONTAINER_CAP_PER_OWNER"),
    },
    writerLock: {
      stallSeconds: positiveInt(env, "EASIER_CONTAINER_WRITER_LOCK_STALL"),
      timeoutSeconds: positiveInt(env, "EASIER_CONTAINER_WRITER_LOCK_TIMEOUT"),
    },
    sleep: loadContainerSleepMode(env),
    sleepAllowlist: env["EASIER_CONTAINER_SLEEP_ALLOWLIST"] ?? "",
    wakeFastPath: loadSwitch(env, "EASIER_WAKE_FAST_PATH"),
    cloudMapOnlyInstance: loadSwitch(env, "EASIER_CLOUDMAP_ONLY_INSTANCE"),
  };
}

/** Why a capacity slot was refused: the owner's plan cap (a quota), or a full environment. */
function capacityRefusal(
  res: Exclude<CapacityReservation, { reserved: true }>,
  capacity: CapacityLimits,
  who: { readonly self: boolean } = { self: true },
): DomainError {
  if (res.reason === "owner") return awakeContainersExceeded(res.used, res.max, res.plan, who, res.billingStatus);
  return new DomainError(
    "container_capacity_reached",
    409,
    `This environment already has ${capacity.perEnvironment} database apps awake (its limit); try again later.`,
    { limit: capacity.perEnvironment, scope: "environment" },
  );
}

/** A kill switch: `1` (the default) or `0`. */
function loadSwitch(env: Record<string, string | undefined>, name: string): boolean {
  const value = env[name] || "1";
  if (value === "1" || value === "0") return value === "1";
  throw new Error(`${name} must be '1' or '0'`);
}

/** An AWS call failed; carries AWS's answer when there was one. */
export class AwsRequestError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

const REJECTION_CODES = new Set([
  "AccessDeniedException",
  "ClientException",
  "InvalidParameterException",
  "ThrottlingException",
  "ServiceNotFoundException",
  "ServiceNotActiveException",
]);

/**
 * Whether AWS answered with a rejection (a 4xx, throttling included): nothing was applied. Anything else (no answer, a
 * timeout, a 5xx) is ambiguous: the request may have been applied.
 */
export function isDefinitiveRejection(err: unknown): boolean {
  if (!(err instanceof AwsRequestError)) return false;
  if (err.httpStatus !== undefined) return err.httpStatus >= 400 && err.httpStatus < 500;
  return REJECTION_CODES.has(err.code ?? "");
}

/** Called right before every AWS write; throws when the caller no longer holds the app's service lease. */
export type Fence = () => Promise<void>;

export interface TaskDefinitionInput {
  readonly family: string;
  readonly appId: string;
  readonly releaseId: string;
  readonly taskRoleArn: string;
  readonly appImage: string;
  readonly shimImage: string;
  readonly servingToken: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly accessPointId: string;
  readonly logGroupName: string;
  /** Fargate task size (a valid ARM combination, see `taskSize`). */
  readonly cpu: number;
  readonly memoryMiB: number;
  readonly costTags: CostTags;
}

/** Fargate task size for `resources.memory` in easier.toml: 0.25 vCPU / 512 MiB unless more memory is asked for. */
export function taskSize(manifestJson: string | null): { readonly cpu: number; readonly memoryMiB: number } {
  let memory: string | undefined;
  try {
    memory = (JSON.parse(manifestJson ?? "{}") as { resources?: { memory?: string } }).resources?.memory;
  } catch {
    memory = undefined;
  }
  if (memory === "2gb") return { cpu: 1024, memoryMiB: 2048 };
  if (memory === "1gb") return { cpu: 512, memoryMiB: 1024 };
  return { cpu: 256, memoryMiB: 512 };
}

/** The AWS operations of the container runtime, performed as the environment role (faked in tests). */
export interface ContainerAws extends ContainerSleepAws {
  /** Access point (available), task role on it, Cloud Map service and log group; ids recorded earlier are reused. */
  ensureAppResources(
    input: {
      readonly appId: string;
      readonly roleName: string;
      readonly discoveryName: string;
      readonly logGroupName: string;
      readonly accessPointId: string;
      readonly discoveryServiceArn: string;
      /** For a new access point. */
      readonly costTags: CostTags;
    },
    fence: Fence,
  ): Promise<{ readonly accessPointId: string; readonly taskRoleArn: string; readonly discoveryServiceArn: string }>;
  registerTaskDefinition(input: TaskDefinitionInput, fence: Fence): Promise<{ readonly taskDefinitionArn: string }>;
  /** Creates the service at desired 0 unless it exists. */
  ensureService(
    input: {
      readonly appId: string;
      readonly serviceName: string;
      readonly taskDefinitionArn: string;
      readonly discoveryServiceArn: string;
      /** For a new service (its tasks inherit them). */
      readonly costTags: CostTags;
    },
    fence: Fence,
  ): Promise<{ readonly serviceArn: string }>;
  updateService(
    input: {
      readonly serviceName: string;
      readonly taskDefinitionArn?: string;
      readonly desiredCount?: number;
      readonly forceNewDeployment?: boolean;
    },
    fence: Fence,
  ): Promise<{ readonly deploymentId: string }>;
  describeService(serviceName: string): Promise<ServiceObservation | null>;
  /** Every task of the service ECS reports (desired RUNNING and STOPPED, all pages). */
  listTasks(serviceName: string): Promise<readonly TaskObservation[]>;
  /** Cloud Map's health of the app's instances, by instance id (= ECS task id); unregistered ones are absent. */
  discoveryHealth(discoveryServiceArn: string): Promise<Readonly<Record<string, string>>>;
  stopTask(taskArn: string, reason: string, fence: Fence): Promise<void>;
  /** The last lines of a log stream (oldest first); [] when it doesn't exist. */
  getLogTail(logGroupName: string, logStreamName: string): Promise<readonly string[]>;
}

export interface ContainerRuntimeSettings {
  readonly envId: string;
  readonly shimRepositoryUri: string;
  readonly capacity: CapacityLimits;
  readonly writerLock?: ContainerRuntimeConfig["writerLock"];
  readonly sleep?: ContainerSleepMode;
  readonly sleepAllowlist?: string;
  /** The environment's AWS account (IAP registrations must name it). */
  readonly accountId?: string;
  /** Whether a wake may scale the existing deployment (default true; EASIER_WAKE_FAST_PATH=0 turns it off). */
  readonly wakeFastPath?: boolean;
  /**
   * Whether a start completes on its task being Cloud Map's only instance, whatever that instance's health (default
   * true; EASIER_CLOUDMAP_ONLY_INSTANCE=0 turns it off: then only Cloud Map's HEALTHY counts).
   */
  readonly cloudMapOnlyInstance?: boolean;
}

export interface ContainerRuntimeOptions {
  readonly pollIntervalMs?: number;
  readonly leaseMs?: number;
  /** The clock (tests move it). */
  readonly now?: () => number;
  /** Stops pending builds (CodeBuild) a rollback supersedes. */
  readonly stopBuilds?: (buildIds: readonly string[]) => Promise<void>;
  /** Info-level log lines: every phase transition and ECS write (default console.info). */
  readonly log?: (line: string) => void;
  /** CloudWatch EMF lines, one per wake outcome (wake-metrics.ts; default console.info, i.e. stdout). */
  readonly metric?: (line: string) => void;
  /** How many pending starts this task polls every ~3 s at once (default 8); the others every 5 s. */
  readonly fastPollLimit?: number;
  /** Jitter source (tests pin it). */
  readonly random?: () => number;
  /** Tests: runs inside the sleep transaction, after its checks and before its writes. */
  readonly beforeSleepWrites?: () => Promise<void>;
}

const MINUTE = 60_000;
const STOP_DEADLINE_MS = 5 * MINUTE;
const STOP_WARNING_MS = 10 * MINUTE;
const START_CEILING_MS = 10 * MINUTE;
const RESTART_CEILING_MS = 10 * MINUTE;
const TRANSITION_POLL_MS = 5_000;
/**
 * A pending start is polled every 3 s ± 0.5 s. Each pass makes 3–5 ECS and Cloud Map reads, and ECS throttles its
 * Describe/List calls at about 20 per second per account and region: FAST_POLL_LIMIT starts poll this fast at once.
 */
const START_POLL_MS = 3_000;
const START_POLL_JITTER_MS = 500;
const FAST_POLL_LIMIT = 8;
/** A failing Cloud Map health read is logged the first time, then every 20th time (about once a minute per start). */
const DISCOVERY_LOG_EVERY = 20;
const STEADY_POLL_MS = 30_000;
const IDLE_POLL_MS = 60_000;
const MAX_IDLE_POLL_MS = 10 * MINUTE;
const MAX_APPLY_ATTEMPTS = 5;
const MAX_STEPS_PER_PASS = 10;
const SLOW_STOP_ERROR = "The app's previous task is taking more than 10 minutes to stop";
const LOG_TAIL_LIMITS = { lines: 50, lineChars: 1_000, bytes: 8 * 1024 };
const PULL_OR_INIT_FAILURE = /CannotPullContainerError|ResourceInitializationError/;
const HEALTH_CHECK_FAILURE = /failed container health checks/i;
/** A reservation this young is in use even without an op or build yet (the deploy creating its build row). */
const RESERVATION_GRACE_MS = 2 * MINUTE;
const PORT_HINT = "the app must listen on $PORT (8080)";
/** A sleep op stops the task this long after the `asleep` route went out, so the IAPs have it first (§6.5). */
export const SLEEP_ROUTE_GRACE_MS = 5_000;
/**
 * Before scaling its deployment to 1, a start waits this long at most for older ACTIVE deployments to drain: a
 * scale-up next to one makes ECS launch the task from that deployment (a stray; on every wake in the canary of
 * cp-v0.1.31). Then it scales anyway.
 */
export const DEPLOYMENT_SETTLE_WAIT_MS = 120_000;
/** After the scale-up, a stray (see `isStray`) is waited out this long at most. */
export const STRAY_WAIT_MS = 90_000;
const WAKE_COOLDOWN_MS = 5 * MINUTE;
const MAX_WAKE_COOLDOWN_MS = 30 * MINUTE;

/**
 * A wake that failed for the infrastructure (pulling the image, setting up the task, ECS refusing, a timeout) is
 * retried once; the app failing its health checks or exiting is the app's own failure.
 */
function isInfrastructureFailure(reason: string): boolean {
  return !reason.startsWith("The app failed its health checks") && !reason.startsWith("The app stopped twice");
}
const IDLE_DRIFT_ERROR = "Amazon ECS ran the app while it was meant to be stopped (a late or stale change); stopped it";

/** How a start completed (`app.woke`'s `via`). */
type CompletionVia = "deployment_completed" | "cloud_map_healthy" | "only_instance" | "ecs_health_cloud_map_unreadable";

/**
 * Whether Cloud Map's DNS answers a task: why it does (`via`, with its log wording), or what it still waits for
 * (`reason`).
 */
type Routability =
  | { readonly via: CompletionVia; readonly label: string; readonly reason?: never }
  | { readonly via?: never; readonly label?: never; readonly reason: string };

/** Cloud Map's answer when the service has no instance registered (yet), observed live: not an unreadable health. */
function isInstanceNotFound(err: unknown): boolean {
  return err instanceof AwsRequestError && err.code === "InstanceNotFound";
}

function backoffMs(attempts: number): number {
  return Math.min(10_000 * 2 ** Math.max(0, attempts - 1), 10 * MINUTE);
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether a task's app container never started: its app never ran, so it hasn't written and can't yet. */
function appNeverStarted(task: TaskObservation): boolean {
  const app = task.containers.find((c) => c.name === "app");
  return task.lastStatus !== "RUNNING" && app?.lastStatus === "PENDING" && app.exitCode === null;
}

function taskId(taskArn: string): string {
  return taskArn.slice(taskArn.lastIndexOf("/") + 1);
}

/** A crash: the task failed to start, or the app exited non-zero. The second one of a start fails it. */
function isCrashStop(task: TaskObservation): boolean {
  if (task.stopCode === "TaskFailedToStart") return true;
  return (
    task.stopCode === "EssentialContainerExited" && task.containers.some((c) => c.exitCode !== null && c.exitCode !== 0)
  );
}

/**
 * ECS stopped the task for failed health checks. They only count after the start period, so the first one is
 * definitive: the app doesn't answer on $PORT. (On ECS the task's own health then reads UNKNOWN; the app container's
 * reads UNHEALTHY.)
 */
function isHealthCheckStop(task: TaskObservation): boolean {
  return (
    HEALTH_CHECK_FAILURE.test(task.stoppedReason) ||
    task.healthStatus === "UNHEALTHY" ||
    task.containers.some((c) => c.name === "app" && c.healthStatus === "UNHEALTHY")
  );
}

function stopReasons(task: TaskObservation): string {
  return [task.stoppedReason, ...task.containers.map((c) => c.reason)].filter(Boolean).join("; ");
}

class LeaseLost extends Error {
  constructor() {
    super("lost the service lease");
  }
}

/** The row changed under us (a pre-empting stop, a newer op, another task's write); re-read and decide again. */
class Overtaken extends Error {}

/** A deploy's build stopped being `deploying` before its completion committed. */
class BuildGone extends Error {}

/** A deploy from GitHub whose fence (store/deploy-fence.ts) no longer holds at its completion: it doesn't go live. */
class FenceStale extends Error {}

interface Lease {
  readonly appId: string;
  readonly owner: string;
  lost: boolean;
}

const SYSTEM_ACTOR: UserRecord = {
  id: "system",
  email: "system",
  display_name: "system",
  org_domain: "",
  session_ver: 1,
};

/**
 * Runs container apps (SQLite, Streamlit, Gradio) as one ECS Fargate task each, with their data on EFS. Desired state lives in `container_services`
 * and is written before any ECS call; a reconcile loop in every control-plane task compares it with ECS on each pass
 * and corrects drift, under the app's lease (see docs/design/4b-ecs-efs.md §3):
 *
 * - every change goes stop → confirmed STOPPED → start, so two tasks never write the app's data at once;
 * - each op registers a fresh task definition revision with its own serving token; the route advertises the token of
 *   the revision actually serving, so the IAP's requests reach only the task the control plane meant;
 * - one op at a time: ops arriving meanwhile wait in the next-op slot (latest wins, see ContainerServices.queue); only
 *   a `stop` pre-empts. A deploy or rollback goes live (the app's active release changes) only once its task serves.
 */
export class ContainerRuntime {
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  /** The runtime's clock (tests move it); data-plane reports are stamped with it too. */
  readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly ops = new Map<string, Promise<void>>();
  private ticking: Promise<void> | null = null;
  private rerun = false;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Sleep decisions of idle apps (shadow mode only, so far). */
  readonly sleep: ContainerSleep;
  /** When the pending timer fires, and the earliest tick a pending start asked for (see wakeAt). */
  private timerAt = 0;
  private wakeAtMs = Infinity;
  private readonly fastPollLimit: number;
  private readonly random: () => number;
  /** Apps polled at START_POLL_MS, until when (a lapsed entry frees its slot). */
  private readonly fastPollers = new Map<string, number>();
  /** Failed Cloud Map health reads in a row, by app (see routableInCloudMap). */
  private readonly discoveryFailures = new Map<string, number>();
  /** By app: the start's task ECS reports HEALTHY while completion waits, since when (logged once per task). */
  private readonly healthyWaits = new Map<string, { readonly task: string; readonly since: number }>();
  /** When this task last counted stuck wakes (countStuckWakes). */
  private stuckWakesCheckedAt = -Infinity;

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly sse: IapSseHub,
    private readonly aws: ContainerAws,
    private readonly config: ContainerRuntimeSettings,
    private readonly options: ContainerRuntimeOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.leaseMs = options.leaseMs ?? 90_000;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.info(line));
    this.fastPollLimit = options.fastPollLimit ?? FAST_POLL_LIMIT;
    this.random = options.random ?? Math.random;
    this.sleep = new ContainerSleep(
      store,
      aws,
      config.sleep ?? "disabled",
      config.envId,
      config.accountId ?? "",
      this.now,
      this.log,
      this,
      sleepAllowlist(config.sleepAllowlist),
    );
  }

  private info(appId: string, message: string): void {
    this.log(`[container-runtime] ${appId}: ${message}`);
  }

  private emitMetric(line: string): void {
    (this.options.metric ?? ((l) => console.info(l)))(line);
  }

  /** After the outcome's transaction committed: once per `app.woke` / `app.wake_failed`. */
  private wakeMetric(appId: string, outcome: WakeOutcome): void {
    this.emitMetric(wakeMetricLine(this.config.envId, appId, outcome, this.now()));
  }

  /** Every UpdateService goes through here (logged with what it was for and the deployment it produced). */
  private async updateService(
    lease: Lease,
    input: Parameters<ContainerAws["updateService"]>[0],
    why: string,
  ): Promise<{ readonly deploymentId: string }> {
    const request = [
      "UpdateService",
      input.taskDefinitionArn ? `td=:${input.taskDefinitionArn.split(":").pop()}` : "",
      input.desiredCount !== undefined ? `desired=${input.desiredCount}` : "",
      input.forceNewDeployment ? "force=true" : "",
    ]
      .filter(Boolean)
      .join(" ");
    try {
      const res = await this.aws.updateService(input, () => this.fence(lease));
      this.info(lease.appId, `${request} → deployment ${res.deploymentId || "?"} (${why})`);
      return res;
    } catch (err) {
      this.info(lease.appId, `${request} failed (${why}): ${describeError(err)}`);
      throw err;
    }
  }

  private async stopTask(lease: Lease, taskArn: string, reason: string): Promise<void> {
    await this.aws.stopTask(taskArn, reason, () => this.fence(lease));
    this.info(lease.appId, `StopTask ${taskId(taskArn)} (${reason})`);
  }

  /** ECS service and task definition family; within the env role's `easier-<env>-app-*` scope. */
  serviceName(app: Pick<AppRecord, "short_id">): string {
    return `easier-${this.config.envId}-app-${app.short_id}`;
  }

  private taskRoleName(app: Pick<AppRecord, "short_id">): string {
    return `${this.serviceName(app)}-ecs`;
  }

  private logGroupName(appId: string): string {
    return `/easier/${this.config.envId}/apps/${appId}`;
  }

  /**
   * Sent inline when the access point, revision or service is created (the environment role allows any tag on a
   * create). Existing resources are tagged by the CostTagger, off the op's critical path.
   */
  private costTags(app: AppRecord): CostTags {
    return { appId: app.id, ownerUserId: app.owner_user_id, envId: this.config.envId };
  }

  private shimImage(version: string): string {
    return `${this.config.shimRepositoryUri}:runtime-shim-${version}`;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Requests (API paths). They only write the database; the loop does the AWS work.

  /**
   * Reserves the app's capacity slot (kept when it holds one), or refuses: 402 `quota_exceeded` (`awake_containers`)
   * at the owner's plan cap, 409 `container_capacity_reached` when the environment is full.
   */
  async reserveCapacity(app: AppRecord, actor?: Pick<UserRecord, "id">): Promise<void> {
    const { capacity } = this.config;
    const res = await this.store.containerServices.reserveCapacity(
      app.id,
      app.env_id,
      app.owner_email,
      capacity,
      this.now(),
    );
    if (res.reserved) return;
    throw capacityRefusal(res, capacity, { self: !actor || actor.id === app.owner_user_id });
  }

  /** Refuses a container release whose build can't run here; null when it can. */
  private refusal(build: { readonly image_uri: string; readonly shim_version: string } | null): string | null {
    if (!build?.image_uri) return "That release has no container image; redeploy it.";
    if (!shimAtLeast(build.shim_version)) {
      return "That release was built with an older runtime shim; redeploy to rebuild it.";
    }
    return null;
  }

  /**
   * A rollback to a container release: checked and queued here, activated once its task serves it (the app keeps its
   * current release meanwhile). Rollbacks across Lambda and ECS are refused.
   */
  async requestRollback(
    app: AppRecord,
    target: ReleaseRecord,
    actor: UserRecord,
    actorType: "human" | "agent",
  ): Promise<void> {
    if (app.runtime_tier === "serverless") {
      throw new DomainError(
        "cross_runtime_rollback",
        409,
        "That release runs on Amazon ECS (persistent storage, or Streamlit or Gradio) and the app runs on AWS Lambda; redeploy it instead.",
      );
    }
    const build = await this.store.builds.get(target.id);
    const refused =
      build?.status === "succeeded" ? this.refusal(build) : "That release has no container image; redeploy it.";
    if (refused) throw new DomainError("release_not_runnable", 409, refused);
    await this.reserveCapacity(app, actor);
    await this.supersedeBuilds(app.id, `Superseded by rollback to release #${target.seq_num}`);
    await this.store.containerServices.queue(this.store.db, app.id, {
      kind: "rollback",
      releaseId: target.id,
      actorId: actor.id,
      actorType,
    });
    await this.store.audit.record(
      app.id,
      actor.email,
      actorType,
      "app.rollback.requested",
      `Rolling back to release #${target.seq_num}; it goes live once its task is running`,
      { release_id: target.id },
    );
    this.kick();
  }

  private async supersedeBuilds(appId: string, reason: string): Promise<void> {
    const ids = await this.store.builds.supersedeAll(appId, reason);
    if (ids.length > 0) await this.options.stopBuilds?.(ids);
  }

  /**
   * Inside the transaction activating a non-container release of the app (a static deploy or rollback): its task is
   * stopped, and the capacity slot released once it has.
   */
  async leaveTierInTx(tx: DbQueries, appId: string, actor: UserRecord): Promise<void> {
    // Always inside an activation (`markActive` has the app's row by now); taken here too, so the order doesn't depend
    // on the caller (store/deploy-fence.ts).
    await lockAppRow(tx, appId);
    const row = await this.store.containerServices.get(appId, tx);
    if (!row || (row.phase === "idle" && row.desired_count === 0 && !row.next_op_kind)) return;
    await this.store.containerServices.preemptStop(tx, appId, { id: actor.id, type: "human" });
  }

  /**
   * Quarantine or delete, inside the transaction that changes the app's state: the task stops at once (call `kick`
   * after the commit). The loop also derives this from the app's state, should it ever be missed.
   */
  async stopAppInTx(tx: DbQueries, appId: string, actor: UserRecord): Promise<void> {
    // Every caller has changed the app's state (its row is locked) by now; taken here too, so the order doesn't depend
    // on the caller (store/deploy-fence.ts).
    await lockAppRow(tx, appId);
    if (!(await this.store.containerServices.get(appId, tx))) return;
    await this.store.containerServices.preemptStop(tx, appId, { id: actor.id, type: "human" });
  }

  /** Before a quarantined container app resumes: its capacity slot (409 when none is left). */
  async prepareResume(app: AppRecord, actor?: Pick<UserRecord, "id">): Promise<boolean> {
    if (app.runtime_tier !== "container" || !(await this.store.containerServices.get(app.id))) return false;
    await this.reserveCapacity(app, actor);
    return true;
  }

  /**
   * Inside the transaction resuming the app (after `prepareResume`): start its active release again (fresh revision,
   * current environment). Call `kick` after the commit.
   */
  async resumeInTx(tx: DbQueries, app: AppRecord, actor: UserRecord): Promise<void> {
    await this.store.containerServices.queue(tx, app.id, {
      kind: "resume",
      releaseId: app.active_release_id,
      actorId: actor.id,
      actorType: "human",
    });
  }

  /**
   * Wakes a sleeping app (the IAP's wake call, Run Now, always-on, operators): see `requestWake`. Kicks the loop when
   * a wake was queued.
   */
  async wake(app: AppRecord | null, req: WakeRequest): Promise<WakeAnswer> {
    const answer = await requestWake(this.store, app, req, { capacity: this.config.capacity, now: this.now() });
    if (answer.state === "starting") this.kick();
    return answer;
  }

  /**
   * The owner's always-on switch (§6.2). On: in one transaction under the environment's activity lock (taken first,
   * like the sleep transaction and report ingestion, then the capacity lock), so a sleep can't commit around it: the
   * app must be active and not held, its capacity slot is reserved (409 when the caps are full), the flag set, and, if
   * it sleeps (read under the lock), a wake queued (the owner's explicit action ends a failed-wake cooldown, as a
   * deploy does); the plan's `always_on_apps` is checked under the owner's lock (402 `quota_exceeded`). Any refusal
   * leaves it off. Off restores the normal sleep rule.
   */
  async setAlwaysOn(app: AppRecord, on: boolean, actor: UserRecord): Promise<AppRecord> {
    const audit = (tx: DbQueries) =>
      this.store.audit.record(
        app.id,
        actor.email,
        "human",
        on ? "app.always_on.on" : "app.always_on.off",
        on
          ? "Always on: the app never sleeps and keeps its capacity slot"
          : "Always on cleared: the app sleeps when idle",
        {},
        tx,
      );
    if (!on) {
      await this.store.db.transaction(async (tx) => {
        // Turning it off ends a grandfathered always on (from before the `always_on_apps` limit) too.
        await tx.run("UPDATE apps SET always_on = 0, always_on_grandfathered = 0 WHERE id = ?", app.id);
        await audit(tx);
      });
      return (await this.store.apps.getById(app.id))!;
    }
    if (app.runtime_tier !== "container" || !(await this.store.containerServices.get(app.id))) {
      throw new DomainError("not_a_container_app", 409, "Only container apps (a database, Streamlit or Gradio) can be always on.");
    }
    const { capacity } = this.config;
    await this.store.containerServices.prepareReservation(app.id, app.env_id);
    await prepareActivityLock(this.store.db, app.env_id);
    const refusal = await this.store.db.transaction(async (tx) => {
      await lockActivity(tx, app.env_id);
      // The lock order (store/deploy-fence.ts): the environment's capacity row (`reserveInTx` takes it again), the
      // owner's row, the app's row, and only then the app's `container_services` row. A PR close of this app (a
      // preview) holds the owner's row and the app's row before it stops the task; reserving first would hold
      // `container_services` while waiting for the owner's row.
      await tx.run("UPDATE runtime_capacity SET version = version + 1 WHERE env_id = ?", app.env_id);
      await this.store.quotas.lock(tx, app.owner_user_id);
      await lockAppRow(tx, app.id);
      const cur = await this.store.apps.getById(app.id, tx);
      const row = await this.store.containerServices.get(app.id, tx);
      if (!cur || !row || cur.state !== "active") {
        return new DomainError("app_not_active", 409, "The app is paused; resume it first.");
      }
      if (row.maintenance_hold) {
        return new DomainError("maintenance_hold", 409, "The app is under maintenance; try again once it's over.");
      }
      const res = await this.store.containerServices.reserveInTx(
        tx,
        app.id,
        app.env_id,
        app.owner_email,
        capacity,
        this.now(),
      );
      const who = { self: actor.id === app.owner_user_id };
      if (!res.reserved) return capacityRefusal(res, capacity, who);
      // The plan's `always_on_apps`, under the owner's lock (taken above, after the capacity lock, as reserving does). A
      // refusal throws: the slot reserved just above rolls back with it. Whether the app is already always on is read
      // again under that lock: a downgrade (billing) turns it off holding only the owner's lock, so `cur` may be stale.
      const flag = await tx.get<{ always_on: number | string }>("SELECT always_on FROM apps WHERE id = ?", app.id);
      if (Number(flag?.always_on ?? 0) !== 1) await this.store.quotas.assertCanKeepAlwaysOn(tx, cur, who);
      await tx.run(
        "UPDATE apps SET always_on = 1, always_on_at = CASE WHEN always_on = 1 THEN always_on_at ELSE ? END WHERE id = ?",
        this.now(),
        app.id,
      );
      if (row.state === "asleep") {
        await tx.run(
          "UPDATE container_services SET wake_failures = 0, wake_failed_until = 0, wake_class = '' WHERE app_id = ?",
          app.id,
        );
        await this.store.containerServices.queue(tx, app.id, {
          kind: "wake",
          releaseId: cur.active_release_id,
          actorId: actor.id,
          actorType: "always_on",
        });
      }
      await audit(tx);
      return null;
    });
    if (refusal) throw refusal;
    this.kick();
    return (await this.store.apps.getById(app.id))!;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The loop.

  /** Asks for a reconcile pass soon; a no-op unless the loop is running. */
  kick(): void {
    if (this.running) void this.tick();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
    this.sleep.start();
  }

  async stop(timeoutMs = 5_000): Promise<void> {
    this.running = false;
    const sleepStopped = this.sleep.stop();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await Promise.race([Promise.allSettled([this.ticking, sleepStopped, ...this.ops.values()]), Bun.sleep(timeoutMs)]);
  }

  /** Resolves once every operation started by previous ticks has finished. */
  async idle(): Promise<void> {
    while (this.ops.size > 0) await Promise.allSettled([...this.ops.values()]);
  }

  tick(): Promise<void> {
    if (this.ticking) {
      this.rerun = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      try {
        do {
          this.rerun = false;
          await this.tickOnce();
        } while (this.rerun);
      } finally {
        this.ticking = null;
      }
    })();
    return this.ticking;
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = Math.min(this.now() + delayMs, this.wakeAtMs);
    this.timer = setTimeout(
      async () => {
        this.timer = null;
        this.wakeAtMs = Infinity;
        await this.tick();
        this.schedule(this.pollIntervalMs);
      },
      Math.max(0, this.timerAt - this.now()),
    );
  }

  /** The loop ticks again no later than `at` (a pending start's next pass, sooner than the regular tick). */
  private wakeAt(at: number): void {
    if (at >= this.wakeAtMs) return;
    this.wakeAtMs = at;
    // While a tick runs there's no timer: the one it schedules afterwards honours wakeAtMs.
    if (this.timer && this.timerAt > at) this.schedule(this.timerAt - this.now());
  }

  /**
   * The delay to a pending start's next pass: START_POLL_MS with jitter, for at most fastPollLimit apps at once in
   * this task, else TRANSITION_POLL_MS (see START_POLL_MS).
   */
  private startPollMs(appId: string): number {
    const now = this.now();
    for (const [id, until] of this.fastPollers) if (until <= now) this.fastPollers.delete(id);
    if (!this.fastPollers.has(appId) && this.fastPollers.size >= this.fastPollLimit) return TRANSITION_POLL_MS;
    const delay = START_POLL_MS + Math.round((this.random() * 2 - 1) * START_POLL_JITTER_MS);
    this.fastPollers.set(appId, now + delay + TRANSITION_POLL_MS);
    this.wakeAt(now + delay);
    return delay;
  }

  private async tickOnce(): Promise<void> {
    await this.step("deploys", () => this.queueDeploys());
    await this.step("services", async () => {
      for (const appId of await this.store.containerServices.due(this.now())) {
        this.launch(appId, () => this.reconcileApp(appId));
      }
    });
    await this.step("stuck wakes", () => this.countStuckWakes());
  }

  /**
   * The StuckWakes gauge, every STUCK_WAKE_CHECK_MS on every control-plane task (the alarm takes the maximum): the
   * environment's wakes still in progress (route `waking`, or a wake op stopping or starting) STUCK_WAKE_AFTER_MS
   * after their op started. 0 included; nothing when the count failed, so missing data means no task counted.
   */
  private async countStuckWakes(): Promise<void> {
    const now = this.now();
    if (now - this.stuckWakesCheckedAt < STUCK_WAKE_CHECK_MS) return;
    this.stuckWakesCheckedAt = now;
    const rows = await this.store.db.all<{ app_id: string }>(
      `SELECT cs.app_id FROM container_services cs JOIN apps a ON a.id = cs.app_id
       WHERE a.env_id = ? AND a.state <> 'deleted'
         AND (cs.state = 'waking' OR (cs.op_kind = 'wake' AND cs.phase IN ('stopping', 'starting')))
         AND (CASE WHEN cs.op_started_at > 0 THEN cs.op_started_at ELSE cs.phase_started_at END) < ?
       ORDER BY cs.app_id`,
      this.config.envId,
      now - STUCK_WAKE_AFTER_MS,
    );
    this.emitMetric(stuckWakesLine(this.config.envId, rows.map((r) => r.app_id), now));
  }

  private async step(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      console.error(`[container-runtime] ${name} failed:`, err);
    }
  }

  private launch(appId: string, op: () => Promise<void>): void {
    if (this.ops.has(appId)) return;
    const run = op()
      .catch((err: unknown) => console.error(`[container-runtime] reconciling ${appId} failed:`, err))
      .finally(() => this.ops.delete(appId));
    this.ops.set(appId, run);
  }

  /**
   * Deploys are derived from their `deploying` builds on every pass, so one displaced from the next-op slot (or lost
   * to a crash) is queued again. Under a maintenance hold they wait.
   */
  private async queueDeploys(): Promise<void> {
    for (const build of await this.store.builds.listDeploying("container")) {
      const app = await this.store.apps.getById(build.app_id);
      if (!app || app.state === "deleted" || app.state === "quarantined") {
        const reason = app?.state === "quarantined" ? "The app was quarantined" : "The app was deleted";
        if (
          await this.store.builds.markFailed(build.release_id, ["deploying"], reason, { owner: "", now: this.now() })
        ) {
          await this.store.audit.record(build.app_id, "system", "system", "app.build.failed", reason, {
            release_id: build.release_id,
          });
        }
        continue;
      }
      await this.store.containerServices.ensure(build.app_id);
      const row = (await this.store.containerServices.get(build.app_id))!;
      if (row.maintenance_hold) continue;
      if (row.op_kind === "deploy" && row.target_release_id === build.release_id) continue;
      if (row.next_op_kind === "deploy" && row.next_release_id === build.release_id) continue;
      const release = await this.store.releases.get(build.app_id, build.release_id);
      if (!release) continue;
      await this.store.containerServices.queue(this.store.db, build.app_id, {
        kind: "deploy",
        releaseId: build.release_id,
        actorId: release.created_by,
        actorType: release.actor_type,
      });
    }
  }

  private async withLease(appId: string, fn: (lease: Lease) => Promise<void>): Promise<void> {
    const lease: Lease = { appId, owner: makeId("lease"), lost: false };
    if (!(await this.store.containerServices.acquireLease(appId, lease.owner, this.now(), this.leaseMs))) return;
    const heartbeat = setInterval(
      () => {
        this.store.containerServices.renewLease(appId, lease.owner, this.now() + this.leaseMs).then(
          (held) => {
            if (!held) lease.lost = true;
          },
          (err: unknown) => {
            lease.lost = true;
            console.error(`[container-runtime] renewing the service lease of ${appId} failed:`, err);
          },
        );
      },
      Math.max(1_000, Math.floor(this.leaseMs / 3)),
    );
    try {
      await fn(lease);
    } catch (err) {
      if (!(err instanceof LeaseLost)) throw err;
      console.warn(`[container-runtime] lost the service lease of ${appId}; aborted`);
    } finally {
      clearInterval(heartbeat);
      await this.store.containerServices.releaseLease(appId, lease.owner).catch((err: unknown) => {
        console.error(`[container-runtime] releasing the service lease of ${appId} failed:`, err);
      });
    }
  }

  private async fence(lease: Lease): Promise<void> {
    if (!lease.lost && (await this.store.containerServices.holdsLease(lease.appId, lease.owner, this.now()))) return;
    lease.lost = true;
    throw new LeaseLost();
  }

  /** Steps the app's state machine until it has to wait for ECS. */
  private async reconcileApp(appId: string): Promise<void> {
    await this.withLease(appId, async (lease) => {
      for (let i = 0; i < MAX_STEPS_PER_PASS; i++) {
        let again: boolean;
        try {
          again = await this.advance(lease);
        } catch (err) {
          if (err instanceof Overtaken || err instanceof BuildGone) continue;
          if (lease.lost) throw new LeaseLost();
          throw err;
        }
        if (!again) return;
      }
    });
  }

  /**
   * Writes `patch` (and, with `state`, the route's state plus its IAP event) if the lease is held and the op hasn't
   * changed since `row` was read. Throws Overtaken otherwise.
   */
  private async transition(
    lease: Lease,
    row: ContainerServiceRecord,
    patch: ContainerServicePatch,
    options: {
      readonly state?: ContainerState;
      readonly nextGen?: number;
      readonly capacityReservedAt?: number;
      readonly inTx?: (tx: DbQueries) => Promise<void>;
      /** Why (logged with phase and op changes). */
      readonly reason?: string;
    } = {},
  ): Promise<void> {
    const ok = await this.store.db.transaction(async (tx) => {
      // A state change also writes the app's row: take it before `container_services`, not after (lock order in
      // store/deploy-fence.ts).
      if (options.state && options.state !== row.state) await lockAppRow(tx, row.app_id);
      const written = await this.store.containerServices.patch(
        tx,
        row.app_id,
        { ...patch, ...(options.state ? { state: options.state } : {}) },
        {
          owner: lease.owner,
          now: this.now(),
          opGen: row.op_gen,
          nextGen: options.nextGen,
          capacityReservedAt: options.capacityReservedAt,
        },
      );
      if (!written) return false;
      if (options.state && options.state !== row.state) {
        await tx.run("UPDATE apps SET container_state = ? WHERE id = ?", options.state, row.app_id);
        const app = (await this.store.apps.getById(row.app_id, tx))!;
        if (app.runtime_tier === "container" && app.state !== "deleted") {
          await this.sse.publishInTx(
            tx,
            { type: "route.upsert", route: this.store.dataplane.routeRecord(app) },
            app.env_id,
          );
        }
      }
      await options.inTx?.(tx);
      return true;
    });
    if (!ok) {
      await this.fence(lease);
      throw new Overtaken();
    }
    // The start ended (failed, abandoned, past its ceiling, or back through stopping): its wait is over.
    if (patch.phase && patch.phase !== "starting") this.healthyWaits.delete(row.app_id);
    const phase = patch.phase && patch.phase !== row.phase ? ` ${row.phase} → ${patch.phase}` : "";
    const op = patch.op_kind && patch.op_kind !== row.op_kind ? ` (op ${row.op_kind || "-"} → ${patch.op_kind})` : "";
    const state = options.state && options.state !== row.state ? ` [${row.state} → ${options.state}]` : "";
    if (phase || op || state || options.reason) {
      const why = options.reason ? `: ${options.reason}` : "";
      this.info(row.app_id, `${patch.op_kind ?? row.op_kind ?? "-"} op${phase}${op}${state}${why}`);
    }
  }

  /** The next pass is due in `delayMs` (unless something asks for one sooner). */
  private async scheduleNext(lease: Lease, row: ContainerServiceRecord, delayMs: number): Promise<false> {
    await this.store.containerServices.patch(
      this.store.db,
      row.app_id,
      { retry_at: this.now() + delayMs },
      { owner: lease.owner, now: this.now(), opGen: row.op_gen },
    );
    return false;
  }

  /** One transition-table step; true when it moved on and the app should be evaluated again right away. */
  private async advance(lease: Lease): Promise<boolean> {
    const row = await this.store.containerServices.get(lease.appId);
    const app = await this.store.apps.getById(lease.appId);
    if (!row || !app) return false;

    // A quarantined or deleted app never runs, whatever the request that changed its state managed to record.
    if ((app.state === "quarantined" || app.state === "deleted") && (row.desired_count > 0 || row.next_op_kind)) {
      await this.transition(
        lease,
        row,
        {
          ...this.clearNextPatch(row),
          desired_count: 0,
          op_gen: row.op_gen + 1,
          op_kind: "stop",
          op_actor_id: "system",
          op_actor_type: "system",
          phase: "stopping",
          phase_started_at: this.now(),
          force_new_deployment: 0,
          restore_reason: "",
          retry_at: 0,
        },
        { state: "stopped", nextGen: row.next_gen },
      );
      return true;
    }

    if (row.phase === "steady" || row.phase === "failed" || row.phase === "idle") {
      if (row.maintenance_hold) {
        if (!(row.op_kind === "stop" && row.desired_count === 0)) return this.applyHold(lease, row);
      } else {
        if (!row.next_op_kind && (await this.queueConfigIfStale(row, app))) return true;
        if (row.next_op_kind) return this.applyNext(lease, row, app);
      }
    }
    switch (row.phase) {
      case "stopping":
        return this.stepStopping(lease, row, app);
      case "starting":
        return this.stepStarting(lease, row, app);
      case "steady":
        return this.stepSteady(lease, row, app);
      case "failed":
        return this.stepFailed(lease, row);
      case "idle":
        return this.stepIdle(lease, row, app);
    }
  }

  /** Config/secrets changed since the serving revision: a `config` op (only into an empty slot). */
  private async queueConfigIfStale(row: ContainerServiceRecord, app: AppRecord): Promise<boolean> {
    if (app.state !== "active" || app.runtime_tier !== "container" || row.desired_count !== 1) return false;
    if (row.phase === "idle" || row.synced_env_gen >= row.env_gen || row.env_gen <= row.failed_env_gen) return false;
    return this.store.containerServices.queue(this.store.db, row.app_id, {
      kind: "config",
      releaseId: app.active_release_id,
      actorId: "system",
      actorType: "system",
    });
  }

  /** Maintenance hold, applied once the current op settled: a stop that keeps the capacity slot. */
  private async applyHold(lease: Lease, row: ContainerServiceRecord): Promise<boolean> {
    await this.transition(
      lease,
      row,
      {
        desired_count: 0,
        op_gen: row.op_gen + 1,
        op_kind: "stop",
        op_actor_id: "system",
        op_actor_type: "system",
        phase: "stopping",
        phase_started_at: this.now(),
        force_new_deployment: 0,
        restore_reason: "",
        retry_at: 0,
      },
      { state: "updating" },
    );
    return true;
  }

  private clearNextPatch(row: ContainerServiceRecord): ContainerServicePatch {
    return {
      next_op_kind: "",
      next_release_id: "",
      next_env_gen: 0,
      next_task_def_id: "",
      next_actor_id: "",
      next_actor_type: "",
      next_gen: row.next_gen + 1,
    };
  }

  /** Drops the queued op (it can't run); `lastError` explains why. */
  private async dropNext(lease: Lease, row: ContainerServiceRecord, lastError: string): Promise<boolean> {
    await this.transition(
      lease,
      row,
      { ...this.clearNextPatch(row), attempts: 0, retry_at: 0, ...(lastError ? { last_error: lastError } : {}) },
      { nextGen: row.next_gen },
    );
    return true;
  }

  private async failDeployBuild(
    lease: Lease,
    releaseId: string,
    appId: string,
    reason: string,
    logTail = "",
  ): Promise<void> {
    const failed = await this.store.builds.markFailed(
      releaseId,
      ["deploying"],
      reason,
      { owner: lease.owner, now: this.now() },
      logTail,
    );
    if (!failed) return;
    const release = await this.store.releases.get(appId, releaseId);
    await this.store.audit.record(
      appId,
      "system",
      "system",
      "app.build.failed",
      `Deploy of release #${release?.seq_num ?? "?"} failed: ${reason}`,
      { release_id: releaseId },
    );
  }

  /**
   * Starts the queued op: ensure the app's resources, register a fresh revision (its row and token first, then the
   * ARN), make sure the service exists, then one transaction writes the new target and takes the app down
   * (`stopping`). A crash anywhere before that transaction leaves the op queued; it resumes with the same revision.
   */
  private async applyNext(lease: Lease, row: ContainerServiceRecord, app: AppRecord): Promise<boolean> {
    const kind = row.next_op_kind as QueuedOpKind;
    const isDeploy = kind === "deploy";
    const isWake = kind === "wake";
    const releaseId = isDeploy || kind === "rollback" ? row.next_release_id : app.active_release_id;
    const fail = async (reason: string) => {
      if (isDeploy) await this.failDeployBuild(lease, row.next_release_id, app.id, reason);
      return this.dropNext(lease, row, isDeploy ? "" : reason);
    };
    if (app.state === "deleted" || app.state === "quarantined" || (!isDeploy && app.state !== "active")) {
      return fail(app.state === "deleted" ? "The app was deleted" : "The app is not active");
    }
    const release = releaseId ? await this.store.releases.get(app.id, releaseId) : null;
    if (!release || release.runtime_tier !== "container") {
      // E.g. a restore after the app left the container tier: nothing to start.
      return isDeploy ? fail("The release doesn't run in a container") : this.dropNext(lease, row, "");
    }
    const build = await this.store.builds.get(release.id);
    if (isDeploy && build?.status !== "deploying") return this.dropNext(lease, row, "");
    if (!isDeploy && build?.status !== "succeeded") return fail("The release has no container image; redeploy it.");
    const refused = this.refusal(build);
    if (refused) return fail(refused);
    // A deploy from GitHub replaced by a newer push or PR update, or unlinked, while it built: never rolled out.
    if (isDeploy && !(await this.store.releases.fenceHolds(this.store.db, release))) {
      return fail(`Not activated: ${STALE_FENCE_MESSAGE}`);
    }
    if (!row.capacity_reserved) {
      const res = await this.store.containerServices.reserveCapacity(
        app.id,
        app.env_id,
        app.owner_email,
        this.config.capacity,
        this.now(),
      );
      if (!res.reserved) return fail("No capacity left for container apps (a database, Streamlit or Gradio)");
    }

    // A wake reuses the revision the app served before it slept, unless the release or environment changed since: no
    // registration, no resource ensures (the service and its resources exist), the same serving token.
    const serving = isWake ? await this.store.containerServices.getTaskDef(row.serving_task_def_id) : null;
    if (serving?.arn && serving.release_id === release.id && serving.env_gen >= row.env_gen && row.service_arn) {
      this.info(app.id, `wake reuses :${serving.arn.split(":").pop()} (no registration)`);
      return this.takeDown(lease, row, app, kind, release.id, serving, row.service_arn);
    }

    // The revision: its row (with a fresh token) before RegisterTaskDefinition. The env generation is read before the
    // config and secrets are, so a change racing this registration leaves the app marked out of sync.
    let td = row.next_task_def_id ? await this.store.containerServices.getTaskDef(row.next_task_def_id) : null;
    if (!td || td.release_id !== release.id || td.env_gen < row.env_gen) {
      td = await this.store.db.transaction(async (tx) => {
        const created = await this.store.containerServices.createTaskDef(tx, {
          appId: app.id,
          releaseId: release.id,
          envGen: row.env_gen,
          shimVersion: build!.shim_version,
        });
        const written = await this.store.containerServices.patch(
          tx,
          app.id,
          { next_task_def_id: created.id, next_env_gen: created.env_gen },
          { owner: lease.owner, now: this.now(), nextGen: row.next_gen },
        );
        if (!written) throw new Overtaken();
        return created;
      });
    }

    const fence = () => this.fence(lease);
    const secrets = await this.store.documents.read(ControlDocs.appSecrets(app.id));
    let serviceArn: string;
    try {
      const resources = await this.aws.ensureAppResources(
        {
          appId: app.id,
          roleName: this.taskRoleName(app),
          discoveryName: `app-${app.short_id}`,
          logGroupName: this.logGroupName(app.id),
          accessPointId: row.access_point_id,
          discoveryServiceArn: row.discovery_service_arn,
          costTags: this.costTags(app),
        },
        fence,
      );
      if (
        resources.accessPointId !== row.access_point_id ||
        resources.discoveryServiceArn !== row.discovery_service_arn
      ) {
        await this.store.containerServices.patch(
          this.store.db,
          app.id,
          { access_point_id: resources.accessPointId, discovery_service_arn: resources.discoveryServiceArn },
          { owner: lease.owner, now: this.now() },
        );
      }
      if (!td.arn) {
        // The config the release will see once live: its own env schema with the app's current overrides.
        const config = this.store.appConfig.runtimeConfig({ ...app, env_schema_json: release.env_schema_json });
        const environment = containerEnvironment(app.id, config, secrets, this.config.writerLock);
        const { taskDefinitionArn } = await this.aws.registerTaskDefinition(
          {
            family: this.serviceName(app),
            appId: app.id,
            releaseId: release.id,
            taskRoleArn: resources.taskRoleArn,
            appImage: build!.image_uri,
            shimImage: this.shimImage(td.shim_version),
            servingToken: td.token,
            environment,
            accessPointId: resources.accessPointId,
            logGroupName: this.logGroupName(app.id),
            ...taskSize(release.manifest_json),
            costTags: this.costTags(app),
          },
          fence,
        );
        await this.store.containerServices.setTaskDefArn(td.id, taskDefinitionArn);
        this.info(app.id, `RegisterTaskDefinition → :${taskDefinitionArn.split(":").pop()} (${kind} of ${release.id})`);
        td = { ...td, arn: taskDefinitionArn };
      }
      ({ serviceArn } = await this.aws.ensureService(
        {
          appId: app.id,
          serviceName: this.serviceName(app),
          taskDefinitionArn: td.arn!,
          discoveryServiceArn: resources.discoveryServiceArn,
          costTags: this.costTags(app),
        },
        fence,
      ));
    } catch (err) {
      if (lease.lost) throw new LeaseLost();
      const message = redact(describeError(err), Object.values(secrets));
      const attempts = row.attempts + 1;
      console.error(`[container-runtime] preparing ${kind} of ${app.id} failed (attempt ${attempts}):`, message);
      if (isDeploy && attempts >= MAX_APPLY_ATTEMPTS) return fail(`Deploying to Amazon ECS failed: ${message}`);
      await this.store.containerServices.patch(
        this.store.db,
        app.id,
        { attempts, retry_at: this.now() + backoffMs(attempts), last_error: message },
        { owner: lease.owner, now: this.now(), nextGen: row.next_gen },
      );
      return false;
    }

    return this.takeDown(lease, row, app, kind, release.id, td, serviceArn);
  }

  /**
   * The queued op's transaction: the new target, and the app goes down (`stopping`). From asleep, what started it is
   * recorded for `app.woke`; an editor's deploy, rollback or resume ends a failed-wake cooldown.
   */
  private async takeDown(
    lease: Lease,
    row: ContainerServiceRecord,
    app: AppRecord,
    kind: QueuedOpKind,
    releaseId: string,
    td: ContainerTaskDefRecord,
    serviceArn: string,
  ): Promise<true> {
    const now = this.now();
    const fromSleep = row.state === "asleep";
    const editorStart = kind === "deploy" || kind === "rollback" || kind === "resume";
    await this.transition(
      lease,
      row,
      {
        ...this.clearNextPatch(row),
        target_task_def_id: td.id,
        target_release_id: releaseId,
        target_env_gen: td.env_gen,
        desired_count: 1,
        op_gen: row.op_gen + 1,
        op_kind: kind,
        op_actor_id: row.next_actor_id,
        op_actor_type: row.next_actor_type,
        // Downtime starts now unless the app was already down (e.g. restoring after a failed deploy).
        op_started_at: row.state === "running" || !row.op_started_at || fromSleep ? now : row.op_started_at,
        restore_reason: kind === "restore" ? row.restore_reason : "",
        phase: "stopping",
        phase_started_at: now,
        force_new_deployment: 0,
        deployment_attempt: 0,
        start_window_at: 0,
        service_arn: serviceArn,
        attempts: 0,
        retry_at: 0,
        wake_retried: 0,
        ...(fromSleep ? { wake_trigger: kind === "wake" ? row.next_actor_type || "request" : kind } : {}),
        // Another start (a deploy replacing a queued wake, say) wasn't asked for by that wake's request.
        ...(kind === "wake" ? {} : { woken_anonymously: 0, wake_class: "" }),
        ...(editorStart ? { wake_failures: 0, wake_failed_until: 0 } : {}),
      },
      { state: kind === "wake" ? "waking" : "updating", nextGen: row.next_gen },
    );
    return true;
  }

  /**
   * A deploy whose build stopped being `deploying` (a newer deploy or a rollback superseded it): whatever is queued
   * takes over, otherwise the active release is restored.
   */
  private async deployAbandoned(lease: Lease, row: ContainerServiceRecord, app: AppRecord): Promise<boolean> {
    if (row.op_kind !== "deploy") return false;
    const build = await this.store.builds.get(row.target_release_id);
    if (build?.status === "deploying") return false;
    await this.restoreOrStop(lease, row, app, { restoreReason: "", lastError: "" });
    return true;
  }

  /**
   * After a failed or abandoned deploy/rollback: a queued op takes over if there is one; otherwise the app's active
   * release is restored (a fresh revision, current environment) if it runs in a container, else the app stops.
   */
  private async restoreOrStop(
    lease: Lease,
    row: ContainerServiceRecord,
    app: AppRecord,
    outcome: {
      readonly restoreReason: string;
      readonly lastError: string;
      readonly diagnostics?: string;
      readonly logTail?: string;
    },
  ): Promise<void> {
    const report: ContainerServicePatch = {
      ...(outcome.lastError ? { last_error: outcome.lastError } : {}),
      ...(outcome.diagnostics !== undefined ? { diagnostics_json: outcome.diagnostics } : {}),
      ...(outcome.logTail !== undefined ? { log_tail: outcome.logTail } : {}),
    };
    if (row.next_op_kind) {
      // Settled; the queued op applies on the next step.
      await this.transition(lease, row, { ...report, phase: "failed", retry_at: 0 });
      return;
    }
    const active = app.active_release_id ? await this.store.releases.get(app.id, app.active_release_id) : null;
    if (app.state === "active" && active?.runtime_tier === "container") {
      await this.transition(
        lease,
        row,
        {
          ...report,
          phase: "failed",
          retry_at: 0,
          restore_reason: outcome.restoreReason,
          next_op_kind: "restore",
          next_release_id: active.id,
          next_env_gen: 0,
          next_task_def_id: "",
          next_actor_id: "system",
          next_actor_type: "system",
          next_gen: row.next_gen + 1,
        },
        { nextGen: row.next_gen },
      );
      return;
    }
    // Nothing to go back to in a container (a first deploy, or the app serves a static release): stop.
    await this.transition(
      lease,
      row,
      {
        ...report,
        desired_count: 0,
        op_gen: row.op_gen + 1,
        op_kind: "stop",
        op_actor_id: "system",
        op_actor_type: "system",
        phase: "stopping",
        phase_started_at: this.now(),
        restore_reason: "",
        retry_at: 0,
      },
      { state: outcome.lastError ? "failed" : "stopped" },
    );
  }

  private async stepStopping(lease: Lease, row: ContainerServiceRecord, app: AppRecord): Promise<boolean> {
    if (await this.deployAbandoned(lease, row, app)) return true;
    // A sleep: the IAPs get the `asleep` route first.
    const graceLeft = row.op_kind === "sleep" ? row.phase_started_at + SLEEP_ROUTE_GRACE_MS - this.now() : 0;
    if (graceLeft > 0) return this.scheduleNext(lease, row, graceLeft);
    const fence = () => this.fence(lease);
    const name = this.serviceName(app);
    const svc = await this.aws.describeService(name);
    const tasks = svc ? await this.aws.listTasks(name) : [];
    if (svc && svc.desiredCount > 0) {
      await this.updateService(lease, { serviceName: name, desiredCount: 0 }, "stopping");
      return this.scheduleNext(lease, row, TRANSITION_POLL_MS);
    }
    // Confirmed STOPPED: every task ECS still reports has lastStatus STOPPED (a STOPPING task is not), and the
    // service counts nothing running or pending.
    const live = tasks.filter((t) => t.lastStatus !== "STOPPED");
    if (live.length === 0 && (!svc || (svc.runningCount === 0 && svc.pendingCount === 0))) {
      const baseline = tasks.reduce((max, t) => Math.max(max, t.createdAt), 0);
      const cleared = row.last_error === SLOW_STOP_ERROR ? { last_error: "" } : {};
      if (row.desired_count === 0) {
        const state: ContainerState = row.maintenance_hold
          ? "updating"
          : row.op_kind === "sleep"
            ? "asleep"
            : row.state === "failed"
              ? "failed"
              : "stopped";
        await this.transition(
          lease,
          row,
          {
            ...cleared,
            phase: "idle",
            phase_started_at: this.now(),
            task_baseline_at: baseline,
            idle_checks: 0,
            retry_at: 0,
          },
          { state },
        );
      } else {
        await this.transition(lease, row, {
          ...cleared,
          phase: "starting",
          phase_started_at: this.now(),
          task_baseline_at: baseline,
          deployment_attempt: row.deployment_attempt + 1,
          deployment_id: "",
          start_requested_at: 0,
          start_drift_seen: 0,
          start_scaled: 0,
          start_gate_since: 0,
          start_stray_since: 0,
          start_fast: 0,
          start_window_at: row.start_window_at || this.now(),
          start_attempts: row.start_window_at ? row.start_attempts : 0,
          start_gate_ms: row.start_window_at ? row.start_gate_ms : 0,
          start_stray_ms: row.start_window_at ? row.start_stray_ms : 0,
          retry_at: 0,
        });
      }
      return true;
    }
    const elapsed = this.now() - row.phase_started_at;
    if (elapsed > STOP_DEADLINE_MS) {
      for (const task of live) await this.stopTask(lease, task.taskArn, "Easier: stop deadline passed");
    }
    if (elapsed > STOP_WARNING_MS && !row.last_error) {
      await this.store.containerServices.patch(
        this.store.db,
        row.app_id,
        { last_error: SLOW_STOP_ERROR },
        { owner: lease.owner, now: this.now(), opGen: row.op_gen },
      );
    }
    return this.scheduleNext(lease, row, TRANSITION_POLL_MS);
  }

  /**
   * The start creates exactly one ECS deployment, and ECS starts exactly one task, from it:
   * 1. `UpdateService(taskDefinition=target, desiredCount=0, forceNewDeployment)`: a new deployment of the target
   *    revision, at desired 0 (no task anywhere). Its id is recorded; a marker written before the call makes a lost
   *    answer detectable. Scaling up in this same call would make ECS launch a task from the *previous* deployment
   *    too, then replace it (seen on ECS: "stopped 1 pending tasks").
   * 2. Once older deployments have nothing desired, running or pending: `UpdateService(desiredCount=1)`, which scales
   *    this (PRIMARY) deployment.
   * Failures count only for this deployment's tasks. Anything else changing the service (a stale writer) is drift,
   * acted on when seen on two passes in a row: back through confirmed STOPPED.
   */
  private async stepStarting(lease: Lease, row: ContainerServiceRecord, app: AppRecord): Promise<boolean> {
    if (await this.deployAbandoned(lease, row, app)) return true;
    const fence = () => this.fence(lease);
    const name = this.serviceName(app);
    const td = await this.store.containerServices.getTaskDef(row.target_task_def_id);
    const target = td?.arn;
    if (!td || !target) {
      await this.failStart(lease, row, app, "The revision to start isn't registered", null, []);
      return true;
    }
    const svc = await this.aws.describeService(name);
    if (!svc) {
      await this.aws.ensureService(
        {
          appId: app.id,
          serviceName: name,
          taskDefinitionArn: target,
          discoveryServiceArn: row.discovery_service_arn,
          costTags: this.costTags(app),
        },
        fence,
      );
      this.info(app.id, `CreateService ${name} desired=0 (if missing)`);
      return this.scheduleNext(lease, row, this.startPollMs(app.id));
    }
    const backToStopping = (reason: string) =>
      this.transition(
        lease,
        row,
        {
          phase: "stopping",
          phase_started_at: this.now(),
          deployment_id: "",
          start_requested_at: 0,
          start_drift_seen: 0,
          start_scaled: 0,
          start_gate_since: 0,
          start_stray_since: 0,
          start_fast: 0,
          retry_at: 0,
        },
        { reason },
      );
    const windowStart = row.start_window_at || row.phase_started_at;
    if (!row.deployment_id) {
      // A start was requested but its deployment never recorded (the answer or the write was lost): never create
      // another one blind; back through confirmed STOPPED, then a fresh start.
      if (row.start_requested_at) {
        await backToStopping("the start's UpdateService outcome was lost");
        return true;
      }
      if (this.now() - windowStart > START_CEILING_MS) {
        await this.failStart(lease, row, app, "Amazon ECS couldn't start the app within 10 minutes", svc, []);
        return true;
      }
      if (row.op_kind === "wake" && this.config.wakeFastPath !== false) {
        const fast = await this.wakeFastPath(row, svc, target, name);
        if ("deploymentId" in fast) {
          // No marker: the scale-up only ever scales this deployment, so sending it again is safe (below).
          this.info(
            app.id,
            `wake fast path: scaling deployment ${fast.deploymentId} 0 → 1 (its rollout state: ${fast.rolloutState || "none"})`,
          );
          await this.transition(lease, row, {
            deployment_id: fast.deploymentId,
            start_fast: 1,
            start_scaled: 0,
            retry_at: 0,
          });
          return true;
        }
        this.info(app.id, `wake fast path not possible: ${fast.reason}`);
      }
      // The marker is committed before the request is sent.
      await this.transition(lease, row, { start_requested_at: this.now() });
      let deploymentId: string;
      try {
        ({ deploymentId } = await this.updateService(
          lease,
          { serviceName: name, taskDefinitionArn: target, desiredCount: 0, forceNewDeployment: true },
          `start ${row.op_kind}: new deployment of :${target.split(":").pop()} at desired 0`,
        ));
      } catch (err) {
        if (lease.lost) throw new LeaseLost();
        // Ambiguous (no answer, a timeout, a 5xx): the marker stays, and the next pass goes through STOPPED first.
        if (!isDefinitiveRejection(err)) throw err;
        return this.startRejected(lease, app, err);
      }
      deploymentId ||=
        (await this.aws.describeService(name))?.deployments.find((d) => d.status === "PRIMARY")?.id ?? "";
      if (!deploymentId) throw new Error(`Amazon ECS reported no deployment for ${name}`);
      const current = (await this.store.containerServices.get(row.app_id))!;
      await this.transition(lease, current, {
        deployment_id: deploymentId,
        start_scaled: 0,
        force_new_deployment: 0,
        retry_at: 0,
      });
      // Observe again right away: from a stopped service the scale-up gate usually holds already.
      return true;
    }
    const tasks = await this.aws.listTasks(name);
    const primary = svc.deployments.find((d) => d.status === "PRIMARY");
    // What the start's own calls produce: the target revision in our PRIMARY deployment, desired 0 until we scale it
    // (1 after; 1 before we recorded it means our scale's answer was lost), and no other deployment's task that ECS
    // still wants running (tasks it is replacing or stopping are not drift).
    // This start's tasks: its deployment's, created after the confirmed STOPPED it began from. On the fast path the
    // deployment's earlier tasks carry the same id: they're foreign like any other deployment's, for every check.
    const isOurs = (t: TaskObservation) => t.startedBy === row.deployment_id && t.createdAt > row.task_baseline_at;
    const whose = (t: TaskObservation) =>
      t.startedBy === row.deployment_id ? "this deployment (from before this start)" : "another deployment";
    // Foreign tasks that may still execute: only STOPPED and DEPROVISIONING (containers exited, the network interface
    // being detached) are demonstrably down, whatever ECS's desired status for the task says.
    const foreignUp = tasks.filter(
      (t) => !isOurs(t) && t.lastStatus !== "STOPPED" && t.lastStatus !== "DEPROVISIONING",
    );
    // Strays: after our scale-up, while ours is the PRIMARY deployment, tasks of another deployment whose app container
    // never started, and that ECS is stopping (desired STOPPED) or that an older deployment of this service launched
    // (ECS does when scaling up next to an ACTIVE older deployment). They're waited out (bounded, below). Any other
    // foreign task, one whose app ran included (even if ECS is replacing it), goes back through confirmed STOPPED.
    const olderIds = new Set(svc.deployments.filter((d) => d.id !== row.deployment_id).map((d) => d.id));
    const strays =
      row.start_scaled && primary?.id === row.deployment_id
        ? foreignUp.filter((t) => appNeverStarted(t) && (t.desiredStatus === "STOPPED" || olderIds.has(t.startedBy)))
        : [];
    const persistent = foreignUp.filter((t) => !strays.includes(t));
    const driftReason =
      svc.taskDefinition !== target
        ? `the service runs ${svc.taskDefinition.split("/").pop()}`
        : primary?.id !== row.deployment_id
          ? `the PRIMARY deployment is ${primary?.id ?? "none"}, not ${row.deployment_id}`
          : row.start_scaled && svc.desiredCount !== 1
            ? `desired count ${svc.desiredCount}`
            : svc.desiredCount > 1
              ? `desired count ${svc.desiredCount}`
              : persistent.some((t) => t.desiredStatus === "RUNNING")
                ? `a task of ${whose(persistent.find((t) => t.desiredStatus === "RUNNING")!)} is meant to run`
                : "";
    if (driftReason) {
      // One mismatch right after an update may be ECS's read lag: act when seen on two passes in a row.
      if (row.start_drift_seen) {
        await backToStopping(`drift while starting: ${driftReason}`);
        return true;
      }
      this.info(app.id, `drift seen once while starting (${driftReason}); checking again`);
      await this.transition(lease, row, { start_drift_seen: 1, retry_at: this.now() + this.startPollMs(app.id) });
      return false;
    }
    if (row.start_drift_seen) await this.transition(lease, row, { start_drift_seen: 0 });
    // Ours runs (or may), and another deployment's task is not down and its app ran (or may have): they could both
    // write. Not read lag (the task is listed): straight back through confirmed STOPPED.
    if (row.start_scaled && persistent.length > 0) {
      const t = persistent[0]!;
      await backToStopping(`task ${taskId(t.taskArn)} of ${whose(t)} is ${t.lastStatus} while ours starts`);
      return true;
    }
    // A stray is waited out, up to STRAY_WAIT_MS: ECS starts ours only once it's gone (maximum 100%). Its app never
    // ran; should it start anyway, the task is no stray any more (above). Still meant to run after the bound: back
    // through confirmed STOPPED. Still stopping: StopTask, and wait on, within the start's 10-minute ceiling.
    if (strays.length > 0) {
      const since = row.start_stray_since || this.now();
      const waited = this.now() - since;
      const t = strays[0]!;
      if (this.now() - windowStart > START_CEILING_MS) {
        const reason =
          `Amazon ECS couldn't start the app within 10 minutes: task ${taskId(t.taskArn)} of an older deployment ` +
          `didn't stop`;
        await this.failStart(lease, row, app, reason, svc, tasks.filter(isOurs));
        return true;
      }
      const what =
        `task ${taskId(t.taskArn)} of an older deployment (${t.startedBy || "unknown"}; ` +
        `${t.lastStatus}, desired ${t.desiredStatus})`;
      if (waited > STRAY_WAIT_MS) {
        const running = strays.find((s) => s.desiredStatus === "RUNNING");
        if (running) {
          await backToStopping(
            `task ${taskId(running.taskArn)} of another deployment is still meant to run after ${STRAY_WAIT_MS / 1000} s`,
          );
          return true;
        }
        for (const s of strays) await this.stopTask(lease, s.taskArn, "Easier: replaced by the app's new deployment");
      }
      this.info(app.id, `waiting out ${what} (${Math.round(waited / 1000)} s)`);
      if (!row.start_stray_since) {
        await this.transition(lease, row, {
          start_stray_since: since,
          retry_at: this.now() + this.startPollMs(app.id),
        });
        return false;
      }
      return this.scheduleNext(lease, row, this.startPollMs(app.id));
    }
    if (row.start_stray_since) {
      const waited = this.now() - row.start_stray_since;
      const gone = tasks
        .filter((t) => !isOurs(t) && !foreignUp.includes(t))
        .sort((a, b) => b.createdAt - a.createdAt)[0];
      this.info(
        app.id,
        `stray ${gone ? `task ${taskId(gone.taskArn)}` : "task"} gone after ${Math.round(waited / 1000)} s`,
      );
      await this.transition(lease, row, { start_stray_since: 0, start_stray_ms: row.start_stray_ms + waited });
      return true;
    }
    const ours = tasks.filter(isOurs);
    const stopped = ours.filter((t) => t.lastStatus === "STOPPED" || t.desiredStatus === "STOPPED");
    const unpullable = stopped.find((t) => PULL_OR_INIT_FAILURE.test(stopReasons(t)));
    if (unpullable) {
      await this.failStart(lease, row, app, stopReasons(unpullable), svc, ours);
      return true;
    }
    if (stopped.some(isHealthCheckStop)) {
      const reason = `The app failed its health checks; ${PORT_HINT}`;
      await this.failStart(lease, row, app, reason, svc, ours);
      return true;
    }
    if (stopped.filter((t) => t.lastStatus === "STOPPED" && isCrashStop(t)).length >= 2) {
      const reason = `The app stopped twice while starting; ${PORT_HINT} and keep running`;
      await this.failStart(lease, row, app, reason, svc, ours);
      return true;
    }
    if (!primary) return this.scheduleNext(lease, row, this.startPollMs(app.id));
    if (row.start_scaled && primary.rolloutState === "FAILED") {
      const reason = `Amazon ECS failed the deployment: ${primary.rolloutStateReason}`;
      await this.failStart(lease, row, app, reason, svc, ours);
      return true;
    }
    if (this.now() - windowStart > START_CEILING_MS) {
      const reason = `The app didn't become healthy within 10 minutes; ${PORT_HINT}`;
      await this.failStart(lease, row, app, reason, svc, ours);
      return true;
    }
    if (!row.start_scaled) {
      if (svc.desiredCount === 1) {
        // Our scale-up went through but its answer (or the write after it) was lost.
        await this.transition(lease, row, { start_scaled: 1, retry_at: this.now() + this.startPollMs(app.id) });
        return false;
      }
      // Nothing else may still run: every task not started by our deployment is down (STOPPED, or DEPROVISIONING: its
      // containers have exited, only the network interface is still being detached), as the service's counts say too.
      // A task ECS already wants stopped (desired STOPPED) but still DEACTIVATING or STOPPING is in no deployment's
      // counts, and its app may still write during its stop timeout.
      const older = svc.deployments.filter((d) => d.id !== row.deployment_id);
      const notDown = foreignUp[0];
      if (notDown && this.now() - row.phase_started_at > STOP_DEADLINE_MS) {
        for (const t of foreignUp) await this.stopTask(lease, t.taskArn, "Easier: stop deadline passed");
      }
      const wait = older.some((d) => d.desiredCount > 0 || d.runningCount > 0 || d.pendingCount > 0)
        ? "an older deployment still wants or runs tasks"
        : notDown
          ? `task ${taskId(notDown.taskArn)} of ${whose(notDown)} is ${notDown.lastStatus}`
          : svc.runningCount > 0 || svc.pendingCount > 0
            ? `the service reports ${svc.runningCount} running and ${svc.pendingCount} pending tasks`
            : "";
      if (wait) {
        this.info(app.id, `waiting to scale deployment ${row.deployment_id} to 1: ${wait}`);
        return this.scheduleNext(lease, row, this.startPollMs(app.id));
      }
      // An older ACTIVE deployment (even at zero): a scale-up now would make ECS launch a stray from it. Waited for
      // up to DEPLOYMENT_SETTLE_WAIT_MS, then the scale-up goes ahead (a stray is then waited out, above). DRAINING
      // ones don't hold it: on ECS strays came only from the ACTIVE predecessor, which turned DRAINING within 10 s of
      // its last task stopping, while DRAINING lasted up to ~40 s more.
      const listed = older.filter((d) => d.status === "ACTIVE");
      const gateSince = row.start_gate_since || this.now();
      const gated = this.now() - gateSince;
      if (listed.length > 0 && gated < DEPLOYMENT_SETTLE_WAIT_MS) {
        this.info(
          app.id,
          `waiting to scale deployment ${row.deployment_id} to 1: older deployment(s) ` +
            `${listed.map((d) => d.id).join(", ")} still ACTIVE (${Math.round(gated / 1000)} s)`,
        );
        if (!row.start_gate_since) {
          await this.transition(lease, row, {
            start_gate_since: gateSince,
            retry_at: this.now() + this.startPollMs(app.id),
          });
          return false;
        }
        return this.scheduleNext(lease, row, this.startPollMs(app.id));
      }
      if (row.start_gate_since) {
        this.info(
          app.id,
          listed.length > 0
            ? `older deployments still ACTIVE after ${Math.round(gated / 1000)} s; scaling anyway`
            : `older deployments drained after ${Math.round(gated / 1000)} s`,
        );
      }
      try {
        await this.updateService(
          lease,
          { serviceName: name, desiredCount: 1 },
          `start ${row.op_kind}: scale deployment ${row.deployment_id} to 1`,
        );
      } catch (err) {
        if (lease.lost) throw new LeaseLost();
        // Ambiguous: the next pass sees desired 1 (adopted) or 0 (sent again; it only scales our deployment).
        if (!isDefinitiveRejection(err)) throw err;
        return this.startRejected(lease, app, err);
      }
      await this.transition(lease, row, {
        start_scaled: 1,
        start_gate_ms: row.start_gate_ms + (row.start_gate_since ? gated : 0),
        retry_at: this.now() + this.startPollMs(app.id),
      });
      return false;
    }
    // Done when our deployment's task, the only one not down (as for the scale-up gate, STOPPED and DEPROVISIONING
    // tasks are), runs, is meant to keep running, passes its health checks (both containers'), and the IAP can reach
    // it: Cloud Map's DNS answers its address (routableInCloudMap). ECS calling the deployment COMPLETED also does
    // (e.g. when Cloud Map's health can't be read). A later FAILED is the steady phase's (stepSteady).
    const up = tasks.filter((t) => t.lastStatus !== "STOPPED" && t.lastStatus !== "DEPROVISIONING");
    const only = up.length === 1 ? up[0]! : null;
    if (
      only &&
      isOurs(only) &&
      only.taskDefinitionArn === target &&
      only.lastStatus === "RUNNING" &&
      only.desiredStatus === "RUNNING" &&
      only.healthStatus === "HEALTHY"
    ) {
      // The fast path's deployment completed long ago (and a count-only change may not reopen its rollout): only
      // Cloud Map counts there, or ECS's health check when Cloud Map can't be read.
      const routable =
        row.start_fast || primary.rolloutState !== "COMPLETED" ? await this.routableInCloudMap(app, row, only) : null;
      const done: { readonly via: CompletionVia; readonly label: string } | null =
        !row.start_fast && primary.rolloutState === "COMPLETED"
          ? { via: "deployment_completed", label: "deployment completed" }
          : routable?.via
            ? { via: routable.via, label: routable.label }
            : row.start_fast && routable === null
              ? { via: "ecs_health_cloud_map_unreadable", label: "healthy in ECS; Cloud Map unreadable" }
              : null;
      const id = taskId(only.taskArn);
      const wait = this.healthyWaits.get(app.id);
      const waiting = wait?.task === id ? wait : null;
      if (done) {
        this.discoveryFailures.delete(app.id);
        this.healthyWaits.delete(app.id);
        const afterMs = waiting ? this.now() - waiting.since : 0;
        const after = waiting ? `; ${Math.round(afterMs / 1000)} s after ECS reported it HEALTHY` : "";
        this.info(app.id, `task ${id} of deployment ${row.deployment_id} is healthy (${done.label}${after})`);
        await this.complete(lease, row, app, td, { via: done.via, afterEcsHealthyMs: afterMs });
        return true;
      }
      // Once per start: the split between ECS's health check and what completion still waits for.
      if (!waiting) {
        this.healthyWaits.set(app.id, { task: id, since: this.now() });
        const reason = routable?.reason ?? "Cloud Map's health can't be read; for ECS's COMPLETED";
        this.info(
          app.id,
          `task ${id} is HEALTHY in ECS ${Math.round((this.now() - row.phase_started_at) / 1000)} s into the start ` +
            `(path ${row.start_fast ? "fast" : "forced"}); still waiting: ${reason}`,
        );
      }
    }
    return this.scheduleNext(lease, row, this.startPollMs(app.id));
  }

  /**
   * Whether Cloud Map's DNS answers the task's address, which is what the IAP dials (the route's container_host is
   * the service's name). The records are MULTIVALUE A records, one per registered instance, each with its custom
   * health check: Route 53 answers the healthy ones, and when none is healthy, all of them. So the task is answered
   * once it's HEALTHY in Cloud Map, or once it's registered as the service's only instance, whatever its health: ECS
   * registers each task UNHEALTHY, reports HEALTHY ~20–25 s after its own health check passes, and Cloud Map applies
   * that ~20–30 s later (canary, December 2026), while the record is there from the registration on. With another
   * instance registered, only Cloud Map's HEALTHY counts; so too with the CloudMapOnlyInstance kill switch. No
   * instance at all (AWS answers InstanceNotFound) is "not listed yet". null when Cloud Map's health can't be read
   * (logged on the first failure in a row, then every DISCOVERY_LOG_EVERY-th).
   */
  private async routableInCloudMap(
    app: AppRecord,
    row: ContainerServiceRecord,
    task: TaskObservation,
  ): Promise<Routability | null> {
    if (!row.discovery_service_arn) return null;
    let health: Readonly<Record<string, string>>;
    try {
      health = await this.aws.discoveryHealth(row.discovery_service_arn);
    } catch (err) {
      if (!isInstanceNotFound(err)) return this.discoveryUnreadable(app, row, err);
      health = {};
    }
    this.discoveryFailures.delete(app.id);
    const id = taskId(task.taskArn);
    const status = health[id];
    if (status === undefined) return { reason: "Cloud Map doesn't list it yet" };
    if (status === "HEALTHY") return { via: "cloud_map_healthy", label: "healthy in Cloud Map" };
    const others = Object.entries(health).filter(([other]) => other !== id);
    if (others.length === 0) {
      return this.config.cloudMapOnlyInstance === false
        ? { reason: `it is Cloud Map's only instance, ${status} (CloudMapOnlyInstance disabled: waiting for HEALTHY)` }
        : { via: "only_instance", label: `Cloud Map's only instance, ${status}: its DNS answers it` };
    }
    const listed = others.map(([other, s]) => `${other} ${s}`).join(", ");
    return { reason: `it is ${status} in Cloud Map, which also lists ${listed}` };
  }

  /** A failed Cloud Map health read, e.g. a data-plane stack without servicediscovery:GetInstancesHealthStatus yet. */
  private discoveryUnreadable(app: AppRecord, row: ContainerServiceRecord, err: unknown): null {
    const failures = (this.discoveryFailures.get(app.id) ?? 0) + 1;
    this.discoveryFailures.set(app.id, failures);
    if (failures === 1 || failures % DISCOVERY_LOG_EVERY === 0) {
      this.info(
        app.id,
        `Cloud Map health unavailable (${describeError(err)}; ${failures} failed reads in a row); ` +
          (row.start_fast ? "completing on ECS's health check" : "completing on ECS's COMPLETED"),
      );
    }
    return null;
  }

  /**
   * AWS rejected a start call (the forced deployment or the scale-up; a 4xx, throttling included): nothing was
   * applied, so the marker goes. The start is retried with backoff and fails after MAX_APPLY_ATTEMPTS rejections, like
   * any failed start.
   */
  private async startRejected(lease: Lease, app: AppRecord, err: unknown): Promise<boolean> {
    const row = (await this.store.containerServices.get(app.id))!;
    const message = redact(`Amazon ECS refused to start the app: ${describeError(err)}`, await this.secretsOf(app.id));
    const attempts = row.start_attempts + 1;
    console.warn(`[container-runtime] ${app.id}: start rejected (attempt ${attempts}): ${message}`);
    if (attempts >= MAX_APPLY_ATTEMPTS) {
      await this.transition(lease, row, { start_requested_at: 0, start_attempts: attempts, last_error: message });
      await this.failStart(lease, (await this.store.containerServices.get(app.id))!, app, message, null, []);
      return true;
    }
    await this.transition(lease, row, {
      start_requested_at: 0,
      start_attempts: attempts,
      last_error: message,
      retry_at: this.now() + backoffMs(attempts),
    });
    return false;
  }

  /**
   * The wake fast path (§6.8): right after a sleep, which only scaled the service's deployment to 0, a wake of the
   * same revision can scale that deployment back to 1. No new deployment, so no predecessor turns ACTIVE: no gate and
   * no stray. Only when nothing else is there: the revision served before, the service on it, its PRIMARY deployment
   * the only one and not FAILED, and every task confirmed STOPPED.
   */
  private async wakeFastPath(
    row: ContainerServiceRecord,
    svc: ServiceObservation,
    target: string,
    name: string,
  ): Promise<{ readonly deploymentId: string; readonly rolloutState: string } | { readonly reason: string }> {
    if (row.force_new_deployment) return { reason: "a new deployment is due (a retry or a restart)" };
    if (row.target_task_def_id !== row.serving_task_def_id) return { reason: "the wake starts another revision" };
    if (!row.discovery_service_arn) return { reason: "no Cloud Map service to confirm the task with" };
    if (svc.taskDefinition !== target) return { reason: `the service runs ${svc.taskDefinition.split("/").pop()}` };
    const primary = svc.deployments.find((d) => d.status === "PRIMARY");
    if (!primary) return { reason: "the service has no PRIMARY deployment" };
    if (primary.taskDefinition !== target) {
      return { reason: `deployment ${primary.id} runs ${primary.taskDefinition.split("/").pop()}` };
    }
    if (primary.rolloutState === "FAILED") return { reason: `deployment ${primary.id} failed` };
    const others = svc.deployments.filter((d) => d.id !== primary.id && d.status !== "INACTIVE");
    if (others.length > 0) {
      return { reason: `deployment(s) ${others.map((d) => `${d.id} (${d.status})`).join(", ")} still listed` };
    }
    if (svc.desiredCount !== 0 || svc.runningCount !== 0 || svc.pendingCount !== 0) {
      return {
        reason: `the service is at desired ${svc.desiredCount}, ${svc.runningCount} running, ${svc.pendingCount} pending`,
      };
    }
    const live = (await this.aws.listTasks(name)).find((t) => t.lastStatus !== "STOPPED");
    if (live) return { reason: `task ${taskId(live.taskArn)} is ${live.lastStatus}` };
    return { deploymentId: primary.id, rolloutState: primary.rolloutState };
  }

  private async stepSteady(lease: Lease, row: ContainerServiceRecord, app: AppRecord): Promise<boolean> {
    const name = this.serviceName(app);
    const td = await this.store.containerServices.getTaskDef(row.target_task_def_id);
    const svc = await this.aws.describeService(name);
    const tasks = svc ? await this.aws.listTasks(name) : [];
    const live = tasks.filter((t) => t.lastStatus !== "STOPPED" && t.desiredStatus === "RUNNING");
    const now = this.now();
    // A start completes before ECS finishes the deployment (stepStarting); ECS can still fail it afterwards (its
    // circuit breaker). Like drift, that's a restore through confirmed STOPPED.
    const failed = svc?.deployments.find((d) => d.status === "PRIMARY" && d.rolloutState === "FAILED");
    // Someone changed the service behind our back (or a stale writer did): stop and start the same revision again.
    const drift =
      !svc ||
      !td?.arn ||
      svc.taskDefinition !== td.arn ||
      svc.desiredCount !== 1 ||
      live.some((t) => t.taskDefinitionArn !== td.arn) ||
      failed !== undefined;
    // From here on the op re-applies the serving revision: a failure to start is a restore's (backoff, retry).
    if (drift) {
      await this.transition(
        lease,
        row,
        {
          op_kind: "restore",
          phase: "stopping",
          phase_started_at: now,
          op_started_at: now,
          start_window_at: 0,
          retry_at: 0,
        },
        {
          state: "restarting",
          reason: failed
            ? `Amazon ECS failed deployment ${failed.id}: ${failed.rolloutStateReason}`
            : "drift while steady",
        },
      );
      return true;
    }
    const healthy = live.filter((t) => t.lastStatus === "RUNNING" && t.healthStatus === "HEALTHY");
    if (healthy.length > 0) {
      if (row.state !== "running") {
        await this.transition(
          lease,
          row,
          { restarting_since: 0, retry_at: now + STEADY_POLL_MS },
          { state: "running" },
        );
        return false;
      }
      return this.scheduleNext(lease, row, STEADY_POLL_MS);
    }
    // ECS is replacing the task (a crash, a failed health check, Fargate retirement).
    if (row.state !== "restarting") {
      await this.transition(
        lease,
        row,
        { restarting_since: now, retry_at: now + TRANSITION_POLL_MS },
        { state: "restarting" },
      );
      return false;
    }
    if (now - row.restarting_since > RESTART_CEILING_MS) {
      await this.transition(
        lease,
        row,
        {
          op_kind: "restore",
          phase: "failed",
          phase_started_at: now,
          attempts: 1,
          retry_at: now + backoffMs(1),
          last_error: "The app stopped and didn't come back within 10 minutes",
          diagnostics_json: this.diagnostics(svc, tasks, await this.secretsOf(row.app_id)),
        },
        { state: "failed" },
      );
      return false;
    }
    return this.scheduleNext(lease, row, TRANSITION_POLL_MS);
  }

  /** Backoff elapsed: try the same revision again with a new ECS deployment. */
  private async stepFailed(lease: Lease, row: ContainerServiceRecord): Promise<boolean> {
    if (row.op_kind === "deploy" || row.op_kind === "rollback") {
      // A failed deploy/rollback handed over to a queued op that was then dropped: never retry it, stop instead.
      await this.transition(
        lease,
        row,
        {
          desired_count: 0,
          op_gen: row.op_gen + 1,
          op_kind: "stop",
          op_actor_id: "system",
          op_actor_type: "system",
          phase: "stopping",
          phase_started_at: this.now(),
          restore_reason: "",
          retry_at: 0,
        },
        { state: "failed" },
      );
      return true;
    }
    if (row.retry_at > this.now()) return false;
    await this.transition(
      lease,
      row,
      { force_new_deployment: 1, phase: "stopping", phase_started_at: this.now(), start_window_at: 0, retry_at: 0 },
      { state: "restarting" },
    );
    return true;
  }

  /**
   * Desired 0, confirmed STOPPED. ECS is still checked: a late or stale write (desired > 0, a task running) is undone
   * at once and reported, back through confirmed STOPPED. The capacity slot goes back unless held, still wanted (an op
   * or build ahead), or just reserved (a deploy about to create its build row). Clean checks back off from 1 to 10
   * minutes for every app, deleted ones too (a late stale write could start one). Any op or queue change makes the
   * next pass immediate again (see ContainerServices).
   */
  private async stepIdle(lease: Lease, row: ContainerServiceRecord, app: AppRecord): Promise<boolean> {
    const name = this.serviceName(app);
    const svc = await this.aws.describeService(name);
    if (svc) {
      const tasks = await this.aws.listTasks(name);
      const live = tasks.filter((t) => t.lastStatus !== "STOPPED");
      if (svc.desiredCount > 0 || svc.runningCount > 0 || svc.pendingCount > 0 || live.length > 0) {
        const fence = () => this.fence(lease);
        console.warn(`[container-runtime] ${app.id}: ECS runs the app while it should be stopped; stopping it`);
        if (svc.desiredCount > 0) {
          await this.updateService(lease, { serviceName: name, desiredCount: 0 }, "the app is meant to be stopped");
        }
        for (const task of live) {
          if (task.desiredStatus !== "STOPPED") await this.stopTask(lease, task.taskArn, "Easier: the app is stopped");
        }
        await this.transition(lease, row, {
          phase: "stopping",
          phase_started_at: this.now(),
          last_error: IDLE_DRIFT_ERROR,
          idle_checks: 0,
          retry_at: 0,
        });
        return true;
      }
    }
    // A clean check: release the capacity slot if it can go, then back off.
    const release =
      row.capacity_reserved &&
      !row.maintenance_hold &&
      !(app.always_on && app.state === "active") &&
      row.desired_count === 0 &&
      !row.next_op_kind &&
      this.now() - row.capacity_reserved_at >= RESERVATION_GRACE_MS &&
      !(await this.store.containerServices.hasBuildInFlight(row.app_id));
    const checks = row.idle_checks + 1;
    const retryAt = this.now() + Math.min(IDLE_POLL_MS * 2 ** (checks - 1), MAX_IDLE_POLL_MS);
    // Conditional on nothing queued and the reservation unchanged since this pass read them: a wake reserves the slot
    // (renewing it) before it queues, and must keep it.
    await this.transition(
      lease,
      row,
      { ...(release ? { capacity_reserved: 0, woken_anonymously: 0 } : {}), idle_checks: checks, retry_at: retryAt },
      { nextGen: row.next_gen, ...(release ? { capacityReservedAt: row.capacity_reserved_at } : {}) },
    );
    return false;
  }

  private async secretsOf(appId: string): Promise<string[]> {
    return Object.values(await this.store.documents.read(ControlDocs.appSecrets(appId)));
  }

  /** Raw ECS facts about a failed start (redacted); friendly classification comes later. */
  private diagnostics(
    svc: ServiceObservation | null,
    tasks: readonly TaskObservation[],
    secrets: readonly string[],
  ): string {
    const clean = (s: string) => redact(s, secrets);
    return JSON.stringify({
      tasks: tasks.slice(-5).map((t) => ({
        task: taskId(t.taskArn),
        last_status: t.lastStatus,
        health: t.healthStatus,
        stop_code: t.stopCode || null,
        stopped_reason: clean(t.stoppedReason) || null,
        containers: t.containers.map((c) => ({ name: c.name, exit_code: c.exitCode, reason: clean(c.reason) || null })),
      })),
      events: (svc?.events ?? []).map((e) => ({ at: new Date(e.at).toISOString(), message: clean(e.message) })),
    });
  }

  /** The end of the app container's log of the latest failed task, redacted and capped; '' when unavailable. */
  private async appLogTail(app: AppRecord, tasks: readonly TaskObservation[], secrets: readonly string[]) {
    const task = [...tasks].filter((t) => t.lastStatus === "STOPPED").sort((a, b) => b.stoppedAt - a.stoppedAt)[0];
    if (!task) return "";
    try {
      const lines = await this.aws.getLogTail(this.logGroupName(app.id), `app/app/${taskId(task.taskArn)}`);
      return redactedLogTail(lines, secrets, LOG_TAIL_LIMITS);
    } catch (err) {
      console.error(`[container-runtime] reading the log of ${task.taskArn} failed:`, describeError(err));
      return "";
    }
  }

  /** The op's revision didn't start; what happens next depends on the op (§3 "Failure"). */
  private async failStart(
    lease: Lease,
    row: ContainerServiceRecord,
    app: AppRecord,
    reason: string,
    svc: ServiceObservation | null,
    fresh: readonly TaskObservation[],
  ): Promise<void> {
    const secrets = await this.secretsOf(app.id);
    const cleanReason = redact(reason, secrets);
    const diagnostics = this.diagnostics(svc, fresh, secrets);
    const logTail = await this.appLogTail(app, fresh, secrets);
    const target = await this.store.releases.get(app.id, row.target_release_id);
    const seq = target?.seq_num ?? "?";
    console.warn(`[container-runtime] ${row.op_kind} of ${app.id} failed to start: ${cleanReason}`);

    if (row.op_kind === "deploy" || row.op_kind === "rollback") {
      const what = row.op_kind === "deploy" ? `Deploy of release #${seq}` : `Rollback to release #${seq}`;
      if (row.op_kind === "deploy") {
        await this.failDeployBuild(
          lease,
          row.target_release_id,
          app.id,
          `The release failed to start: ${cleanReason}`,
          logTail,
        );
      } else {
        await this.store.audit.record(
          app.id,
          "system",
          "system",
          "app.rollback.failed",
          `${what} failed: ${cleanReason}`,
          {
            release_id: row.target_release_id,
          },
        );
      }
      await this.restoreOrStop(lease, row, app, {
        restoreReason: `${what} failed`,
        lastError: `${what} failed: ${cleanReason}`,
        diagnostics,
        logTail,
      });
      return;
    }

    if (row.op_kind === "wake") {
      await this.failWake(lease, row, app, cleanReason, diagnostics, logTail);
      return;
    }

    // A config change goes back to the last good revision (it still holds the previous environment) and stays unsynced
    // until the config changes again.
    const serving =
      row.op_kind === "config" ? await this.store.containerServices.getTaskDef(row.serving_task_def_id) : null;
    if (serving?.arn && serving.id !== row.target_task_def_id) {
      await this.transition(lease, row, {
        target_task_def_id: serving.id,
        target_release_id: serving.release_id,
        target_env_gen: serving.env_gen,
        op_gen: row.op_gen + 1,
        op_kind: "restore",
        op_actor_id: "system",
        op_actor_type: "system",
        restore_reason: "Applying the configuration change failed",
        start_window_at: 0,
        failed_env_gen: row.target_env_gen,
        phase: "stopping",
        phase_started_at: this.now(),
        last_error: `Applying the configuration change failed: ${cleanReason}`,
        diagnostics_json: diagnostics,
        log_tail: logTail,
        retry_at: 0,
      });
      return;
    }

    const attempts = row.attempts + 1;
    await this.transition(
      lease,
      row,
      {
        phase: "failed",
        phase_started_at: this.now(),
        attempts,
        retry_at: this.now() + backoffMs(attempts),
        last_error: `The app failed to start: ${cleanReason}`,
        diagnostics_json: diagnostics,
        log_tail: logTail,
        ...(row.op_kind === "config" ? { failed_env_gen: row.target_env_gen } : {}),
      },
      { state: "failed" },
    );
  }

  /**
   * A wake that didn't start (§6.3 "Failed wake"):
   * 1. on a fresh revision (the config changed while the app slept): back to the last good one, as for a config op;
   * 2. on the serving revision, an infrastructure failure: retried once, through confirmed STOPPED;
   * 3. otherwise the op ends asleep: the task stops, wakes are refused for a cooldown (5 minutes, doubling up to 30),
   *    and the capacity slot goes once the task is confirmed STOPPED.
   */
  private async failWake(
    lease: Lease,
    row: ContainerServiceRecord,
    app: AppRecord,
    reason: string,
    diagnostics: string,
    logTail: string,
  ): Promise<void> {
    const now = this.now();
    const report = { diagnostics_json: diagnostics, log_tail: logTail };
    const serving = await this.store.containerServices.getTaskDef(row.serving_task_def_id);
    if (serving?.arn && serving.id !== row.target_task_def_id) {
      await this.transition(lease, row, {
        ...report,
        target_task_def_id: serving.id,
        target_release_id: serving.release_id,
        target_env_gen: serving.env_gen,
        op_gen: row.op_gen + 1,
        failed_env_gen: row.target_env_gen,
        restore_reason: "Applying the configuration change failed",
        start_window_at: 0,
        phase: "stopping",
        phase_started_at: now,
        last_error: `Applying the configuration change failed: ${reason}`,
        retry_at: 0,
      });
      return;
    }
    if (isInfrastructureFailure(reason) && !row.wake_retried) {
      await this.transition(
        lease,
        row,
        {
          ...report,
          wake_retried: 1,
          force_new_deployment: 1,
          start_window_at: 0,
          phase: "stopping",
          phase_started_at: now,
          last_error: `The app failed to wake (retrying once): ${reason}`,
          retry_at: 0,
        },
        { reason: "wake failed for the infrastructure; one retry" },
      );
      return;
    }
    const failures = row.wake_failures + 1;
    const cooldown = Math.min(WAKE_COOLDOWN_MS * 2 ** (failures - 1), MAX_WAKE_COOLDOWN_MS);
    const message = `The app failed to wake: ${reason}`;
    await this.transition(
      lease,
      row,
      {
        ...report,
        desired_count: 0,
        op_gen: row.op_gen + 1,
        op_kind: "sleep",
        op_actor_id: "system",
        op_actor_type: "system",
        phase: "stopping",
        phase_started_at: now,
        restore_reason: "",
        wake_failures: failures,
        wake_failed_until: now + cooldown,
        wake_retried: 0,
        wake_trigger: "",
        woken_anonymously: 0,
        last_error: message,
        retry_at: 0,
      },
      {
        state: "asleep",
        reason: `wake failed; wakes refused for ${cooldown / MINUTE} minutes`,
        inTx: (tx) => this.store.audit.record(app.id, "system", "system", "app.wake_failed", message, { failures }, tx),
      },
    );
    this.wakeMetric(app.id, { kind: "failed", failures, opKind: row.op_kind });
  }

  /**
   * The sleep (§6.5), decided by ContainerSleep once confirmed: in one transaction under the environment's activity
   * lock (which every report's ingestion takes too, so none commits around it), re-checked against what's committed:
   * no op, hold or newer request since, nothing in flight, and every member fresh, verified, able to wake, and
   * reported since the confirmation began, with no retired member still reporting. Then the route goes `asleep` and a
   * `sleep` op (a stop that keeps the app asleep) starts; it stops the task SLEEP_ROUTE_GRACE_MS later. False when
   * the app moved on meanwhile.
   */
  async applySleep(
    row: ContainerServiceRecord,
    sleep: { readonly before: ContainerSleepFields; readonly next: ContainerSleepFields },
    detail: { readonly windowMs: number; readonly idleSince: number },
  ): Promise<boolean> {
    const now = this.now();
    const envId = this.config.envId;
    await prepareActivityLock(this.store.db, envId);
    const done = await this.store.db
      .transaction(async (tx) => {
        await lockActivity(tx, envId);
        // The app's row before the sleep's `container_services` writes (lock order in store/deploy-fence.ts): a PR
        // close of a preview takes the app's row first, then stops its task.
        await lockAppRow(tx, row.app_id);
        const cur = await this.store.containerServices.get(row.app_id, tx);
        const app = await this.store.apps.getById(row.app_id, tx);
        const inFlight = await tx.get<{ n: number | string }>(
          `SELECT COUNT(*) AS n FROM iap_activity a JOIN iap_members m ON m.task_arn = a.task_arn
           WHERE a.app_id = ? AND a.in_flight > 0 AND m.retired_at = 0`,
          row.app_id,
        );
        const members = await tx.all<Record<string, unknown>>(
          "SELECT verified, wake_version, last_report_at FROM iap_members WHERE env_id = ? AND retired_at = 0",
          envId,
        );
        const retiredReporting = await tx.get<{ n: number | string }>(
          "SELECT COUNT(*) AS n FROM iap_members WHERE env_id = ? AND retired_at > 0 AND last_retired_report_at >= ?",
          envId,
          now - REPORT_FRESH_MS,
        );
        const membersOk =
          members.length > 0 &&
          Number(retiredReporting?.n ?? 0) === 0 &&
          members.every(
            (m) =>
              Number(m["verified"]) === 1 &&
              Number(m["wake_version"]) >= 1 &&
              Number(m["last_report_at"]) >= now - REPORT_FRESH_MS &&
              Number(m["last_report_at"]) > sleep.before.sleep_check_at,
          );
        if (
          !membersOk ||
          !cur ||
          !app ||
          app.state !== "active" ||
          app.always_on ||
          cur.op_gen !== row.op_gen ||
          cur.next_gen !== row.next_gen ||
          cur.next_op_kind ||
          cur.maintenance_hold ||
          cur.desired_count !== 1 ||
          (cur.phase !== "steady" && cur.phase !== "failed") ||
          cur.last_request_at !== row.last_request_at ||
          Number(inFlight?.n ?? 0) > 0
        ) {
          return false;
        }
        await this.options.beforeSleepWrites?.();
        if (!(await this.store.containerServices.updateSleep(tx, row.app_id, sleep.before, sleep.next))) return false;
        const written = await this.store.containerServices.patch(
          tx,
          row.app_id,
          {
            desired_count: 0,
            op_gen: row.op_gen + 1,
            op_kind: "sleep",
            op_actor_id: "system",
            op_actor_type: "system",
            op_started_at: now,
            phase: "stopping",
            phase_started_at: now,
            force_new_deployment: 0,
            restore_reason: "",
            attempts: 0,
            woken_anonymously: 0,
            wake_class: "",
            retry_at: now + SLEEP_ROUTE_GRACE_MS,
            state: "asleep",
          },
          { opGen: row.op_gen, nextGen: row.next_gen },
        );
        if (!written) throw new Overtaken();
        await tx.run("UPDATE apps SET container_state = 'asleep' WHERE id = ?", row.app_id);
        // Read again under the row lock that update took: an app change committed since the read above (e.g. a
        // quarantine) is in the route, never overtaken by the state read before it.
        const asleep = (await this.store.apps.getById(row.app_id, tx))!;
        await this.sse.publishInTx(
          tx,
          { type: "route.upsert", route: this.store.dataplane.routeRecord(asleep) },
          asleep.env_id,
        );
        await tx.run(
          "INSERT INTO container_sleep_shadow (id, app_id, env_id, slept_at, idle_window_ms) VALUES (?, ?, ?, ?, ?)",
          makeId("slp"),
          row.app_id,
          app.env_id,
          sleep.next.slept_at,
          detail.windowMs,
        );
        const idleMin = Math.round((now - detail.idleSince) / MINUTE);
        await this.store.audit.record(
          row.app_id,
          "system",
          "system",
          "app.slept",
          `The app went to sleep after ${idleMin} minutes without requests; the next request wakes it`,
          { idle_minutes: idleMin, idle_window_minutes: detail.windowMs / MINUTE },
          tx,
        );
        return true;
      })
      .catch((err: unknown) => {
        if (err instanceof Overtaken) return false;
        throw err;
      });
    if (done) {
      this.info(row.app_id, `sleep op steady → stopping [${row.state} → asleep]: idle for the window; stops in 5 s`);
      this.kick();
    }
    return done;
  }

  /**
   * The completion transaction (conditional on the lease and the op generation, after observing the target revision
   * serving): the route switches to the revision's token, and a deploy or rollback activates its release.
   */
  private async complete(
    lease: Lease,
    row: ContainerServiceRecord,
    app: AppRecord,
    td: ContainerTaskDefRecord,
    /** What completed it, and how long after the first pass that saw the task HEALTHY in ECS. */
    completion: { readonly via: CompletionVia; readonly afterEcsHealthyMs: number },
  ): Promise<void> {
    const release = await this.store.releases.get(app.id, td.release_id);
    if (!release) throw new Error(`release ${td.release_id} disappeared`);
    const actor = (await this.store.users.getById(row.op_actor_id)) ?? SYSTEM_ACTOR;
    const now = this.now();
    const restored = row.restore_reason
      ? `${row.restore_reason}. Restored release #${release.seq_num}; the app was unavailable from ` +
        `${new Date(row.op_started_at || now).toISOString()} to ${new Date(now).toISOString()}`
      : "";
    let updated: AppRecord | null;
    try {
      updated = await this.completeInTx(lease, row, app, td, completion, release, actor, now, restored);
    } catch (err) {
      if (!(err instanceof FenceStale)) throw err;
      // Replaced or unlinked during the rollout: the build fails, and the next step restores the active release
      // (`deployAbandoned`), as for a deploy a newer one superseded.
      await this.failDeployBuild(lease, release.id, app.id, `Not activated: ${STALE_FENCE_MESSAGE}`);
      throw new BuildGone();
    }
    if (row.wake_trigger) {
      this.wakeMetric(app.id, {
        kind: "woke",
        durationMs: now - (row.op_started_at || now),
        trigger: row.wake_trigger,
        opKind: row.op_kind,
      });
    }
    this.info(
      app.id,
      `${row.op_kind} op ${row.phase} → steady [${row.state} → running]: serving :${td.arn?.split(":").pop()} ` +
        `(${td.release_id}${updated ? ", now the active release" : ""}; ` +
        `path ${row.start_fast ? "fast" : "forced"}, gate ${Math.round(row.start_gate_ms / 1000)} s, ` +
        `stray wait ${Math.round(row.start_stray_ms / 1000)} s)`,
    );
    if (updated) await this.store.appConfig.writeRuntimeConfig(updated);
  }

  /** `complete`'s transaction; returns the app when a deploy or rollback activated its release. */
  private async completeInTx(
    lease: Lease,
    row: ContainerServiceRecord,
    app: AppRecord,
    td: ContainerTaskDefRecord,
    completion: { readonly via: CompletionVia; readonly afterEcsHealthyMs: number },
    release: ReleaseRecord,
    actor: UserRecord,
    now: number,
    restored: string,
  ): Promise<AppRecord | null> {
    return this.store.db.transaction(async (tx) => {
      if (row.op_kind === "deploy") {
        // The app's row before the fence (as on the static path); the read locks the fence's rows on Postgres, so an
        // unlink or newer claim waits for this commit or makes it see the change.
        await this.store.releases.lockForActivation(tx, release);
        if (!(await this.store.releases.fenceHolds(tx, release))) throw new FenceStale();
      } else {
        // The app's row before the first `container_services` write, for every op (store/deploy-fence.ts has the lock
        // order): a PR close deleting this preview takes the app's row and then stops its task.
        await lockAppRow(tx, app.id);
      }
      const written = await this.store.containerServices.patch(
        tx,
        app.id,
        {
          serving_task_def_id: td.id,
          serving_release_id: td.release_id,
          applied_op_gen: row.op_gen,
          synced_env_gen: td.env_gen,
          phase: "steady",
          phase_started_at: now,
          state: "running",
          restarting_since: 0,
          op_started_at: 0,
          restore_reason: "",
          attempts: 0,
          retry_at: now + STEADY_POLL_MS,
          last_error: restored,
          ...(restored ? {} : { diagnostics_json: "", log_tail: "" }),
          wake_trigger: "",
          wake_retried: 0,
          wake_failures: 0,
          wake_failed_until: 0,
        },
        { owner: lease.owner, now, opGen: row.op_gen },
      );
      if (!written) throw new Overtaken();
      if (row.wake_trigger) {
        const seconds = Math.round((now - (row.op_started_at || now)) / 1000);
        await this.store.audit.record(
          app.id,
          "system",
          "system",
          "app.woke",
          `The app woke up (${row.wake_trigger}) in ${seconds} s`,
          {
            trigger: row.wake_trigger,
            ...(row.wake_class ? { class: row.wake_class } : {}),
            wake_duration_ms: now - (row.op_started_at || now),
            path: row.start_fast ? "fast" : "forced",
            gate_s: Math.round(row.start_gate_ms / 1000),
            stray_wait_s: Math.round(row.start_stray_ms / 1000),
            via: completion.via,
            after_ecs_healthy_s: Math.round(completion.afterEcsHealthyMs / 1000),
          },
          tx,
        );
      }
      await tx.run("UPDATE apps SET container_state = 'running', container_token = ? WHERE id = ?", td.token, app.id);
      let activated: AppRecord | null = null;
      if (row.op_kind === "deploy") {
        if (!(await this.store.builds.markSucceeded(tx, release.id, "", td.env_gen))) throw new BuildGone();
        activated = await this.store.releases.markActive(tx, app, release);
        await this.store.releases.recordActivated(tx, activated, release, actor, release.actor_type, "deployed");
      } else if (row.op_kind === "rollback") {
        activated = await this.store.releases.markActive(tx, app, release);
        const actorType = row.op_actor_type === "agent" ? "agent" : "human";
        await this.store.releases.recordActivated(tx, activated, release, actor, actorType, "rolled_back");
      } else if (restored) {
        await this.store.audit.record(
          app.id,
          "system",
          "system",
          "app.restored",
          restored,
          { release_id: release.id },
          tx,
        );
      }
      await publishAppChangeInTx(this.store, this.sse, tx, app.id, { acl: activated !== null });
      return activated;
    });
  }
}
