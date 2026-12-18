import { DeleteLogGroupCommand } from "@aws-sdk/client-cloudwatch-logs";
import { BatchDeleteImageCommand } from "@aws-sdk/client-ecr";
import {
  DeleteServiceCommand as DeleteEcsServiceCommand,
  DeleteTaskDefinitionsCommand,
  DeregisterTaskDefinitionCommand,
  DescribeTasksCommand,
  ListTaskDefinitionsCommand,
  RegisterTaskDefinitionCommand,
  RunTaskCommand,
  StopTaskCommand,
} from "@aws-sdk/client-ecs";
import { DeleteAccessPointCommand } from "@aws-sdk/client-efs";
import { DeleteRoleCommand, DeleteRolePolicyCommand } from "@aws-sdk/client-iam";
import { DeleteFunctionCommand } from "@aws-sdk/client-lambda";
import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { DeleteServiceCommand as DeleteDiscoveryServiceCommand } from "@aws-sdk/client-servicediscovery";
import { listServiceTasksWith, type AwsApi } from "./containers.ts";
import { isNotFound } from "./tags.ts";

// ---------------------------------------------------------------------------------------------------------------
// Purging a deleted app's runtime data (docs/operations/data-retention.md). Every step is idempotent: a resource that
// is already gone is done (`isNotFound`), so a purge that stopped halfway is simply run again. AccessDenied and every
// other error is thrown: the caller leaves the app unpurged and retries.

/**
 * What the wipe task runs: empties the app's access point, never the directory itself. Read-only directories (0555, e.g.
 * a Go module cache) can't be emptied before they are made writable, and BusyBox `find -delete` can exit 0 after unlink
 * failures: the last test makes the task exit non-zero while anything is left, so the access point is never deleted
 * (and the step never done) over data that is still there.
 */
export const WIPE_COMMAND = [
  "sh",
  "-c",
  'chmod -R u+rwX /data 2>/dev/null; find /data -mindepth 1 -delete; [ -z "$(ls -A /data)" ]',
] as const;
export const DEFAULT_WIPE_IMAGE = "public.ecr.aws/docker/library/busybox:1.37.0";

export type PurgeStep =
  /** The function with all its versions and aliases (DeleteFunction without a qualifier). */
  | { readonly kind: "lambda-function"; readonly functionName: string }
  /** An app's role: its inline policies first (IAM refuses to delete a role that has any), then the role. */
  | { readonly kind: "role"; readonly roleName: string; readonly policyNames: readonly string[] }
  | { readonly kind: "log-group"; readonly logGroupName: string }
  /** Deletes the ECS service (forced: its tasks are stopped) and fails until none of its tasks is running. */
  | { readonly kind: "ecs-service"; readonly cluster: string; readonly serviceName: string }
  /**
   * Every revision of these task definition families, found with ListTaskDefinitions (so one the control plane never
   * recorded, and the wipe task's, are included): ACTIVE ones are deregistered, then everything INACTIVE is deleted (a
   * revision's environment holds the app's secrets). The names are matched exactly.
   */
  | { readonly kind: "task-definitions"; readonly families: readonly string[] }
  | { readonly kind: "discovery-service"; readonly serviceArn: string }
  /** Runs a one-off task that removes everything under the app's access point (`/data` for it). */
  | {
      readonly kind: "wipe-access-point";
      readonly appId: string;
      readonly cluster: string;
      /** The wipe task definition's family, `<service>-wipe`. */
      readonly family: string;
      readonly image: string;
      readonly taskRoleArn: string;
      readonly executionRoleArn: string;
      readonly fileSystemId: string;
      readonly accessPointId: string;
      readonly subnets: readonly string[];
      readonly securityGroups: readonly string[];
      /** How long to wait for the task (default 5 minutes); a task not done by then is stopped and the step fails. */
      readonly timeoutMs?: number;
      readonly pollMs?: number;
    }
  | { readonly kind: "access-point"; readonly accessPointId: string }
  /** Images of one repository by tag (`<app id>-<release id>`); a tag that no longer exists is done. */
  | { readonly kind: "images"; readonly repositoryName: string; readonly tags: readonly string[] }
  /** Every object under `prefix`. */
  | { readonly kind: "objects"; readonly bucketName: string; readonly prefix: string };

export interface PurgeClients {
  readonly lambda: AwsApi;
  readonly iam: AwsApi;
  readonly logs: AwsApi;
  readonly ecs: AwsApi;
  readonly efs: AwsApi;
  readonly sd: AwsApi;
  readonly ecr: AwsApi;
  readonly s3: AwsApi;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `send`, treating "it's already gone" as success. */
async function gone(send: () => Promise<unknown>): Promise<void> {
  try {
    await send();
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

export async function purgeStepWith(clients: PurgeClients, step: PurgeStep): Promise<void> {
  switch (step.kind) {
    case "lambda-function":
      return gone(() => clients.lambda.send(new DeleteFunctionCommand({ FunctionName: step.functionName })));
    case "role":
      for (const PolicyName of step.policyNames) {
        await gone(() => clients.iam.send(new DeleteRolePolicyCommand({ RoleName: step.roleName, PolicyName })));
      }
      return gone(() => clients.iam.send(new DeleteRoleCommand({ RoleName: step.roleName })));
    case "log-group":
      return gone(() => clients.logs.send(new DeleteLogGroupCommand({ logGroupName: step.logGroupName })));
    case "ecs-service":
      return deleteServiceWith(clients.ecs, step);
    case "task-definitions":
      return deleteTaskDefinitionsWith(clients.ecs, step.families);
    case "discovery-service":
      return gone(() =>
        clients.sd.send(new DeleteDiscoveryServiceCommand({ Id: step.serviceArn.slice(step.serviceArn.lastIndexOf("/") + 1) })),
      );
    case "wipe-access-point":
      return wipeAccessPointWith(clients.ecs, step);
    case "access-point":
      return gone(() => clients.efs.send(new DeleteAccessPointCommand({ AccessPointId: step.accessPointId })));
    case "images":
      return deleteImagesWith(clients.ecr, step);
    case "objects":
      return deleteObjectsWith(clients.s3, step);
  }
}

async function deleteServiceWith(
  ecs: AwsApi,
  step: { readonly cluster: string; readonly serviceName: string },
): Promise<void> {
  // ServiceNotActiveException: an earlier attempt already deleted it and it is draining (or inactive): done; the tasks
  // are checked below all the same. Only here: for any other call that name is a real refusal.
  try {
    await ecs.send(new DeleteEcsServiceCommand({ cluster: step.cluster, service: step.serviceName, force: true }));
  } catch (err) {
    if (!isNotFound(err) && (err as { name?: string } | null)?.name !== "ServiceNotActiveException") throw err;
  }
  // The service is draining: its tasks hold the access point open, and the wipe needs them gone (a task ECS wants
  // stopped is still there until its lastStatus is STOPPED).
  let tasks: readonly { readonly lastStatus: string }[] = [];
  try {
    tasks = await listServiceTasksWith(ecs, step);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  const alive = tasks.filter((t) => t.lastStatus !== "STOPPED").length;
  if (alive > 0) throw new Error(`${alive} task(s) of ${step.serviceName} are still stopping`);
}

/** `<family>` of `arn:aws:ecs:<region>:<account>:task-definition/<family>:<revision>`. */
function familyOf(arn: string): string {
  const name = arn.slice(arn.lastIndexOf("/") + 1);
  return name.slice(0, name.lastIndexOf(":") === -1 ? undefined : name.lastIndexOf(":"));
}

/**
 * ECS has no NotFound error for a revision that is deleted (or being deleted): it answers a `ClientException` that says
 * so. Taken as done, as is the failure reason DeleteTaskDefinitions gives for one.
 */
const REVISION_GONE = /unable to describe|not.?found|does not exist|missing|delete.?in.?progress|already.?deleted|deleted/i;

function revisionGone(err: unknown): boolean {
  if (isNotFound(err)) return true;
  const e = err as { name?: string; message?: string } | null;
  return e?.name === "ClientException" && REVISION_GONE.test(e.message ?? "");
}

async function listRevisions(ecs: AwsApi, family: string, status: "ACTIVE" | "INACTIVE"): Promise<string[]> {
  const arns: string[] = [];
  let nextToken: string | undefined;
  do {
    const res = await ecs.send(new ListTaskDefinitionsCommand({ familyPrefix: family, status, maxResults: 100, nextToken }));
    // `familyPrefix` is a prefix match (`easier-x-app-abc` also lists `easier-x-app-abc4`): only the exact family counts.
    for (const arn of (res.taskDefinitionArns ?? []) as string[]) if (familyOf(arn) === family) arns.push(arn);
    nextToken = res.nextToken;
  } while (nextToken);
  return arns;
}

async function deleteTaskDefinitionsWith(ecs: AwsApi, families: readonly string[]): Promise<void> {
  for (const family of families) {
    // Enumerated, not remembered: a revision registered before a crash that never recorded it still holds the secrets,
    // and one already deleted (an earlier attempt, a partial batch) is simply not listed any more.
    const active = await listRevisions(ecs, family, "ACTIVE");
    for (const arn of active) {
      try {
        await ecs.send(new DeregisterTaskDefinitionCommand({ taskDefinition: arn }));
      } catch (err) {
        if (!revisionGone(err)) throw err;
      }
    }
    const inactive = new Set([...active, ...(await listRevisions(ecs, family, "INACTIVE"))]);
    const arns = [...inactive];
    for (let i = 0; i < arns.length; i += 10) {
      const res = await ecs.send(new DeleteTaskDefinitionsCommand({ taskDefinitions: arns.slice(i, i + 10) }));
      // A revision that is gone or being deleted is reported as a failure with such a reason; anything else isn't done.
      const real = (res.failures ?? []).filter((f: { reason?: string }) => !REVISION_GONE.test(f.reason ?? ""));
      if (real.length > 0) throw new Error(`ECS could not delete ${real.length} task definition revision(s): ${real[0].reason}`);
    }
  }
}

async function deleteImagesWith(
  ecr: AwsApi,
  step: { readonly repositoryName: string; readonly tags: readonly string[] },
): Promise<void> {
  for (let i = 0; i < step.tags.length; i += 100) {
    const res = await ecr.send(
      new BatchDeleteImageCommand({
        repositoryName: step.repositoryName,
        imageIds: step.tags.slice(i, i + 100).map((imageTag) => ({ imageTag })),
      }),
    );
    const real = (res.failures ?? []).filter((f: { failureCode?: string }) => f.failureCode !== "ImageNotFound");
    if (real.length > 0) {
      throw new Error(`ECR could not delete ${real.length} image(s): ${real[0].failureCode} ${real[0].failureReason ?? ""}`);
    }
  }
}

async function deleteObjectsWith(s3: AwsApi, step: { readonly bucketName: string; readonly prefix: string }): Promise<void> {
  // At least two segments (`apps/<app id>/`): an empty, root or `apps/` prefix would delete other apps' objects.
  if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+)+\/$/.test(step.prefix) || step.prefix.split("/").some((s) => /^\.+$/.test(s) && s !== "")) {
    throw new Error(`refusing to delete objects under ${JSON.stringify(step.prefix)}`);
  }
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: step.bucketName, Prefix: step.prefix, ContinuationToken: token }),
    );
    const keys = ((page.Contents ?? []) as { Key?: string }[]).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
    if (keys.length > 0) {
      const res = await s3.send(
        new DeleteObjectsCommand({ Bucket: step.bucketName, Delete: { Objects: keys, Quiet: true } }),
      );
      if (res.Errors?.length) throw new Error(`S3 refused to delete ${res.Errors.length} object(s) under ${step.prefix}`);
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

/**
 * EFS can't be emptied through its API, only through a mount: a one-off Fargate task mounts the app's own access point
 * (as the app's task role, so it can reach nothing else) and deletes everything under it. The access point's directory
 * stays, empty. The task definition is registered for the run; the `task-definitions` step removes its revisions (with the
 * app's own), so a run that failed or crashed leaves nothing behind that step doesn't find.
 */
async function wipeAccessPointWith(ecs: AwsApi, step: Extract<PurgeStep, { kind: "wipe-access-point" }>): Promise<void> {
  const tags = [
    { key: "easier-app-id", value: step.appId },
    { key: "easier:managed", value: "true" },
  ];
  const registered = await ecs.send(
    new RegisterTaskDefinitionCommand({
      family: step.family,
      taskRoleArn: step.taskRoleArn,
      executionRoleArn: step.executionRoleArn,
      networkMode: "awsvpc",
      requiresCompatibilities: ["FARGATE"],
      cpu: "256",
      memory: "512",
      runtimePlatform: { cpuArchitecture: "ARM64", operatingSystemFamily: "LINUX" },
      volumes: [
        {
          name: "data",
          efsVolumeConfiguration: {
            fileSystemId: step.fileSystemId,
            transitEncryption: "ENABLED",
            authorizationConfig: { accessPointId: step.accessPointId, iam: "ENABLED" },
          },
        },
      ],
      containerDefinitions: [
        {
          name: "wipe",
          image: step.image,
          essential: true,
          command: [...WIPE_COMMAND],
          mountPoints: [{ sourceVolume: "data", containerPath: "/data", readOnly: false }],
          privileged: false,
        },
      ],
      tags,
    }),
  );
  const taskDefinitionArn = registered.taskDefinition?.taskDefinitionArn as string | undefined;
  if (!taskDefinitionArn) throw new Error("Amazon ECS returned no task definition ARN");
  let taskArn: string | undefined;
  try {
    const run = await ecs.send(
      new RunTaskCommand({
        cluster: step.cluster,
        taskDefinition: taskDefinitionArn,
        launchType: "FARGATE",
        count: 1,
        startedBy: "easier-purge",
        propagateTags: "TASK_DEFINITION",
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: [...step.subnets],
            securityGroups: [...step.securityGroups],
            assignPublicIp: "ENABLED",
          },
        },
      }),
    );
    taskArn = run.tasks?.[0]?.taskArn;
    if (!taskArn) {
      const failure = (run.failures ?? [])[0];
      throw new Error(`ECS did not start the wipe task: ${failure?.reason ?? "no task"}${failure?.detail ? ` (${failure.detail})` : ""}`);
    }
    const deadline = Date.now() + (step.timeoutMs ?? 5 * 60_000);
    for (;;) {
      const res = await ecs.send(new DescribeTasksCommand({ cluster: step.cluster, tasks: [taskArn] }));
      const failure = (res.failures ?? [])[0];
      if (failure) throw new Error(`DescribeTasks failed for the wipe task: ${failure.reason}`);
      const task = res.tasks?.[0];
      if (task?.lastStatus === "STOPPED") {
        const container = (task.containers ?? []).find((c: { name?: string }) => c.name === "wipe");
        if (container?.exitCode !== 0) {
          const why = container?.reason ?? task.stoppedReason ?? "no exit code";
          throw new Error(`the wipe task failed (exit ${container?.exitCode ?? "?"}): ${why}`);
        }
        return;
      }
      if (Date.now() > deadline) throw new Error("the wipe task did not finish in time");
      await sleep(step.pollMs ?? 5_000);
    }
  } catch (err) {
    if (taskArn) {
      // A task still running would keep deleting into a later attempt's run; best effort (it may be stopped already).
      await ecs
        .send(new StopTaskCommand({ cluster: step.cluster, task: taskArn, reason: "easier purge gave up on it" }))
        .catch(() => undefined);
    }
    throw err;
  }
}
