import { describe, expect, test } from "bun:test";
import {
  appTaskDefinitionInput,
  ensureAccessPointWith,
  ensureEcsServiceWith,
  type AppTaskDefinitionSpec,
  type AwsApi,
} from "./containers.ts";
import { COST_TAG_KEYS, costTagMap, isNotFound, tagAppResourcesWith, type CostTags } from "./tags.ts";

/** Records every command; `fail` names the commands that answer with an AWS error. */
class FakeApi implements AwsApi {
  readonly calls: Array<{ readonly name: string; readonly input: Record<string, any> }> = [];
  constructor(
    private readonly handlers: Record<string, (input: Record<string, any>) => any> = {},
    private readonly fail: Error | null = null,
  ) {}

  async send(command: { constructor: { name: string }; input: Record<string, any> }): Promise<any> {
    const name = command.constructor.name.replace(/Command$/, "");
    this.calls.push({ name, input: command.input });
    if (this.fail) throw this.fail;
    return this.handlers[name]?.(command.input) ?? {};
  }
}

const accessDenied = Object.assign(new Error("not authorized to perform: logs:TagResource"), {
  name: "AccessDeniedException",
});

const tags: CostTags = { appId: "app_1", ownerUserId: "usr_0a1b2c3d", envId: "hosted-dev" };
const EXPECTED = { "easier:app": "app_1", "easier:account": "usr_0a1b2c3d", "easier:env": "hosted-dev" };

describe("cost allocation tags", () => {
  test("every target gets exactly the three cost tags: function, log group, roles, service, access point", async () => {
    const clients = {
      lambda: new FakeApi(),
      logs: new FakeApi(),
      iam: new FakeApi(),
      ecs: new FakeApi(),
      efs: new FakeApi(),
    };
    const result = await tagAppResourcesWith(clients, {
      tags,
      lambdaFunctionArn: "arn:aws:lambda:eu-west-1:123456789012:function:easier-hosted-dev-app-abc",
      logGroupArn: "arn:aws:logs:eu-west-1:123456789012:log-group:/easier/hosted-dev/apps/app_1",
      roleNames: ["easier-hosted-dev-app-abc-ecs"],
      ecsResourceArns: ["arn:aws:ecs:eu-west-1:123456789012:service/easier-hosted-dev/easier-hosted-dev-app-abc"],
      accessPointId: "fsap-1",
    });
    expect(result.failed).toEqual([]);
    expect(result.tagged).toHaveLength(5);
    expect(clients.lambda.calls).toEqual([
      {
        name: "TagResource",
        input: { Resource: "arn:aws:lambda:eu-west-1:123456789012:function:easier-hosted-dev-app-abc", Tags: EXPECTED },
      },
    ]);
    expect(clients.logs.calls).toEqual([
      {
        name: "TagResource",
        input: {
          resourceArn: "arn:aws:logs:eu-west-1:123456789012:log-group:/easier/hosted-dev/apps/app_1",
          tags: EXPECTED,
        },
      },
    ]);
    const list = Object.entries(EXPECTED).map(([Key, Value]) => ({ Key, Value }));
    expect(clients.iam.calls).toEqual([
      { name: "TagRole", input: { RoleName: "easier-hosted-dev-app-abc-ecs", Tags: list } },
    ]);
    expect(clients.ecs.calls).toEqual([
      {
        name: "TagResource",
        input: {
          resourceArn: "arn:aws:ecs:eu-west-1:123456789012:service/easier-hosted-dev/easier-hosted-dev-app-abc",
          tags: list.map(({ Key, Value }) => ({ key: Key, value: Value })),
        },
      },
    ]);
    expect(clients.efs.calls).toEqual([{ name: "TagResource", input: { ResourceId: "fsap-1", Tags: list } }]);
    // Never the authorization tags: the environment role may only add the cost keys to existing resources.
    expect(Object.keys(EXPECTED)).toEqual([...COST_TAG_KEYS]);
  });

  test("one target failing (the role predating the permissions) doesn't stop the others and is reported", async () => {
    const clients = { lambda: new FakeApi(), logs: new FakeApi({}, accessDenied), iam: new FakeApi() };
    const result = await tagAppResourcesWith(clients, {
      tags,
      lambdaFunctionArn: "arn:aws:lambda:eu-west-1:1:function:f",
      logGroupArn: "arn:aws:logs:eu-west-1:1:log-group:/easier/e/apps/app_1",
      roleNames: ["f"],
    });
    expect(result.tagged).toEqual(["arn:aws:lambda:eu-west-1:1:function:f", "role/f"]);
    expect(result.failed).toEqual([
      {
        resource: "arn:aws:logs:eu-west-1:1:log-group:/easier/e/apps/app_1",
        error: "AccessDeniedException: not authorized to perform: logs:TagResource",
      },
    ]);
  });

  test("once the caller's fence fails (its claim ran out) or its deadline aborts, no further write is sent", async () => {
    let allowed = 2;
    const clients = { lambda: new FakeApi(), logs: new FakeApi(), iam: new FakeApi() };
    const result = await tagAppResourcesWith(clients, {
      tags,
      lambdaFunctionArn: "arn:aws:lambda:eu-west-1:1:function:f",
      logGroupArn: "arn:aws:logs:eu-west-1:1:log-group:/easier/e/apps/app_1",
      roleNames: ["f", "g"],
      beforeMutation: () => {
        if (allowed-- <= 0) throw new Error("the claim on app_1 ran out");
      },
    });
    expect(result.tagged).toEqual(["arn:aws:lambda:eu-west-1:1:function:f", "arn:aws:logs:eu-west-1:1:log-group:/easier/e/apps/app_1"]);
    expect(result.skipped).toEqual(["role/f", "role/g"]);
    expect(result.stoppedBy).toBe("the claim on app_1 ran out");
    expect(clients.iam.calls).toEqual([]);

    const controller = new AbortController();
    const seen: unknown[] = [];
    const lambda = { send: async (_c: unknown, options?: { abortSignal?: AbortSignal }) => seen.push(options) };
    const iam = new FakeApi();
    controller.abort();
    const aborted = await tagAppResourcesWith(
      { lambda, iam },
      { tags, lambdaFunctionArn: "arn:f", roleNames: ["f"], abortSignal: controller.signal },
    );
    expect(aborted).toMatchObject({ tagged: [], skipped: ["arn:f", "role/f"], stoppedBy: "aborted" });
    const live = new AbortController();
    await tagAppResourcesWith({ lambda }, { tags, lambdaFunctionArn: "arn:f", abortSignal: live.signal });
    // The signal reaches the SDK call, so a hung request is cut at the caller's deadline.
    expect(seen).toEqual([{ abortSignal: live.signal }]);
  });

  test("a resource that no longer exists is reported missing (done), not failed; access errors still fail", async () => {
    const notFound = (name: string) => Object.assign(new Error("gone"), { name });
    const clients = {
      lambda: new FakeApi({}, notFound("ResourceNotFoundException")),
      iam: new FakeApi({}, notFound("NoSuchEntity")),
      efs: new FakeApi({}, notFound("AccessPointNotFound")),
      // ECS documents ResourceNotFoundException for a TagResource target that doesn't exist.
      ecs: new FakeApi({}, notFound("ResourceNotFoundException")),
      logs: new FakeApi({}, accessDenied),
    };
    const result = await tagAppResourcesWith(clients, {
      tags,
      lambdaFunctionArn: "arn:f",
      logGroupArn: "arn:lg",
      roleNames: ["r"],
      ecsResourceArns: ["arn:aws:ecs:eu-west-1:1:service/easier-e/easier-e-app-gone"],
      accessPointId: "fsap-1",
    });
    expect(result.missing).toEqual([
      "arn:f",
      "role/r",
      "arn:aws:ecs:eu-west-1:1:service/easier-e/easier-e-app-gone",
      "fsap-1",
    ]);
    expect(result.failed.map((f) => f.resource)).toEqual(["arn:lg"]);
    expect(isNotFound(notFound("ServiceNotFoundException"))).toBe(true);
    expect(isNotFound(accessDenied)).toBe(false);
  });

  test("values are made safe for every tagging API", () => {
    expect(costTagMap({ appId: "app_1", ownerUserId: "usr#1<x>", envId: "e" })["easier:account"]).toBe("usr_1_x_");
    expect(costTagMap({ ...tags, appId: "a".repeat(300) })["easier:app"]).toHaveLength(256);
  });

  test("new access points, task definitions and services carry the cost tags next to the authorization tags", async () => {
    const efs = new FakeApi({
      CreateAccessPoint: () => ({ AccessPointId: "fsap-1" }),
      DescribeAccessPoints: () => ({
        AccessPoints: [
          {
            AccessPointId: "fsap-1",
            AccessPointArn: "arn:aws:elasticfilesystem:eu-west-1:1:access-point/fsap-1",
            FileSystemId: "fs-1",
            LifeCycleState: "available",
            Tags: [{ Key: "easier-app-id", Value: "app_1" }],
          },
        ],
      }),
    });
    await ensureAccessPointWith(efs, { appId: "app_1", fileSystemId: "fs-1", costTags: tags });
    const apTags = efs.calls.find((c) => c.name === "CreateAccessPoint")!.input["Tags"];
    expect(apTags).toEqual(
      expect.arrayContaining([
        { Key: "easier-app-id", Value: "app_1" },
        { Key: "easier:managed", Value: "true" },
        { Key: "easier:app", Value: "app_1" },
        { Key: "easier:account", Value: "usr_0a1b2c3d" },
        { Key: "easier:env", Value: "hosted-dev" },
      ]),
    );

    const spec = { appId: "app_1", releaseId: "rel_1", costTags: tags } as unknown as AppTaskDefinitionSpec;
    expect(appTaskDefinitionInput({ ...spec, environment: {} }).tags).toEqual(
      expect.arrayContaining([
        { key: "easier-app-id", value: "app_1" },
        { key: "easier-release-id", value: "rel_1" },
        { key: "easier:account", value: "usr_0a1b2c3d" },
      ]),
    );

    const ecs = new FakeApi({
      DescribeServices: () => ({ services: [] }),
      CreateService: () => ({ service: { serviceArn: "arn:svc" } }),
    });
    await ensureEcsServiceWith(ecs, {
      appId: "app_1",
      cluster: "easier-hosted-dev",
      serviceName: "easier-hosted-dev-app-abc",
      taskDefinitionArn: "arn:td:1",
      subnets: ["subnet-1"],
      securityGroups: ["sg-1"],
      discoveryServiceArn: "arn:sd",
      costTags: tags,
    });
    const create = ecs.calls.find((c) => c.name === "CreateService")!.input;
    // Tasks inherit the service's tags, so Fargate usage is attributed too.
    expect(create["propagateTags"]).toBe("SERVICE");
    expect(create["tags"]).toEqual(
      expect.arrayContaining([
        { key: "easier-app-id", value: "app_1" },
        { key: "easier:app", value: "app_1" },
        { key: "easier:account", value: "usr_0a1b2c3d" },
        { key: "easier:env", value: "hosted-dev" },
      ]),
    );
  });
});
