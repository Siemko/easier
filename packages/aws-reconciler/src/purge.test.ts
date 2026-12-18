import { describe, expect, test } from "bun:test";
import { purgeStepWith, type PurgeClients, type PurgeStep } from "./purge.ts";

type Handler = (command: any) => unknown;

/** A client that records commands (by name and input) and answers with `handler`; a thrown value is a failed call. */
function fakeClient(log: { name: string; input: any }[], handler: Handler = () => ({})) {
  return {
    async send(command: any) {
      const name = command.constructor.name as string;
      log.push({ name, input: command.input });
      return handler(command);
    },
  };
}

const awsError = (name: string, message = name) => Object.assign(new Error(message), { name });

function clients(handlers: Partial<Record<keyof PurgeClients, Handler>> = {}) {
  const log: { name: string; input: any }[] = [];
  const make = (key: keyof PurgeClients) => fakeClient(log, handlers[key]);
  const all: PurgeClients = {
    lambda: make("lambda"),
    iam: make("iam"),
    logs: make("logs"),
    ecs: make("ecs"),
    efs: make("efs"),
    sd: make("sd"),
    ecr: make("ecr"),
    s3: make("s3"),
  };
  return { all, log, names: () => log.map((l) => l.name) };
}

describe("purging an app's AWS resources", () => {
  test("a function, role, log group, discovery service and access point that are already gone are done", async () => {
    const gone = () => {
      throw awsError("ResourceNotFoundException");
    };
    const noEntity = () => {
      throw awsError("NoSuchEntity");
    };
    const c = clients({
      lambda: gone,
      logs: gone,
      iam: noEntity,
      sd: () => {
        throw awsError("ServiceNotFound");
      },
      efs: () => {
        throw awsError("AccessPointNotFound");
      },
    });
    const steps: PurgeStep[] = [
      { kind: "lambda-function", functionName: "easier-e-app-abc" },
      { kind: "role", roleName: "easier-e-app-abc", policyNames: ["easier-app-logs"] },
      { kind: "log-group", logGroupName: "/easier/e/apps/app_1" },
      { kind: "discovery-service", serviceArn: "arn:aws:servicediscovery:eu-west-1:1:service/srv-1" },
      { kind: "access-point", accessPointId: "fsap-1" },
    ];
    for (const step of steps) await purgeStepWith(c.all, step);
    expect(c.names()).toEqual([
      "DeleteFunctionCommand",
      "DeleteRolePolicyCommand",
      "DeleteRoleCommand",
      "DeleteLogGroupCommand",
      "DeleteServiceCommand",
      "DeleteAccessPointCommand",
    ]);
    expect(c.log[0]!.input).toEqual({ FunctionName: "easier-e-app-abc" });
    // Cloud Map takes the service's id, the last part of its ARN.
    expect(c.log[4]!.input).toEqual({ Id: "srv-1" });
  });

  test("AccessDenied is raised, never taken for 'gone', and a role keeps its policies' deletion first", async () => {
    const denied = clients({
      iam: () => {
        throw awsError("AccessDenied", "not authorized to perform: iam:DeleteRole");
      },
    });
    await expect(
      purgeStepWith(denied.all, { kind: "role", roleName: "easier-e-app-abc", policyNames: ["easier-app-efs"] }),
    ).rejects.toThrow("iam:DeleteRole");
    // The first call (the inline policy) was refused already: the role's own delete isn't attempted.
    expect(denied.names()).toEqual(["DeleteRolePolicyCommand"]);
    const lambdaDenied = clients({
      lambda: () => {
        throw awsError("AccessDeniedException");
      },
    });
    await expect(
      purgeStepWith(lambdaDenied.all, { kind: "lambda-function", functionName: "f" }),
    ).rejects.toMatchObject({ name: "AccessDeniedException" });
  });

  test("an ECS service is deleted by force and the step fails while any of its tasks is not STOPPED", async () => {
    let status = "DEPROVISIONING";
    const c = clients({
      ecs: (command) => {
        const name = command.constructor.name;
        if (name === "ListTasksCommand") return { taskArns: ["arn:task/1"] };
        if (name === "DescribeTasksCommand") return { tasks: [{ taskArn: "arn:task/1", lastStatus: status }] };
        return {};
      },
    });
    const step: PurgeStep = { kind: "ecs-service", cluster: "easier-e", serviceName: "easier-e-app-abc" };
    await expect(purgeStepWith(c.all, step)).rejects.toThrow("1 task(s) of easier-e-app-abc are still stopping");
    expect(c.log[0]).toEqual({
      name: "DeleteServiceCommand",
      input: { cluster: "easier-e", service: "easier-e-app-abc", force: true },
    });
    status = "STOPPED";
    await purgeStepWith(c.all, step);
  });

  test("task definition revisions are deregistered, then deleted; a failure other than 'not found' is raised", async () => {
    const arns = ["arn:aws:ecs:eu-west-1:1:task-definition/easier-e-app-abc:1", "arn:aws:ecs:eu-west-1:1:task-definition/easier-e-app-abc:2"];
    const ok = clients();
    await purgeStepWith(ok.all, { kind: "task-definitions", taskDefinitionArns: arns });
    expect(ok.names()).toEqual(["DeregisterTaskDefinitionCommand", "DeregisterTaskDefinitionCommand", "DeleteTaskDefinitionsCommand"]);
    expect(ok.log[2]!.input).toEqual({ taskDefinitions: arns });

    const missing = clients({ ecs: (c) => (c.constructor.name === "DeleteTaskDefinitionsCommand" ? { failures: [{ arn: arns[0], reason: "MISSING" }] } : {}) });
    await purgeStepWith(missing.all, { kind: "task-definitions", taskDefinitionArns: arns });

    const refused = clients({ ecs: (c) => (c.constructor.name === "DeleteTaskDefinitionsCommand" ? { failures: [{ arn: arns[0], reason: "ACTIVE" }] } : {}) });
    await expect(purgeStepWith(refused.all, { kind: "task-definitions", taskDefinitionArns: arns })).rejects.toThrow("ACTIVE");
  });

  test("images are deleted by tag; ones already gone are fine, other failures are not", async () => {
    const ok = clients({ ecr: () => ({ failures: [{ failureCode: "ImageNotFound" }] }) });
    await purgeStepWith(ok.all, { kind: "images", repositoryName: "easier-e/apps", tags: ["app_1-rel_1", "app_1-rel_2"] });
    expect(ok.log[0]!.input).toEqual({
      repositoryName: "easier-e/apps",
      imageIds: [{ imageTag: "app_1-rel_1" }, { imageTag: "app_1-rel_2" }],
    });
    const bad = clients({ ecr: () => ({ failures: [{ failureCode: "KmsError", failureReason: "denied" }] }) });
    await expect(purgeStepWith(bad.all, { kind: "images", repositoryName: "r", tags: ["t"] })).rejects.toThrow("KmsError");
  });

  test("objects: every page of the prefix is deleted; a prefix that could be the whole bucket is refused", async () => {
    const pages = [
      { Contents: [{ Key: "apps/app_1/files/a" }, { Key: "apps/app_1/db-backups/b" }], IsTruncated: true, NextContinuationToken: "t" },
      { Contents: [{ Key: "apps/app_1/files/c" }] },
    ];
    let page = 0;
    const c = clients({ s3: (cmd) => (cmd.constructor.name === "ListObjectsV2Command" ? pages[page++] : {}) });
    await purgeStepWith(c.all, { kind: "objects", bucketName: "b", prefix: "apps/app_1/" });
    const deletes = c.log.filter((l) => l.name === "DeleteObjectsCommand");
    expect(deletes.map((d) => d.input.Delete.Objects.map((o: { Key: string }) => o.Key))).toEqual([
      ["apps/app_1/files/a", "apps/app_1/db-backups/b"],
      ["apps/app_1/files/c"],
    ]);
    for (const prefix of ["", "/", "apps/", "apps//", "apps/../", "apps/./", "apps/app_1"]) {
      const refused = clients();
      await expect(purgeStepWith(refused.all, { kind: "objects", bucketName: "b", prefix })).rejects.toThrow("refusing");
      expect(refused.log).toEqual([]);
    }
    const partial = clients({ s3: (cmd) => (cmd.constructor.name === "ListObjectsV2Command" ? { Contents: [{ Key: "apps/a/x" }] } : { Errors: [{ Key: "apps/a/x" }] }) });
    await expect(purgeStepWith(partial.all, { kind: "objects", bucketName: "b", prefix: "apps/a/" })).rejects.toThrow("refused to delete 1");
  });
});

describe("wiping an app's EFS access point", () => {
  const step = (over: Record<string, unknown> = {}): PurgeStep => ({
    kind: "wipe-access-point",
    appId: "app_1",
    cluster: "easier-e",
    family: "easier-e-app-abc-wipe",
    image: "public.ecr.aws/docker/library/busybox:1.37.0",
    taskRoleArn: "arn:aws:iam::1:role/easier-e-app-abc-ecs",
    executionRoleArn: "arn:aws:iam::1:role/exec",
    fileSystemId: "fs-1",
    accessPointId: "fsap-1",
    subnets: ["subnet-1"],
    securityGroups: ["sg-1"],
    pollMs: 1,
    timeoutMs: 50,
    ...over,
  }) as PurgeStep;

  const ecsHandler = (describe: () => unknown) => (cmd: any) => {
    switch (cmd.constructor.name) {
      case "RegisterTaskDefinitionCommand":
        return { taskDefinition: { taskDefinitionArn: "arn:aws:ecs:eu-west-1:1:task-definition/easier-e-app-abc-wipe:1" } };
      case "RunTaskCommand":
        return { tasks: [{ taskArn: "arn:task/wipe" }] };
      case "DescribeTasksCommand":
        return describe();
      default:
        return {};
    }
  };

  test("registers a task on the app's own access point and role, runs it, waits for exit 0 and removes the revision", async () => {
    let polls = 0;
    const c = clients({
      ecs: ecsHandler(() => ({
        tasks: [{ lastStatus: ++polls < 3 ? "RUNNING" : "STOPPED", containers: [{ name: "wipe", exitCode: 0 }] }],
      })),
    });
    await purgeStepWith(c.all, step());
    expect(c.names()).toEqual([
      "RegisterTaskDefinitionCommand",
      "RunTaskCommand",
      "DescribeTasksCommand",
      "DescribeTasksCommand",
      "DescribeTasksCommand",
      "DeregisterTaskDefinitionCommand",
      "DeleteTaskDefinitionsCommand",
    ]);
    const register = c.log[0]!.input;
    expect(register.family).toBe("easier-e-app-abc-wipe");
    expect(register.taskRoleArn).toBe("arn:aws:iam::1:role/easier-e-app-abc-ecs");
    expect(register.volumes[0].efsVolumeConfiguration).toEqual({
      fileSystemId: "fs-1",
      transitEncryption: "ENABLED",
      authorizationConfig: { accessPointId: "fsap-1", iam: "ENABLED" },
    });
    expect(register.containerDefinitions[0].command).toEqual(["sh", "-c", "find /data -mindepth 1 -delete"]);
    expect(register.tags).toContainEqual({ key: "easier-app-id", value: "app_1" });
    expect(c.log[1]!.input).toMatchObject({ cluster: "easier-e", launchType: "FARGATE", propagateTags: "TASK_DEFINITION" });
  });

  test("a task that exits non-zero, can't start, or doesn't finish in time fails the step (and a slow one is stopped)", async () => {
    const failed = clients({
      ecs: ecsHandler(() => ({ tasks: [{ lastStatus: "STOPPED", containers: [{ name: "wipe", exitCode: 1, reason: "boom" }] }] })),
    });
    await expect(purgeStepWith(failed.all, step())).rejects.toThrow("the wipe task failed (exit 1): boom");
    expect(failed.names().slice(-3)).toEqual(["StopTaskCommand", "DeregisterTaskDefinitionCommand", "DeleteTaskDefinitionsCommand"]);

    const noStart = clients({
      ecs: (cmd) => (cmd.constructor.name === "RunTaskCommand" ? { tasks: [], failures: [{ reason: "RESOURCE:ENI" }] } : ecsHandler(() => ({}))(cmd)),
    });
    await expect(purgeStepWith(noStart.all, step())).rejects.toThrow("did not start the wipe task: RESOURCE:ENI");

    const slow = clients({ ecs: ecsHandler(() => ({ tasks: [{ lastStatus: "RUNNING", containers: [] }] })) });
    await expect(purgeStepWith(slow.all, step())).rejects.toThrow("did not finish in time");
    expect(slow.names()).toContain("StopTaskCommand");
  });

  test("a wipe the role isn't allowed to start raises the AWS error and leaves nothing running", async () => {
    const c = clients({
      ecs: (cmd) => {
        if (cmd.constructor.name === "RunTaskCommand") throw awsError("AccessDeniedException", "not authorized to perform: ecs:RunTask");
        return ecsHandler(() => ({}))(cmd);
      },
    });
    await expect(purgeStepWith(c.all, step())).rejects.toThrow("ecs:RunTask");
    expect(c.names()).not.toContain("StopTaskCommand");
    expect(c.names().slice(-2)).toEqual(["DeregisterTaskDefinitionCommand", "DeleteTaskDefinitionsCommand"]);
  });
});
