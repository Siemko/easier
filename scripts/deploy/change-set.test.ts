import { describe, expect, test } from "bun:test";
import {
  DB_SECRET_REFUSAL,
  IAM_REFUSAL,
  LISTENER_REFUSAL,
  buildParameters,
  isEmptyChangeSet,
  reviewChanges,
} from "./change-set.ts";

const change = (rc: Record<string, unknown>) => ({ Type: "Resource", ResourceChange: rc });
const modify = (logicalId: string, type: string, replacement = "False") =>
  change({ Action: "Modify", LogicalResourceId: logicalId, ResourceType: type, Replacement: replacement });

describe("reviewChanges", () => {
  test("an image update (new task definition, service modified in place) passes", () => {
    const review = reviewChanges([
      change({ Action: "Add", LogicalResourceId: "CpTaskDefinition", ResourceType: "AWS::ECS::TaskDefinition" }),
      change({ Action: "Remove", LogicalResourceId: "OldThing", ResourceType: "AWS::ECS::TaskDefinition" }),
      modify("CpService", "AWS::ECS::Service"),
      modify("CpTaskDefinition", "AWS::ECS::TaskDefinition", "True"),
    ]);
    expect(review.refusals).toEqual([]);
    expect(review.rows).toHaveLength(4);
  });

  test("no changes is fine", () => {
    expect(reviewChanges([])).toEqual({ rows: [], refusals: [] });
  });

  test.each([
    "AWS::RDS::DBCluster",
    "AWS::RDS::DBInstance",
    "AWS::S3::Bucket",
    "AWS::EFS::FileSystem",
    "AWS::KMS::Key",
    "AWS::ECR::Repository",
    "AWS::SecretsManager::Secret",
    "AWS::ServiceDiscovery::PrivateDnsNamespace",
    "AWS::EC2::VPC",
    "AWS::ElasticLoadBalancingV2::LoadBalancer",
  ])("refuses removing or replacing %s", (type) => {
    expect(reviewChanges([change({ Action: "Remove", LogicalResourceId: "X", ResourceType: type })]).refusals).toHaveLength(1);
    expect(reviewChanges([modify("X", type, "True")]).refusals).toHaveLength(1);
    expect(reviewChanges([modify("X", type, "Conditional")]).refusals).toHaveLength(1);
    expect(reviewChanges([modify("X", type, "False")]).refusals).toEqual([]);
    expect(reviewChanges([change({ Action: "Add", LogicalResourceId: "X", ResourceType: type })]).refusals).toEqual([]);
  });

  test.each(["AWS::IAM::Role", "AWS::IAM::ManagedPolicy", "AWS::IAM::Policy", "AWS::IAM::InstanceProfile"])(
    "refuses any change to %s, even an in-place one",
    (type) => {
      for (const c of [
        change({ Action: "Add", LogicalResourceId: "R", ResourceType: type }),
        modify("R", type, "False"),
        change({ Action: "Remove", LogicalResourceId: "R", ResourceType: type }),
      ]) {
        const { refusals } = reviewChanges([modify("IapService", "AWS::ECS::Service"), c]);
        expect(refusals).toEqual([`R (${type}): ${IAM_REFUSAL}`]);
      }
    },
  );

  // A hosted control plane may serve its API through a rule on the IAP's HTTPS listener (SharedAlbListenerArn):
  // replacing or removing a listener would take the API down with it (docs/operations/load-balancer.md).
  test("refuses removing or replacing a load balancer listener; changing one in place passes", () => {
    const type = "AWS::ElasticLoadBalancingV2::Listener";
    expect(reviewChanges([change({ Action: "Remove", LogicalResourceId: "IapHttpsListener", ResourceType: type })]).refusals)
      .toEqual([`IapHttpsListener (${type}) would be removed: ${LISTENER_REFUSAL}`]);
    expect(reviewChanges([modify("IapHttpsListener", type, "True")]).refusals)
      .toEqual([`IapHttpsListener (${type}) would be replaced (Replacement=True): ${LISTENER_REFUSAL}`]);
    expect(reviewChanges([modify("IapHttpsListener", type, "Conditional")]).refusals).toHaveLength(1);
    expect(reviewChanges([modify("IapHttpsListener", type, "False")]).refusals).toEqual([]);
    expect(reviewChanges([change({ Action: "Add", LogicalResourceId: "L", ResourceType: type })]).refusals).toEqual([]);
    expect(LISTENER_REFUSAL).toContain("SharedAlbListenerArn");
  });

  // An in-place update (e.g. of GenerateSecretString) publishes a new password the RDS instance never gets.
  test("refuses any change to the database password's secret, even in place; adding it passes", () => {
    const type = "AWS::SecretsManager::Secret";
    for (const c of [
      modify("CpDbMasterSecret", type, "False"),
      modify("CpDbMasterSecret", type, "True"),
      change({ Action: "Remove", LogicalResourceId: "CpDbMasterSecret", ResourceType: type }),
    ]) {
      const { refusals } = reviewChanges([modify("CpService", "AWS::ECS::Service"), c]);
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toStartWith(`CpDbMasterSecret (${type}): `);
      expect(refusals[0]).toContain(DB_SECRET_REFUSAL);
    }
    expect(reviewChanges([change({ Action: "Add", LogicalResourceId: "CpDbMasterSecret", ResourceType: type })]).refusals)
      .toEqual([]);
    // Other secrets keep the stateful rule: in place passes.
    expect(reviewChanges([modify("IapSecrets", type, "False")]).refusals).toEqual([]);
    expect(DB_SECRET_REFUSAL).toContain("database.md");
  });

  test("a stateful modification without a Replacement value is refused", () => {
    expect(reviewChanges([change({ Action: "Modify", LogicalResourceId: "Db", ResourceType: "AWS::RDS::DBCluster" })]).refusals)
      .toEqual(['Db: unknown replacement ""']);
  });

  test("fails closed on unknown or malformed descriptions", () => {
    const review = reviewChanges([
      change({ Action: "Dynamic", LogicalResourceId: "A", ResourceType: "AWS::ECS::Service" }),
      change({ Action: "Import", LogicalResourceId: "B", ResourceType: "AWS::S3::Bucket" }),
      modify("C", "AWS::ECS::Service", "Maybe"),
      change({ Action: "Modify", ResourceType: "AWS::ECS::Service", Replacement: "False" }),
      change({ Action: "Modify", LogicalResourceId: "E", Replacement: "False" }),
      { Type: "Hook", HookEvent: {} },
      { Type: "Resource" },
      null,
      "garbage",
      change({ Action: 1, LogicalResourceId: "F", ResourceType: "AWS::ECS::Service" }),
    ]);
    expect(review.refusals).toHaveLength(10);
  });

  test("refuses a non-list", () => {
    expect(reviewChanges(undefined).refusals).toHaveLength(1);
    expect(reviewChanges({ Changes: [] }).refusals).toHaveLength(1);
  });
});

describe("buildParameters", () => {
  test("keeps every previous parameter except the ones set; new ones take their default", () => {
    const params = buildParameters(
      ["IapImageUri", "DataPlaneToken", "ExternalId", "BrandNew"],
      new Set(["IapImageUri", "DataPlaneToken", "ExternalId", "Removed"]),
      new Map([["IapImageUri", "x/platform:iap-v1.2.3"]]),
    );
    expect(params).toEqual([
      { ParameterKey: "IapImageUri", ParameterValue: "x/platform:iap-v1.2.3" },
      { ParameterKey: "DataPlaneToken", UsePreviousValue: true },
      { ParameterKey: "ExternalId", UsePreviousValue: true },
    ]);
  });

  test("refuses setting a parameter the template doesn't have", () => {
    expect(() => buildParameters(["A"], new Set(["A"]), new Map([["B", "1"]]))).toThrow("no parameter B");
  });
});

describe("isEmptyChangeSet", () => {
  test("recognises CloudFormation's no-change reasons only", () => {
    expect(isEmptyChangeSet("The submitted information didn't contain changes. Submit different information to create a change set.")).toBe(true);
    expect(isEmptyChangeSet("No updates are to be performed.")).toBe(true);
    expect(isEmptyChangeSet("Parameters: [Foo] must have values")).toBe(false);
  });
});
