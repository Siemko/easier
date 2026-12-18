import { describe, expect, test } from "bun:test";
import { purgeStepWith, WIPE_COMMAND, type PurgeClients, type PurgeStep } from "./purge.ts";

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
      { kind: "discovery-service", serviceArn: "arn:aws:servicediscovery:eu-west-1:1:service/srv-1", namespaceId: "ns-1" },
      { kind: "access-point", accessPointId: "fsap-1" },
    ];
    for (const step of steps) await purgeStepWith(c.all, step);
    expect(c.names()).toEqual([
      "DeleteFunctionCommand",
      "DeleteRolePolicyCommand",
      "DeleteRoleCommand",
      "DeleteLogGroupCommand",
      "GetServiceCommand",
      "DeleteAccessPointCommand",
    ]);
    expect(c.log[0]!.input).toEqual({ FunctionName: "easier-e-app-abc" });
    // Cloud Map takes the service's id, the last part of its ARN.
    expect(c.log[4]!.input).toEqual({ Id: "srv-1" });
  });

  test("a Cloud Map service is deleted only when it is in this environment's namespace; another's, or one of unknown namespace, is refused", async () => {
    const arn = "arn:aws:servicediscovery:eu-west-1:1:service/srv-1";
    const step = (namespaceId = "ns-1"): PurgeStep => ({ kind: "discovery-service", serviceArn: arn, namespaceId });
    const inNamespace = (ns: string | undefined) => (cmd: any) => (cmd.constructor.name === "GetServiceCommand" ? { Service: { Id: "srv-1", NamespaceId: ns } } : {});

    const own = clients({ sd: inNamespace("ns-1") });
    await purgeStepWith(own.all, step());
    expect(own.log).toEqual([
      { name: "GetServiceCommand", input: { Id: "srv-1" } },
      { name: "DeleteServiceCommand", input: { Id: "srv-1" } },
    ]);

    for (const ns of ["ns-other", undefined]) {
      const other = clients({ sd: inNamespace(ns) });
      await expect(purgeStepWith(other.all, step())).rejects.toThrow("refusing to delete the Cloud Map service srv-1");
      expect(other.names()).toEqual(["GetServiceCommand"]);
    }
    // No namespace configured: nothing is deleted either.
    const unconfigured = clients({ sd: inNamespace("ns-1") });
    await expect(purgeStepWith(unconfigured.all, step(""))).rejects.toThrow("none configured");
    expect(unconfigured.names()).toEqual(["GetServiceCommand"]);

    // Gone between the lookup and the delete: done. A refusal at the lookup is raised.
    const vanished = clients({
      sd: (cmd) => {
        if (cmd.constructor.name === "DeleteServiceCommand") throw awsError("ServiceNotFound");
        return { Service: { NamespaceId: "ns-1" } };
      },
    });
    await purgeStepWith(vanished.all, step());
    const denied = clients({
      sd: () => {
        throw awsError("AccessDeniedException", "not authorized to perform: servicediscovery:GetService");
      },
    });
    await expect(purgeStepWith(denied.all, step())).rejects.toThrow("servicediscovery:GetService");
    expect(denied.names()).toEqual(["GetServiceCommand"]);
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

  test("an ECS service that an earlier attempt already deleted (ServiceNotActiveException) is done once its tasks are STOPPED", async () => {
    let status = "RUNNING";
    const c = clients({
      ecs: (command) => {
        const name = command.constructor.name;
        if (name === "DeleteServiceCommand") throw awsError("ServiceNotActiveException");
        if (name === "ListTasksCommand") return { taskArns: ["arn:task/1"] };
        if (name === "DescribeTasksCommand") return { tasks: [{ taskArn: "arn:task/1", lastStatus: status }] };
        return {};
      },
    });
    const step: PurgeStep = { kind: "ecs-service", cluster: "easier-e", serviceName: "easier-e-app-abc" };
    // Not a failure of its own, but the tasks are still checked.
    await expect(purgeStepWith(c.all, step)).rejects.toThrow("1 task(s) of easier-e-app-abc are still stopping");
    status = "STOPPED";
    await purgeStepWith(c.all, step);
    // A service that is gone altogether is done as well; a refusal is raised.
    const other = clients({
      ecs: () => {
        throw awsError("ClusterNotFoundException");
      },
    });
    await purgeStepWith(other.all, step);
    const denied = clients({
      ecs: () => {
        throw awsError("AccessDeniedException", "not authorized to perform: ecs:DeleteService");
      },
    });
    await expect(purgeStepWith(denied.all, step)).rejects.toThrow("ecs:DeleteService");
  });

  /** An ECS fake that lists revisions per family and status, and records what is deregistered and deleted. */
  function taskDefinitionEcs(revisions: Record<string, { family: string; status: string }>, over: Handler = () => undefined) {
    const arn = (family: string, rev: number) => `arn:aws:ecs:eu-west-1:1:task-definition/${family}:${rev}`;
    const state = new Map(Object.entries(revisions));
    const handler: Handler = (cmd) => {
      const custom = over(cmd);
      if (custom !== undefined) return custom;
      const input = cmd.input;
      switch (cmd.constructor.name) {
        case "ListTaskDefinitionsCommand":
          return {
            // A prefix match, as ECS does it: the caller must filter to the exact family.
            taskDefinitionArns: [...state.entries()]
              .filter(([, v]) => v.family.startsWith(input.familyPrefix) && v.status === input.status)
              .map(([k]) => k),
          };
        case "DeregisterTaskDefinitionCommand":
          if (state.get(input.taskDefinition)?.status === "ACTIVE") state.get(input.taskDefinition)!.status = "INACTIVE";
          return {};
        case "DeleteTaskDefinitionsCommand":
          for (const a of input.taskDefinitions) state.delete(a);
          return {};
        default:
          return {};
      }
    };
    return { handler, state, arn };
  }

  test("task definitions: every ACTIVE revision of the app's families is deregistered, then all INACTIVE ones deleted, in batches of 10", async () => {
    const fam = "easier-e-app-abc";
    const rev = (n: number, status: string, family = fam) => [`arn:aws:ecs:eu-west-1:1:task-definition/${family}:${n}`, { family, status }] as const;
    const ecs = taskDefinitionEcs(
      Object.fromEntries([
        ...Array.from({ length: 12 }, (_, i) => rev(i + 1, "INACTIVE")),
        rev(13, "ACTIVE"),
        // The wipe family, and an app whose id merely starts the same way: only the exact families are touched.
        rev(1, "ACTIVE", `${fam}-wipe`),
        rev(1, "ACTIVE", `${fam}4`),
        rev(2, "INACTIVE", `${fam}4`),
      ]),
    );
    const c = clients({ ecs: ecs.handler });
    await purgeStepWith(c.all, { kind: "task-definitions", families: [fam, `${fam}-wipe`] });
    const names = c.names();
    // The unrecorded revisions are found by listing: none was passed in.
    // Per family: ACTIVE and INACTIVE before, and again after the deletes (nothing may be left).
    expect(names.filter((n) => n === "ListTaskDefinitionsCommand")).toHaveLength(8);
    expect(c.log.filter((l) => l.name === "DeregisterTaskDefinitionCommand").map((l) => l.input.taskDefinition)).toEqual([
      `arn:aws:ecs:eu-west-1:1:task-definition/${fam}:13`,
      `arn:aws:ecs:eu-west-1:1:task-definition/${fam}-wipe:1`,
    ]);
    const deletes = c.log.filter((l) => l.name === "DeleteTaskDefinitionsCommand").map((l) => l.input.taskDefinitions.length);
    // 13 revisions of the app's family (12 inactive + 1 deregistered): 10 and 3; the wipe family's one.
    expect(deletes).toEqual([10, 3, 1]);
    // The lookalike family is untouched; nothing of the app's is left.
    expect([...ecs.state.keys()].sort()).toEqual([`arn:aws:ecs:eu-west-1:1:task-definition/${fam}4:1`, `arn:aws:ecs:eu-west-1:1:task-definition/${fam}4:2`].sort());
    // Listed for ACTIVE before INACTIVE, with the family as prefix.
    expect(c.log.find((l) => l.name === "ListTaskDefinitionsCommand")!.input).toMatchObject({ familyPrefix: fam, status: "ACTIVE" });
  });

  test("task definitions: revisions already deleted or being deleted, and an empty family, are done once nothing of the family is listed", async () => {
    const fam = "easier-e-app-abc";
    const a = `arn:aws:ecs:eu-west-1:1:task-definition/${fam}:1`;
    const b = `arn:aws:ecs:eu-west-1:1:task-definition/${fam}:2`;
    // A revision that vanished between listing and deregistering: ECS answers a ClientException, not a NotFound. Its
    // deletion reports `MISSING` (already gone) and `DELETE_IN_PROGRESS`; ECS then lists neither.
    const racing = taskDefinitionEcs({ [a]: { family: fam, status: "ACTIVE" }, [b]: { family: fam, status: "ACTIVE" } }, (cmd) => {
      if (cmd.constructor.name === "DeregisterTaskDefinitionCommand" && cmd.input.taskDefinition === a) {
        racing.state.delete(a);
        throw awsError("ClientException", "Unable to describe task definition.");
      }
      if (cmd.constructor.name === "DeleteTaskDefinitionsCommand") {
        for (const arn of cmd.input.taskDefinitions) racing.state.delete(arn);
        return { failures: [{ arn: a, reason: "MISSING" }, { arn: b, reason: "DELETE_IN_PROGRESS" }] };
      }
      return undefined;
    });
    await purgeStepWith(clients({ ecs: racing.handler }).all, { kind: "task-definitions", families: [fam] });

    const empty = clients({ ecs: taskDefinitionEcs({}).handler });
    await purgeStepWith(empty.all, { kind: "task-definitions", families: [fam, `${fam}-wipe`] });
    expect(empty.names().filter((n) => n.startsWith("Delete") || n.startsWith("Deregister"))).toEqual([]);
  });

  test("task definitions: a refusal is not 'gone': 'must be deregistered before it can be deleted', other reasons and ClientExceptions are raised", async () => {
    const fam = "easier-e-app-abc";
    const a = `arn:aws:ecs:eu-west-1:1:task-definition/${fam}:1`;
    for (const reason of ["ACTIVE", "The task definition must be deregistered before it can be deleted", "deleted", "missing permissions"]) {
      const refused = taskDefinitionEcs({ [a]: { family: fam, status: "INACTIVE" } }, (cmd) =>
        cmd.constructor.name === "DeleteTaskDefinitionsCommand" ? { failures: [{ arn: a, reason }] } : undefined,
      );
      await expect(purgeStepWith(clients({ ecs: refused.handler }).all, { kind: "task-definitions", families: [fam] })).rejects.toThrow(reason);
    }
    for (const message of ["Too many concurrent attempts", "The task definition must be deregistered before it can be deleted", "missing"]) {
      const bad = taskDefinitionEcs({ [a]: { family: fam, status: "ACTIVE" } }, (cmd) => {
        if (cmd.constructor.name === "DeregisterTaskDefinitionCommand") throw awsError("ClientException", message);
        return undefined;
      });
      await expect(purgeStepWith(clients({ ecs: bad.handler }).all, { kind: "task-definitions", families: [fam] })).rejects.toThrow(message);
    }
  });

  test("task definitions: a revision still listed after the deletes (a failure taken for 'gone' that wasn't) fails the step so it is retried", async () => {
    const fam = "easier-e-app-abc";
    const a = `arn:aws:ecs:eu-west-1:1:task-definition/${fam}:1`;
    const b = `arn:aws:ecs:eu-west-1:1:task-definition/${fam}:2`;
    // ECS says MISSING for `a` but it is still INACTIVE in the listing; `b` is deleted. Not done.
    const stuck = taskDefinitionEcs({ [a]: { family: fam, status: "INACTIVE" }, [b]: { family: fam, status: "INACTIVE" } }, (cmd) => {
      if (cmd.constructor.name === "DeleteTaskDefinitionsCommand") {
        stuck.state.delete(b);
        return { failures: [{ arn: a, reason: "MISSING" }] };
      }
      return undefined;
    });
    await expect(purgeStepWith(clients({ ecs: stuck.handler }).all, { kind: "task-definitions", families: [fam] })).rejects.toThrow(
      "1 revision(s) of the task definition family easier-e-app-abc are still there",
    );
    // A revision that is ACTIVE again (re-registered meanwhile) is not done either.
    const reregistered = taskDefinitionEcs({ [a]: { family: fam, status: "INACTIVE" } }, (cmd) => {
      if (cmd.constructor.name === "DeleteTaskDefinitionsCommand") {
        reregistered.state.set(b, { family: fam, status: "ACTIVE" });
        reregistered.state.delete(a);
        return {};
      }
      return undefined;
    });
    await expect(purgeStepWith(clients({ ecs: reregistered.handler }).all, { kind: "task-definitions", families: [fam] })).rejects.toThrow("still there");
  });

  test("images are deleted by tag; ones already gone are fine, other failures are not", async () => {
    const ok = clients({ ecr: (cmd) => (cmd.constructor.name === "ListImagesCommand" ? { imageIds: [] } : { failures: [{ failureCode: "ImageNotFound" }] }) });
    await purgeStepWith(ok.all, { kind: "images", repositoryName: "easier-e/apps", tags: ["app_1-rel_1", "app_1-rel_2"], tagPrefix: "app_1-" });
    expect(ok.log.find((l) => l.name === "BatchDeleteImageCommand")!.input).toEqual({
      repositoryName: "easier-e/apps",
      imageIds: [{ imageTag: "app_1-rel_1" }, { imageTag: "app_1-rel_2" }],
    });
    const bad = clients({ ecr: (cmd) => (cmd.constructor.name === "ListImagesCommand" ? { imageIds: [] } : { failures: [{ failureCode: "KmsError", failureReason: "denied" }] }) });
    await expect(purgeStepWith(bad.all, { kind: "images", repositoryName: "r", tags: ["t"], tagPrefix: "app_1-" })).rejects.toThrow("KmsError");
  });

  test("images: every tag of the app in the repository is found by listing (paginated), not only the recorded releases'; app_1- never matches app_12-", async () => {
    const pages = [
      {
        imageIds: [{ imageTag: "app_1-rel_1" }, { imageTag: "app_12-rel_9" }, { imageTag: "app_1-orphan" }, { imageDigest: "sha256:x" }],
        nextToken: "t1",
      },
      { imageIds: [{ imageTag: "app_123-rel_1" }, { imageTag: "app_1-rel_late" }, { imageTag: "other-app_1-rel" }, { imageTag: "app_1" }] },
    ];
    let page = 0;
    const c = clients({ ecr: (cmd) => (cmd.constructor.name === "ListImagesCommand" ? pages[page++] : { failures: [] }) });
    await purgeStepWith(c.all, { kind: "images", repositoryName: "easier-e/apps", tags: ["app_1-rel_1"], tagPrefix: "app_1-" });
    const lists = c.log.filter((l) => l.name === "ListImagesCommand");
    expect(lists).toHaveLength(2);
    expect(lists[0]!.input).toMatchObject({ repositoryName: "easier-e/apps", filter: { tagStatus: "TAGGED" } });
    expect(lists[1]!.input).toMatchObject({ nextToken: "t1" });
    // The recorded tag once (not twice), the orphans found by listing, and none of the lookalikes.
    expect(c.log.filter((l) => l.name === "BatchDeleteImageCommand").map((l) => l.input.imageIds)).toEqual([
      [{ imageTag: "app_1-rel_1" }, { imageTag: "app_1-orphan" }, { imageTag: "app_1-rel_late" }],
    ]);

    // Nothing to delete: no delete call. An unsafe prefix is refused before anything is asked.
    const none = clients({ ecr: () => ({ imageIds: [{ imageTag: "app_12-rel" }] }) });
    await purgeStepWith(none.all, { kind: "images", repositoryName: "r", tags: [], tagPrefix: "app_1-" });
    expect(none.names()).toEqual(["ListImagesCommand"]);
    for (const tagPrefix of ["", "app_1", "app_", "-", "app_1/", "app_1-*"]) {
      const refused = clients();
      await expect(purgeStepWith(refused.all, { kind: "images", repositoryName: "r", tags: [], tagPrefix })).rejects.toThrow("refusing");
      expect(refused.log).toEqual([]);
    }
    // ecr:ListImages denied: raised (the step isn't done).
    const denied = clients({
      ecr: () => {
        throw awsError("AccessDeniedException", "not authorized to perform: ecr:ListImages");
      },
    });
    await expect(purgeStepWith(denied.all, { kind: "images", repositoryName: "r", tags: [], tagPrefix: "app_1-" })).rejects.toThrow("ecr:ListImages");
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

  test("objects: DeleteObjects answers 200 with Errors[]: the first error's code is kept, and AccessDenied is recognisable as one", async () => {
    const denied = clients({
      s3: (cmd) =>
        cmd.constructor.name === "ListObjectsV2Command"
          ? { Contents: [{ Key: "apps/a/x" }, { Key: "apps/a/y" }] }
          : { Errors: [{ Key: "apps/a/x", Code: "AccessDenied", Message: "Access Denied" }, { Key: "apps/a/y", Code: "InternalError" }] },
    });
    const err = await purgeStepWith(denied.all, { kind: "objects", bucketName: "b", prefix: "apps/a/" }).catch((e) => e);
    expect(err.message).toBe("S3 refused to delete 2 object(s) under apps/a/: AccessDenied (Access Denied)");
    expect(err.code).toBe("AccessDenied");
    // What app-purge.ts's isAccessDenied reads.
    expect(/AccessDenied|Unauthorized|not authorized/i.test(`${err.code ?? err.name} ${err.message}`)).toBe(true);
    const other = clients({
      s3: (cmd) => (cmd.constructor.name === "ListObjectsV2Command" ? { Contents: [{ Key: "apps/a/x" }] } : { Errors: [{ Key: "apps/a/x", Code: "InternalError" }] }),
    });
    const internal = await purgeStepWith(other.all, { kind: "objects", bucketName: "b", prefix: "apps/a/" }).catch((e) => e);
    expect(internal.message).toContain("InternalError");
    expect(internal.code).toBe("InternalError");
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

  test("registers a task on the app's own access point and role, runs it and waits for exit 0", async () => {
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
    ]);
    const register = c.log[0]!.input;
    expect(register.family).toBe("easier-e-app-abc-wipe");
    expect(register.taskRoleArn).toBe("arn:aws:iam::1:role/easier-e-app-abc-ecs");
    expect(register.volumes[0].efsVolumeConfiguration).toEqual({
      fileSystemId: "fs-1",
      transitEncryption: "ENABLED",
      authorizationConfig: { accessPointId: "fsap-1", iam: "ENABLED" },
    });
    // Read-only directories are made writable first, and the task exits non-zero while anything is left (BusyBox
    // `find -delete` can exit 0 after unlink failures).
    expect(register.containerDefinitions[0].command).toEqual([...WIPE_COMMAND]);
    expect(WIPE_COMMAND[2]).toBe(
      'find /data -type d ! -perm -u+rwx -exec chmod u+rwx {} \\; ; find /data -mindepth 1 -delete; out=$(ls -A /data) || exit 1; [ -z "$out" ]',
    );
    // Not a recursive chmod (a SETATTR for every entry before anything is deleted), and an `ls` failure is not "empty".
    expect(WIPE_COMMAND[2]).not.toContain("chmod -R");
    expect(register.tags).toContainEqual({ key: "easier-app-id", value: "app_1" });
    // The image, the mount and the task's setup are what they were.
    expect(register.containerDefinitions[0]).toMatchObject({ image: "public.ecr.aws/docker/library/busybox:1.37.0", mountPoints: [{ containerPath: "/data", readOnly: false }], privileged: false });
    expect(c.log[1]!.input).toMatchObject({ cluster: "easier-e", launchType: "FARGATE", propagateTags: "TASK_DEFINITION" });
  });

  test("a task that exits non-zero, can't start, or doesn't finish in time fails the step (and a slow one is stopped)", async () => {
    const failed = clients({
      ecs: ecsHandler(() => ({ tasks: [{ lastStatus: "STOPPED", containers: [{ name: "wipe", exitCode: 1, reason: "boom" }] }] })),
    });
    await expect(purgeStepWith(failed.all, step())).rejects.toThrow("the wipe task failed (exit 1): boom");
    // Stopped, then the revision this attempt registered is deregistered (a retry registers another).
    expect(failed.names().slice(-2)).toEqual(["StopTaskCommand", "DeregisterTaskDefinitionCommand"]);
    expect(failed.log.at(-1)!.input).toEqual({ taskDefinition: "arn:aws:ecs:eu-west-1:1:task-definition/easier-e-app-abc-wipe:1" });

    const noStart = clients({
      ecs: (cmd) => (cmd.constructor.name === "RunTaskCommand" ? { tasks: [], failures: [{ reason: "RESOURCE:ENI" }] } : ecsHandler(() => ({}))(cmd)),
    });
    await expect(purgeStepWith(noStart.all, step())).rejects.toThrow("did not start the wipe task: RESOURCE:ENI");

    const slow = clients({ ecs: ecsHandler(() => ({ tasks: [{ lastStatus: "RUNNING", containers: [] }] })) });
    await expect(purgeStepWith(slow.all, step())).rejects.toThrow("did not finish in time");
    expect(slow.names()).toContain("StopTaskCommand");
    expect(slow.names().slice(-2)).toEqual(["StopTaskCommand", "DeregisterTaskDefinitionCommand"]);
    expect(noStart.names().slice(-1)).toEqual(["DeregisterTaskDefinitionCommand"]);
  });

  test("a failed wipe's deregistering is best effort: its failure is logged, and the wipe's own error is what is raised; a success deregisters nothing", async () => {
    const logged: string[] = [];
    const c = clients({
      ecs: (cmd) => {
        if (cmd.constructor.name === "DeregisterTaskDefinitionCommand") throw awsError("AccessDeniedException", "not authorized to perform: ecs:DeregisterTaskDefinition");
        return ecsHandler(() => ({ tasks: [{ lastStatus: "STOPPED", containers: [{ name: "wipe", exitCode: 1, reason: "boom" }] }] }))(cmd);
      },
    });
    await expect(purgeStepWith(c.all, step(), (line) => logged.push(line))).rejects.toThrow("the wipe task failed (exit 1): boom");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("could not deregister the wipe task definition");
    expect(logged[0]).toContain("ecs:DeregisterTaskDefinition");

    const ok = clients({ ecs: ecsHandler(() => ({ tasks: [{ lastStatus: "STOPPED", containers: [{ name: "wipe", exitCode: 0 }] }] })) });
    await purgeStepWith(ok.all, step());
    expect(ok.names()).not.toContain("DeregisterTaskDefinitionCommand");
  });

  test("the wipe's time limit defaults to 30 minutes, measured from RunTask, and the step can set it", async () => {
    const realNow = Date.now;
    let t = 1_000_000;
    Date.now = () => t;
    try {
      let runAt = 0;
      const c = clients({
        ecs: (cmd) => {
          if (cmd.constructor.name === "RunTaskCommand") {
            // Registering is quick; the clock the limit runs from starts after RunTask returned.
            t += 60_000;
            runAt = t;
          }
          if (cmd.constructor.name === "DescribeTasksCommand") t += 10 * 60_000;
          return ecsHandler(() => ({ tasks: [{ lastStatus: "RUNNING", containers: [] }] }))(cmd);
        },
      });
      await expect(purgeStepWith(c.all, step({ timeoutMs: undefined, pollMs: 0 }))).rejects.toThrow("did not finish in time");
      // 10 minutes per poll: the fourth poll (40 min after RunTask) is the first past 30 minutes.
      expect(c.names().filter((n) => n === "DescribeTasksCommand")).toHaveLength(4);
      expect(t - runAt).toBe(40 * 60_000);
    } finally {
      Date.now = realNow;
    }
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
    // The revision it registered is deregistered at once; deleting it is the task-definitions step's (it lists the wipe family too).
    expect(c.names().slice(-1)).toEqual(["DeregisterTaskDefinitionCommand"]);
    expect(c.names()).not.toContain("DeleteTaskDefinitionsCommand");
  });
});
