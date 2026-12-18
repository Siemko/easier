import { describe, expect, test } from "bun:test";
import {
  appTaskDefinitionInput,
  ensureAccessPointWith,
  ensureDiscoveryServiceWith,
  ensureEcsServiceWith,
  ensureTaskRoleWith,
  listServiceTasksWith,
  registerTaskDefinitionWith,
  updateEcsServiceWith,
  type AppTaskDefinitionSpec,
  type AwsApi,
} from "./containers.ts";

type Handler = (input: Record<string, any>) => any;

/** Answers commands by name; records every call. */
class FakeApi implements AwsApi {
  readonly calls: Array<{ readonly name: string; readonly input: Record<string, any> }> = [];
  constructor(private readonly handlers: Record<string, Handler>) {}

  async send(command: { constructor: { name: string }; input: Record<string, any> }): Promise<any> {
    const name = command.constructor.name.replace(/Command$/, "");
    this.calls.push({ name, input: command.input });
    const handler = this.handlers[name];
    if (!handler) throw new Error(`unexpected ${name}`);
    return handler(command.input);
  }

  named(name: string) {
    return this.calls.filter((c) => c.name === name).map((c) => c.input);
  }
}

function awsError(name: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`${name} (simulated)`), { name, ...extra });
}

const spec: AppTaskDefinitionSpec = {
  family: "easier-env-app-abc",
  appId: "app_1",
  releaseId: "rel_1",
  region: "eu-west-1",
  taskRoleArn: "arn:aws:iam::123456789012:role/easier-env-app-abc-ecs",
  executionRoleArn: "arn:aws:iam::123456789012:role/EasierAppTaskExecRole-env",
  appImage: "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-env/apps:app_1-rel_1",
  shimImage: "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-env/runtime-shim:runtime-shim-0.2.0",
  servingToken: "tok_1",
  environment: { ZED: "1", PORT: "8080", API_KEY: "hunter2-secret" },
  fileSystemId: "fs-1",
  accessPointId: "fsap-1",
  logGroupName: "/easier/env/apps/app_1",
  cpu: 256,
  memoryMiB: 512,
};

describe("container operations", () => {
  test("the task definition hardens the app container and puts the sidecar in front of it", () => {
    const input = appTaskDefinitionInput(spec);
    expect(input.cpu).toBe("256");
    expect(input.memory).toBe("512");
    expect(input.pidMode).toBeUndefined();
    expect(input.volumes).toEqual([
      {
        name: "data",
        efsVolumeConfiguration: {
          fileSystemId: "fs-1",
          transitEncryption: "ENABLED",
          authorizationConfig: { accessPointId: "fsap-1", iam: "ENABLED" },
        },
      },
    ]);
    const [proxy, app] = input.containerDefinitions!;
    expect(proxy!.name).toBe("proxy");
    expect(proxy!.image).toBe(spec.shimImage);
    expect(proxy!.command).toEqual(["proxy"]);
    expect(proxy!.portMappings).toEqual([{ containerPort: 8088, protocol: "tcp" }]);
    expect(proxy!.environment).toContainEqual({ name: "EASIER_SERVING_TOKEN", value: "tok_1" });
    expect(proxy!.environment).toContainEqual({ name: "EASIER_APP_ID", value: "app_1" });
    expect(app!.portMappings).toBeUndefined();
    expect(app!.dependsOn).toEqual([{ containerName: "proxy", condition: "HEALTHY" }]);
    expect(app!.healthCheck?.startPeriod).toBe(180);
    expect(app!.healthCheck?.command).toEqual(["CMD", "/opt/easier/runtime-shim", "healthcheck"]);
    expect(app!.stopTimeout).toBe(30);
    expect(app!.mountPoints).toEqual([{ sourceVolume: "data", containerPath: "/data", readOnly: false }]);
    expect(app!.environment!.map((e) => e.name)).toEqual(["API_KEY", "PORT", "ZED"]);
    for (const container of [proxy!, app!]) {
      expect(container.essential).toBe(true);
      expect(container.privileged).toBe(false);
      expect(container.linuxParameters?.capabilities?.drop).toEqual(["NET_RAW"]);
      expect(container.logConfiguration?.options?.["awslogs-group"]).toBe("/easier/env/apps/app_1");
    }
    expect(input.tags).toContainEqual({ key: "easier-app-id", value: "app_1" });
  });

  test("a refused registration never echoes the request (it holds secrets)", async () => {
    const ecs = new FakeApi({
      RegisterTaskDefinition: () => {
        throw awsError("ClientException", { message: "Invalid value hunter2-secret" });
      },
    });
    const call = registerTaskDefinitionWith(ecs, spec);
    await expect(call).rejects.toThrow("Amazon ECS rejected the task definition (ClientException)");
    await call.catch((err: Error) => expect(err.message).not.toContain("hunter2"));
  });

  test("the access point is created once (client token) and awaited until available", async () => {
    let describes = 0;
    const efs = new FakeApi({
      CreateAccessPoint: () => {
        throw awsError("AccessPointAlreadyExists", { AccessPointId: "fsap-9" });
      },
      DescribeAccessPoints: (input) => ({
        AccessPoints: [
          {
            AccessPointId: input["AccessPointId"],
            AccessPointArn: "arn:aws:elasticfilesystem:eu-west-1:123456789012:access-point/fsap-9",
            FileSystemId: "fs-1",
            LifeCycleState: ++describes < 3 ? "creating" : "available",
            Tags: [{ Key: "easier-app-id", Value: "app_1" }],
          },
        ],
      }),
    });
    const ap = await ensureAccessPointWith(efs, { appId: "app_1", fileSystemId: "fs-1", pollMs: 1 });
    expect(ap.accessPointId).toBe("fsap-9");
    expect(describes).toBe(3);
    const created = efs.named("CreateAccessPoint")[0]!;
    expect(created["ClientToken"]).toBe("easier-app_1");
    expect(created["PosixUser"]).toEqual({ Uid: 1000, Gid: 1000 });
    expect(created["RootDirectory"]).toEqual({
      Path: "/app-data/app_1",
      CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: "0750" },
    });

    const foreign = new FakeApi({
      DescribeAccessPoints: () => ({
        AccessPoints: [
          { FileSystemId: "fs-1", LifeCycleState: "available", Tags: [{ Key: "easier-app-id", Value: "app_2" }] },
        ],
      }),
    });
    await expect(
      ensureAccessPointWith(foreign, { appId: "app_1", fileSystemId: "fs-1", accessPointId: "fsap-2" }),
    ).rejects.toThrow("belongs to a different app");
  });

  test("the task role is trusted by this account's ECS tasks and may mount through its own access point only", async () => {
    const iam = new FakeApi({
      GetRole: () => {
        throw awsError("NoSuchEntityException");
      },
      CreateRole: (input) => ({ Role: { Arn: `arn:aws:iam::123456789012:role/${input["RoleName"]}` } }),
      PutRolePolicy: () => ({}),
    });
    const res = await ensureTaskRoleWith(iam, {
      roleName: "easier-env-app-abc-ecs",
      appId: "app_1",
      accountId: "123456789012",
      permissionsBoundaryArn: "arn:aws:iam::123456789012:policy/Boundary",
      fileSystemArn: "arn:aws:elasticfilesystem:eu-west-1:123456789012:file-system/fs-1",
      accessPointArn: "arn:aws:elasticfilesystem:eu-west-1:123456789012:access-point/fsap-1",
    });
    expect(res.created).toBe(true);
    const created = iam.named("CreateRole")[0]!;
    expect(created["PermissionsBoundary"]).toBe("arn:aws:iam::123456789012:policy/Boundary");
    expect(JSON.parse(created["AssumeRolePolicyDocument"]).Statement[0]).toEqual({
      Effect: "Allow",
      Principal: { Service: "ecs-tasks.amazonaws.com" },
      Action: "sts:AssumeRole",
      Condition: { StringEquals: { "aws:SourceAccount": "123456789012" } },
    });
    const policy = JSON.parse(iam.named("PutRolePolicy")[0]!["PolicyDocument"]);
    expect(policy.Statement).toEqual([
      {
        Effect: "Allow",
        Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"],
        Resource: "arn:aws:elasticfilesystem:eu-west-1:123456789012:file-system/fs-1",
        Condition: {
          StringEquals: {
            "elasticfilesystem:AccessPointArn": "arn:aws:elasticfilesystem:eu-west-1:123456789012:access-point/fsap-1",
          },
        },
      },
    ]);
  });

  test("an existing Cloud Map service is adopted only if it is the app's", async () => {
    const sd = new FakeApi({
      CreateService: () => {
        throw awsError("ServiceAlreadyExists", { ServiceId: "srv-1" });
      },
      GetService: () => ({ Service: { Name: "app-abc", NamespaceId: "ns-1", Arn: "arn:srv-1" } }),
    });
    expect(await ensureDiscoveryServiceWith(sd, { appId: "app_1", name: "app-abc", namespaceId: "ns-1" })).toEqual({
      serviceArn: "arn:srv-1",
    });
    const created = sd.named("CreateService")[0]!;
    expect(created["DnsConfig"]).toEqual({ RoutingPolicy: "MULTIVALUE", DnsRecords: [{ Type: "A", TTL: 10 }] });
    expect(created["HealthCheckCustomConfig"]).toEqual({ FailureThreshold: 1 });
    await expect(
      ensureDiscoveryServiceWith(sd, { appId: "app_1", name: "app-other", namespaceId: "ns-1" }),
    ).rejects.toThrow("is not app-other");
  });

  test("a new Cloud Map service is tagged with its app and its environment", async () => {
    const sd = new FakeApi({ CreateService: () => ({ Service: { Id: "srv-1", Arn: "arn:srv-1" } }) });
    await ensureDiscoveryServiceWith(sd, { appId: "app_1", name: "app-abc", namespaceId: "ns-1", envId: "prod" });
    const tags = Object.fromEntries((sd.named("CreateService")[0]!["Tags"] as { Key: string; Value: string }[]).map((t) => [t.Key, t.Value]));
    expect(tags).toEqual({ "easier-app-id": "app_1", "easier:managed": "true", "easier:env": "prod" });
  });

  test("the ECS service is created at desired 0, without ECS rollbacks or Exec, and reused afterwards", async () => {
    let exists = false;
    const ecs = new FakeApi({
      DescribeServices: () => ({
        services: exists ? [{ serviceName: "svc", status: "ACTIVE", serviceArn: "arn:svc" }] : [],
      }),
      CreateService: () => {
        exists = true;
        return { service: { serviceArn: "arn:svc" } };
      },
    });
    const input = {
      appId: "app_1",
      cluster: "easier-env",
      serviceName: "svc",
      taskDefinitionArn: "arn:td:1",
      subnets: ["subnet-a"],
      securityGroups: ["sg-app"],
      discoveryServiceArn: "arn:srv-1",
    };
    expect(await ensureEcsServiceWith(ecs, input)).toEqual({ serviceArn: "arn:svc" });
    expect(await ensureEcsServiceWith(ecs, input)).toEqual({ serviceArn: "arn:svc" });
    const created = ecs.named("CreateService");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      desiredCount: 0,
      enableExecuteCommand: false,
      propagateTags: "SERVICE",
      deploymentConfiguration: {
        minimumHealthyPercent: 0,
        maximumPercent: 100,
        deploymentCircuitBreaker: { enable: true, rollback: false },
      },
      networkConfiguration: { awsvpcConfiguration: { assignPublicIp: "ENABLED", securityGroups: ["sg-app"] } },
      serviceRegistries: [{ registryArn: "arn:srv-1" }],
    });
  });

  test("a desired-count-only update names no task definition", async () => {
    const ecs = new FakeApi({
      UpdateService: () => ({
        service: {
          deployments: [
            { id: "ecs-svc/2", status: "PRIMARY" },
            { id: "ecs-svc/1", status: "ACTIVE" },
          ],
        },
      }),
    });
    expect(await updateEcsServiceWith(ecs, { cluster: "c", serviceName: "svc", desiredCount: 0 })).toEqual({
      deploymentId: "ecs-svc/2",
    });
    expect(ecs.named("UpdateService")[0]).toEqual({ cluster: "c", service: "svc", desiredCount: 0 });
  });

  test("tasks are listed by both desired statuses, every page, so a STOPPING task is still seen", async () => {
    const pages: Record<string, Array<{ taskArns: string[]; nextToken?: string }>> = {
      RUNNING: [{ taskArns: ["t1"], nextToken: "p2" }, { taskArns: ["t2"] }],
      STOPPED: [{ taskArns: ["t2", "t3"] }],
    };
    const ecs = new FakeApi({
      ListTasks: (input) => {
        const list = pages[input["desiredStatus"]]!;
        return input["nextToken"] ? list[1] : list[0];
      },
      DescribeTasks: (input) => ({
        tasks: (input["tasks"] as string[]).map((arn) => ({
          taskArn: arn,
          lastStatus: arn === "t3" ? "DEPROVISIONING" : "RUNNING",
          desiredStatus: arn === "t3" ? "STOPPED" : "RUNNING",
          containers: [{ name: "app", exitCode: arn === "t3" ? 1 : undefined }],
        })),
      }),
    });
    const tasks = await listServiceTasksWith(ecs, { cluster: "c", serviceName: "svc" });
    expect(tasks.map((t) => [t.taskArn, t.lastStatus])).toEqual([
      ["t1", "RUNNING"],
      ["t2", "RUNNING"],
      ["t3", "DEPROVISIONING"],
    ]);
    expect(tasks[2]!.containers[0]!.exitCode).toBe(1);
    expect(tasks[0]!.containers[0]!.exitCode).toBeNull();
  });
});
