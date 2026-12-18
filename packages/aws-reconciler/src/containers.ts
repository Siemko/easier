import {
  CreateServiceCommand as CreateEcsServiceCommand,
  DescribeServicesCommand,
  DescribeTasksCommand,
  ListTasksCommand,
  RegisterTaskDefinitionCommand,
  StopTaskCommand,
  UpdateServiceCommand,
  type RegisterTaskDefinitionCommandInput,
} from "@aws-sdk/client-ecs";
import { CreateAccessPointCommand, DescribeAccessPointsCommand } from "@aws-sdk/client-efs";
import { CreateRoleCommand, GetRoleCommand, PutRolePolicyCommand, type Role } from "@aws-sdk/client-iam";
import {
  CreateServiceCommand as CreateDiscoveryServiceCommand,
  GetInstancesHealthStatusCommand,
  GetServiceCommand,
} from "@aws-sdk/client-servicediscovery";
import { costTagMap, envTagValue, type CostTags } from "./tags.ts";

/** The part of an SDK client these operations use (lets tests fake AWS). */
export interface AwsApi {
  send(command: any, options?: { readonly abortSignal?: AbortSignal }): Promise<any>;
}

type Fence = () => Promise<void>;
const noFence: Fence = async () => {};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function errorName(err: unknown): string | undefined {
  return (err as { name?: string } | null)?.name;
}

/** The authorization tags, the cost allocation tags when given (the create calls may carry them), and `extra`. */
function appTags(appId: string, extra: Readonly<Record<string, string>> = {}, cost?: CostTags) {
  return Object.entries({
    "easier-app-id": appId,
    "easier:managed": "true",
    ...extra,
    ...(cost ? costTagMap(cost) : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// EFS access point: /app-data/<app_id>, forced to uid/gid 1000, created idempotently (ClientToken) and waited on.

export interface EnsureAccessPointInput {
  readonly appId: string;
  readonly fileSystemId: string;
  /** The access point recorded for the app, if any. */
  readonly accessPointId?: string;
  /** Cost allocation tags for a new access point (an existing one is tagged by tagAppResourcesWith). */
  readonly costTags?: CostTags;
  readonly waitTimeoutMs?: number;
  readonly pollMs?: number;
  readonly beforeMutation?: Fence;
}

export interface AccessPointRef {
  readonly accessPointId: string;
  readonly accessPointArn: string;
}

export async function ensureAccessPointWith(efs: AwsApi, input: EnsureAccessPointInput): Promise<AccessPointRef> {
  const fence = input.beforeMutation ?? noFence;
  let id = input.accessPointId;
  if (!id) {
    await fence();
    try {
      const created = await efs.send(
        new CreateAccessPointCommand({
          ClientToken: `easier-${input.appId}`.slice(0, 64),
          FileSystemId: input.fileSystemId,
          PosixUser: { Uid: 1000, Gid: 1000 },
          RootDirectory: {
            Path: `/app-data/${input.appId}`,
            CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: "0750" },
          },
          Tags: appTags(input.appId, { Name: `easier-app-${input.appId}` }, input.costTags).map(([Key, Value]) => ({
            Key,
            Value,
          })),
        }),
      );
      id = created.AccessPointId as string | undefined;
    } catch (err) {
      if (errorName(err) !== "AccessPointAlreadyExists") throw err;
      id = (err as { AccessPointId?: string }).AccessPointId;
    }
    if (!id) throw new Error("EFS returned no access point id");
  }
  const deadline = Date.now() + (input.waitTimeoutMs ?? 60_000);
  for (;;) {
    let ap: any;
    try {
      ap = (await efs.send(new DescribeAccessPointsCommand({ AccessPointId: id }))).AccessPoints?.[0];
    } catch (err) {
      if (errorName(err) !== "AccessPointNotFound") throw err;
    }
    if (!ap) throw new Error(`access point ${id} not found`);
    const owner = (ap.Tags ?? []).find((t: { Key?: string }) => t.Key === "easier-app-id")?.Value;
    if (ap.FileSystemId !== input.fileSystemId || owner !== input.appId) {
      throw new Error(`access point ${id} belongs to a different app or file system`);
    }
    if (ap.LifeCycleState === "available") return { accessPointId: id, accessPointArn: ap.AccessPointArn };
    if (ap.LifeCycleState !== "creating") throw new Error(`access point ${id} is ${ap.LifeCycleState}`);
    if (Date.now() > deadline) throw new Error(`timed out waiting for access point ${id}`);
    await sleep(input.pollMs ?? 1_000);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The app's task role: trusted by ECS tasks of this account, under the permissions boundary, allowed to mount and
// write the file system through its own access point only.

export interface EnsureTaskRoleInput {
  readonly roleName: string;
  readonly appId: string;
  readonly accountId: string;
  readonly permissionsBoundaryArn: string;
  readonly fileSystemArn: string;
  readonly accessPointArn: string;
  readonly beforeMutation?: Fence;
}

export function taskRoleTrustPolicy(accountId: string): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Service: "ecs-tasks.amazonaws.com" },
        Action: "sts:AssumeRole",
        Condition: { StringEquals: { "aws:SourceAccount": accountId } },
      },
    ],
  });
}

export function taskRoleEfsPolicy(fileSystemArn: string, accessPointArn: string): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"],
        Resource: fileSystemArn,
        Condition: { StringEquals: { "elasticfilesystem:AccessPointArn": accessPointArn } },
      },
    ],
  });
}

function assertOwnedRole(role: Role, appId: string, boundaryArn: string): void {
  if (role.PermissionsBoundary?.PermissionsBoundaryArn !== boundaryArn) {
    throw new Error(`role ${role.RoleName} exists without the app permissions boundary`);
  }
  if (role.Tags?.find((t) => t.Key === "easier-app-id")?.Value !== appId) {
    throw new Error(`role ${role.RoleName} belongs to a different app`);
  }
}

/** `created` is true when this call created the role (IAM needs a few seconds before ECS can assume it). */
export async function ensureTaskRoleWith(
  iam: AwsApi,
  input: EnsureTaskRoleInput,
): Promise<{ readonly roleArn: string; readonly created: boolean }> {
  const fence = input.beforeMutation ?? noFence;
  const getRole = async (): Promise<Role | null> => {
    try {
      return (await iam.send(new GetRoleCommand({ RoleName: input.roleName }))).Role ?? null;
    } catch (err) {
      if (errorName(err) === "NoSuchEntity" || errorName(err) === "NoSuchEntityException") return null;
      throw err;
    }
  };
  let created = false;
  let role = await getRole();
  if (role) {
    assertOwnedRole(role, input.appId, input.permissionsBoundaryArn);
  } else {
    await fence();
    try {
      role =
        (
          await iam.send(
            new CreateRoleCommand({
              RoleName: input.roleName,
              AssumeRolePolicyDocument: taskRoleTrustPolicy(input.accountId),
              PermissionsBoundary: input.permissionsBoundaryArn,
              Description: `Easier app ${input.appId} (ECS task role)`,
              Tags: appTags(input.appId).map(([Key, Value]) => ({ Key, Value })),
            }),
          )
        ).Role ?? null;
      created = true;
    } catch (err) {
      if (errorName(err) !== "EntityAlreadyExists" && errorName(err) !== "EntityAlreadyExistsException") throw err;
      role = await getRole();
      if (role) assertOwnedRole(role, input.appId, input.permissionsBoundaryArn);
    }
  }
  if (!role?.Arn) throw new Error(`could not create role ${input.roleName}`);
  await fence();
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: input.roleName,
      PolicyName: "easier-app-efs",
      PolicyDocument: taskRoleEfsPolicy(input.fileSystemArn, input.accessPointArn),
    }),
  );
  return { roleArn: role.Arn, created };
}

// ---------------------------------------------------------------------------------------------------------------
// Cloud Map service app-<short_id>: one A record per healthy task (ECS reports task health).

export interface EnsureDiscoveryServiceInput {
  readonly appId: string;
  readonly name: string;
  readonly namespaceId: string;
  /**
   * The environment, tagged on a new service as `easier:env`: the purge's delete grant refuses a service tagged for another
   * environment (Cloud Map has no resource name or namespace to scope a delete by). One adopted from an earlier
   * attempt, or made before this, may not have it.
   */
  readonly envId?: string;
  readonly beforeMutation?: Fence;
}

export async function ensureDiscoveryServiceWith(
  sd: AwsApi,
  input: EnsureDiscoveryServiceInput,
): Promise<{ readonly serviceArn: string }> {
  await (input.beforeMutation ?? noFence)();
  let serviceId: string | undefined;
  try {
    const res = await sd.send(
      new CreateDiscoveryServiceCommand({
        Name: input.name,
        NamespaceId: input.namespaceId,
        CreatorRequestId: `easier-${input.appId}`,
        DnsConfig: { RoutingPolicy: "MULTIVALUE", DnsRecords: [{ Type: "A", TTL: 10 }] },
        HealthCheckCustomConfig: { FailureThreshold: 1 },
        Tags: appTags(input.appId, input.envId ? { "easier:env": envTagValue(input.envId) } : {}).map(([Key, Value]) => ({
          Key,
          Value,
        })),
      }),
    );
    if (res.Service?.Arn) return { serviceArn: res.Service.Arn };
    serviceId = res.Service?.Id;
  } catch (err) {
    if (errorName(err) !== "ServiceAlreadyExists") throw err;
    serviceId = (err as { ServiceId?: string }).ServiceId;
  }
  if (!serviceId) throw new Error(`Cloud Map returned no service for ${input.name}`);
  const service = (await sd.send(new GetServiceCommand({ Id: serviceId }))).Service;
  if (service?.Name !== input.name || service?.NamespaceId !== input.namespaceId || !service.Arn) {
    throw new Error(`Cloud Map service ${serviceId} is not ${input.name}`);
  }
  return { serviceArn: service.Arn };
}

/**
 * Cloud Map's health of the service's instances, by instance id (ECS registers each task under its task id): HEALTHY,
 * UNHEALTHY or UNKNOWN. Instances not (or no longer) registered are absent.
 */
export async function getInstancesHealthWith(
  sd: AwsApi,
  input: { readonly serviceArn: string },
): Promise<Record<string, string>> {
  const serviceId = input.serviceArn.slice(input.serviceArn.lastIndexOf("/") + 1);
  const status: Record<string, string> = {};
  let nextToken: string | undefined;
  do {
    const res = await sd.send(new GetInstancesHealthStatusCommand({ ServiceId: serviceId, NextToken: nextToken }));
    Object.assign(status, res.Status ?? {});
    nextToken = res.NextToken;
  } while (nextToken);
  return status;
}

// ---------------------------------------------------------------------------------------------------------------
// Task definition: the app container behind the proxy sidecar, with the app's data on its access point at /data.

export interface AppTaskDefinitionSpec {
  readonly family: string;
  readonly appId: string;
  readonly releaseId: string;
  readonly region: string;
  readonly taskRoleArn: string;
  readonly executionRoleArn: string;
  readonly appImage: string;
  /** The runtime shim image (the sidecar), at the version the app image was wrapped with. */
  readonly shimImage: string;
  readonly servingToken: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly fileSystemId: string;
  readonly accessPointId: string;
  readonly logGroupName: string;
  readonly cpu: number;
  readonly memoryMiB: number;
  readonly costTags?: CostTags;
}

export const APP_PORT = 8080;
export const PROXY_PORT = 8088;

export function appTaskDefinitionInput(spec: AppTaskDefinitionSpec): RegisterTaskDefinitionCommandInput {
  const logs = (prefix: string) => ({
    logDriver: "awslogs" as const,
    options: {
      "awslogs-group": spec.logGroupName,
      "awslogs-region": spec.region,
      "awslogs-stream-prefix": prefix,
    },
  });
  return {
    family: spec.family,
    taskRoleArn: spec.taskRoleArn,
    executionRoleArn: spec.executionRoleArn,
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: String(spec.cpu),
    memory: String(spec.memoryMiB),
    runtimePlatform: { cpuArchitecture: "ARM64", operatingSystemFamily: "LINUX" },
    volumes: [
      {
        name: "data",
        efsVolumeConfiguration: {
          fileSystemId: spec.fileSystemId,
          transitEncryption: "ENABLED",
          authorizationConfig: { accessPointId: spec.accessPointId, iam: "ENABLED" },
        },
      },
    ],
    containerDefinitions: [
      {
        name: "proxy",
        image: spec.shimImage,
        essential: true,
        command: ["proxy"],
        user: "65534",
        readonlyRootFilesystem: true,
        portMappings: [{ containerPort: PROXY_PORT, protocol: "tcp" }],
        environment: [
          { name: "EASIER_APP_ID", value: spec.appId },
          { name: "EASIER_SERVING_TOKEN", value: spec.servingToken },
          { name: "EASIER_PROXY_UPSTREAM", value: `127.0.0.1:${APP_PORT}` },
        ],
        healthCheck: {
          command: ["CMD", "/runtime-shim", "healthcheck", "--proxy"],
          interval: 5,
          timeout: 3,
          retries: 3,
          startPeriod: 10,
        },
        linuxParameters: { capabilities: { drop: ["NET_RAW"] } },
        privileged: false,
        logConfiguration: logs("proxy"),
      },
      {
        name: "app",
        image: spec.appImage,
        essential: true,
        dependsOn: [{ containerName: "proxy", condition: "HEALTHY" }],
        environment: Object.entries(spec.environment)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, value]) => ({ name, value })),
        mountPoints: [{ sourceVolume: "data", containerPath: "/data", readOnly: false }],
        healthCheck: {
          command: ["CMD", "/opt/easier/runtime-shim", "healthcheck"],
          // ECS's minimum (like the sidecar's): a start completes on the first passing check.
          interval: 5,
          timeout: 5,
          retries: 3,
          startPeriod: 180,
        },
        stopTimeout: 30,
        // No raw sockets in the task's shared network namespace; no shared PID namespace (pidMode unset), so the
        // app can't signal the sidecar.
        linuxParameters: { capabilities: { drop: ["NET_RAW"] } },
        privileged: false,
        logConfiguration: logs("app"),
      },
    ],
    tags: appTags(spec.appId, { "easier-release-id": spec.releaseId }, spec.costTags).map(([key, value]) => ({
      key,
      value,
    })),
  };
}

/** ECS's validation errors can quote environment values (secrets): only the error name is reported. */
export async function registerTaskDefinitionWith(
  ecs: AwsApi,
  spec: AppTaskDefinitionSpec,
  beforeMutation: Fence = noFence,
): Promise<{ readonly taskDefinitionArn: string }> {
  await beforeMutation();
  let res: any;
  try {
    res = await ecs.send(new RegisterTaskDefinitionCommand(appTaskDefinitionInput(spec)));
  } catch (err) {
    throw new Error(`Amazon ECS rejected the task definition (${errorName(err) ?? "Error"})`);
  }
  const arn = res.taskDefinition?.taskDefinitionArn as string | undefined;
  if (!arn) throw new Error("Amazon ECS returned no task definition ARN");
  return { taskDefinitionArn: arn };
}

// ---------------------------------------------------------------------------------------------------------------
// The ECS service: created once, at desired 0; every later change is an UpdateService decided by the control plane.

export interface EnsureEcsServiceInput {
  readonly appId: string;
  readonly cluster: string;
  readonly serviceName: string;
  readonly taskDefinitionArn: string;
  readonly subnets: readonly string[];
  readonly securityGroups: readonly string[];
  readonly discoveryServiceArn: string;
  /** Cost allocation tags for a new service (propagated to its tasks); an existing one: tagAppResourcesWith. */
  readonly costTags?: CostTags;
  readonly beforeMutation?: Fence;
}

export interface ServiceObservation {
  readonly serviceArn: string;
  readonly status: string;
  readonly desiredCount: number;
  readonly runningCount: number;
  readonly pendingCount: number;
  readonly taskDefinition: string;
  readonly deployments: readonly {
    readonly id: string;
    readonly status: string;
    readonly taskDefinition: string;
    readonly rolloutState: string;
    readonly rolloutStateReason: string;
    /** Epoch ms (ECS's clock). */
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly desiredCount: number;
    readonly runningCount: number;
    readonly pendingCount: number;
  }[];
  /** The newest service events first (at most 5). */
  readonly events: readonly { readonly at: number; readonly message: string }[];
}

export async function describeEcsServiceWith(
  ecs: AwsApi,
  input: { readonly cluster: string; readonly serviceName: string },
): Promise<ServiceObservation | null> {
  const res = await ecs.send(new DescribeServicesCommand({ cluster: input.cluster, services: [input.serviceName] }));
  const svc = (res.services ?? []).find((s: any) => s.serviceName === input.serviceName);
  if (!svc || svc.status === "INACTIVE") return null;
  return {
    serviceArn: svc.serviceArn ?? "",
    status: svc.status ?? "",
    desiredCount: svc.desiredCount ?? 0,
    runningCount: svc.runningCount ?? 0,
    pendingCount: svc.pendingCount ?? 0,
    taskDefinition: svc.taskDefinition ?? "",
    deployments: (svc.deployments ?? []).map((d: any) => ({
      id: d.id ?? "",
      status: d.status ?? "",
      taskDefinition: d.taskDefinition ?? "",
      rolloutState: d.rolloutState ?? "",
      rolloutStateReason: d.rolloutStateReason ?? "",
      createdAt: d.createdAt ? new Date(d.createdAt).getTime() : 0,
      updatedAt: d.updatedAt ? new Date(d.updatedAt).getTime() : 0,
      desiredCount: d.desiredCount ?? 0,
      runningCount: d.runningCount ?? 0,
      pendingCount: d.pendingCount ?? 0,
    })),
    events: (svc.events ?? []).slice(0, 5).map((e: any) => ({
      at: e.createdAt ? new Date(e.createdAt).getTime() : 0,
      message: String(e.message ?? ""),
    })),
  };
}

export async function ensureEcsServiceWith(
  ecs: AwsApi,
  input: EnsureEcsServiceInput,
): Promise<{ readonly serviceArn: string }> {
  const existing = await describeEcsServiceWith(ecs, input);
  if (existing?.status === "ACTIVE") return { serviceArn: existing.serviceArn };
  if (existing) throw new Error(`ECS service ${input.serviceName} is ${existing.status}`);
  await (input.beforeMutation ?? noFence)();
  try {
    const res = await ecs.send(
      new CreateEcsServiceCommand({
        cluster: input.cluster,
        serviceName: input.serviceName,
        taskDefinition: input.taskDefinitionArn,
        desiredCount: 0,
        launchType: "FARGATE",
        platformVersion: "LATEST",
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: [...input.subnets],
            securityGroups: [...input.securityGroups],
            assignPublicIp: "ENABLED",
          },
        },
        serviceRegistries: [{ registryArn: input.discoveryServiceArn }],
        // The control plane sequences stop → confirmed STOPPED → start itself; ECS never runs two tasks on purpose.
        deploymentConfiguration: {
          minimumHealthyPercent: 0,
          maximumPercent: 100,
          deploymentCircuitBreaker: { enable: true, rollback: false },
        },
        enableExecuteCommand: false,
        enableECSManagedTags: true,
        propagateTags: "SERVICE",
        tags: appTags(input.appId, {}, input.costTags).map(([key, value]) => ({ key, value })),
      }),
    );
    return { serviceArn: res.service?.serviceArn ?? "" };
  } catch (err) {
    // Created by an earlier attempt whose response was lost.
    if (errorName(err) !== "InvalidParameterException") throw err;
    const again = await describeEcsServiceWith(ecs, input);
    if (again?.status !== "ACTIVE") throw err;
    return { serviceArn: again.serviceArn };
  }
}

export interface UpdateEcsServiceInput {
  readonly cluster: string;
  readonly serviceName: string;
  readonly taskDefinitionArn?: string;
  readonly desiredCount?: number;
  readonly forceNewDeployment?: boolean;
  readonly beforeMutation?: Fence;
}

/** Returns the service's PRIMARY deployment after the update ('' when ECS didn't report one). */
export async function updateEcsServiceWith(
  ecs: AwsApi,
  input: UpdateEcsServiceInput,
): Promise<{ readonly deploymentId: string }> {
  await (input.beforeMutation ?? noFence)();
  const res = await ecs.send(
    new UpdateServiceCommand({
      cluster: input.cluster,
      service: input.serviceName,
      ...(input.taskDefinitionArn ? { taskDefinition: input.taskDefinitionArn } : {}),
      ...(input.desiredCount !== undefined ? { desiredCount: input.desiredCount } : {}),
      ...(input.forceNewDeployment ? { forceNewDeployment: true } : {}),
    }),
  );
  const primary = (res?.service?.deployments ?? []).find((d: { status?: string }) => d.status === "PRIMARY");
  return { deploymentId: primary?.id ?? "" };
}

export interface TaskObservation {
  readonly taskArn: string;
  readonly taskDefinitionArn: string;
  readonly lastStatus: string;
  readonly desiredStatus: string;
  readonly healthStatus: string;
  readonly stopCode: string;
  readonly stoppedReason: string;
  /** The service deployment that started the task (`ecs-svc/...`). */
  readonly startedBy: string;
  /** `service:<name>` for a service's task. */
  readonly group: string;
  readonly createdAt: number;
  readonly stoppedAt: number;
  readonly containers: readonly {
    readonly name: string;
    readonly lastStatus: string;
    readonly exitCode: number | null;
    readonly reason: string;
    readonly healthStatus: string;
  }[];
}

function mapTask(t: any): TaskObservation {
  return {
    taskArn: t.taskArn ?? "",
    taskDefinitionArn: t.taskDefinitionArn ?? "",
    lastStatus: t.lastStatus ?? "",
    desiredStatus: t.desiredStatus ?? "",
    healthStatus: t.healthStatus ?? "UNKNOWN",
    stopCode: t.stopCode ?? "",
    stoppedReason: t.stoppedReason ?? "",
    startedBy: t.startedBy ?? "",
    group: t.group ?? "",
    createdAt: t.createdAt ? new Date(t.createdAt).getTime() : 0,
    stoppedAt: t.stoppedAt ? new Date(t.stoppedAt).getTime() : 0,
    containers: (t.containers ?? []).map((c: any) => ({
      name: c.name ?? "",
      lastStatus: c.lastStatus ?? "",
      exitCode: typeof c.exitCode === "number" ? c.exitCode : null,
      reason: c.reason ?? "",
      healthStatus: c.healthStatus ?? "UNKNOWN",
    })),
  };
}

/**
 * Every task of the service ECS still knows about: those it wants running AND those it wants stopped (a task stopping
 * is listed under STOPPED while its lastStatus is not STOPPED yet), both lists paginated.
 */
export async function listServiceTasksWith(
  ecs: AwsApi,
  input: { readonly cluster: string; readonly serviceName: string },
): Promise<TaskObservation[]> {
  const arns = new Set<string>();
  for (const desiredStatus of ["RUNNING", "STOPPED"] as const) {
    let nextToken: string | undefined;
    do {
      const res = await ecs.send(
        new ListTasksCommand({ cluster: input.cluster, serviceName: input.serviceName, desiredStatus, nextToken }),
      );
      for (const arn of res.taskArns ?? []) arns.add(arn);
      nextToken = res.nextToken;
    } while (nextToken);
  }
  const all = [...arns];
  const tasks: TaskObservation[] = [];
  for (let i = 0; i < all.length; i += 100) {
    const res = await ecs.send(new DescribeTasksCommand({ cluster: input.cluster, tasks: all.slice(i, i + 100) }));
    for (const t of res.tasks ?? []) tasks.push(mapTask(t));
  }
  return tasks;
}

/**
 * Looks tasks up by ARN: those ECS describes, and those it reports `MISSING` (stopped long enough ago that it forgot
 * them, or never existed). Any other failure throws: the answer is inconclusive.
 */
export async function describeTasksWith(
  ecs: AwsApi,
  input: { readonly cluster: string; readonly taskArns: readonly string[] },
): Promise<{ readonly tasks: readonly TaskObservation[]; readonly missing: readonly string[] }> {
  const tasks: TaskObservation[] = [];
  const missing: string[] = [];
  for (let i = 0; i < input.taskArns.length; i += 100) {
    const res = await ecs.send(
      new DescribeTasksCommand({ cluster: input.cluster, tasks: input.taskArns.slice(i, i + 100) }),
    );
    for (const t of res.tasks ?? []) tasks.push(mapTask(t));
    for (const f of res.failures ?? []) {
      if (f.reason !== "MISSING") throw new Error(`DescribeTasks failed for ${f.arn}: ${f.reason} ${f.detail ?? ""}`);
      missing.push(String(f.arn ?? ""));
    }
  }
  return { tasks, missing };
}

export async function stopTaskWith(
  ecs: AwsApi,
  input: {
    readonly cluster: string;
    readonly taskArn: string;
    readonly reason: string;
    readonly beforeMutation?: Fence;
  },
): Promise<void> {
  await (input.beforeMutation ?? noFence)();
  try {
    await ecs.send(new StopTaskCommand({ cluster: input.cluster, task: input.taskArn, reason: input.reason }));
  } catch (err) {
    // Already gone.
    if (errorName(err) === "InvalidParameterException" && /not found|STOPPED/i.test(String((err as Error).message)))
      return;
    throw err;
  }
}
