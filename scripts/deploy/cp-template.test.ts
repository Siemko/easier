import { describe, expect, test } from "bun:test";

const template = await Bun.file(new URL("../../infra/control-plane/easier-control-plane.yaml", import.meta.url)).text();
const dataPlane = await Bun.file(new URL("../../infra/byoc/cloudformation/easier-dataplane.yaml", import.meta.url)).text();
const ops = await Bun.file(new URL("../../infra/ops/easier-ops.yaml", import.meta.url)).text();

/** A top-level resource's or parameter's text (up to the next blank line). */
function block(text: string, name: string): string {
  const start = text.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf("\n\n", start);
  return text.slice(start, end === -1 ? undefined : end);
}

describe("control-plane template: one load balancer (docs/operations/load-balancer.md)", () => {
  // A CI change set that introduces a parameter leaves it out, so the defaults must be today's setup.
  test("defaults keep the control plane's own ALB and no shared one", () => {
    expect(template).toContain('  DedicatedAlb:\n    Type: String\n    Default: enabled\n    AllowedValues: ["enabled", "disabled"]\n');
    expect(template).toContain('  SharedAlbListenerArn:\n    Type: String\n    Default: ""\n');
    expect(template).toContain('  SharedAlbSecurityGroupId:\n    Type: String\n    Default: ""\n');
    expect(template).toContain("  ApiHostname:\n    Type: String\n    Default: api.easier.sh\n");
    // A host name with at least one dot, lowercase labels.
    const pattern = new RegExp(block(template, "ApiHostname").match(/AllowedPattern: '(.+)'/)![1]!);
    for (const ok of ["api.easier.sh", "a.b", "api-2.example.co.uk"]) expect(pattern.test(ok)).toBe(true);
    for (const bad of ["localhost", "api", "API.easier.sh", "https://api.easier.sh", "api..sh", "-a.sh", "a-.sh", "a.sh."]) {
      expect(pattern.test(bad)).toBe(false);
    }
    expect(template).toContain('              Value: !Sub "https://${ApiHostname}"\n');
  });

  test("the dedicated ALB's resources follow DedicatedAlb; the shared rule and target group follow the listener", () => {
    for (const name of ["CpAlbSecurityGroup", "CpAlb", "CpTargetGroup", "CpHttpListener"]) {
      expect(block(template, name)).toContain("    Condition: CreateDedicatedAlb\n");
    }
    expect(block(template, "CpHttpsListener")).toContain("    Condition: DedicatedAlbHttps\n");
    for (const name of ["CpApiTargetGroup", "CpApiListenerRule"]) {
      expect(block(template, name)).toContain("    Condition: UseSharedAlb\n");
    }
    const rule = block(template, "CpApiListenerRule");
    expect(rule).toContain("      ListenerArn: !Ref SharedAlbListenerArn\n");
    expect(rule).toContain("        - Field: host-header\n          HostHeaderConfig:\n            Values:\n              - !Ref ApiHostname\n");
    expect(rule).toContain("          TargetGroupArn: !Ref CpApiTargetGroup");
    // ops-stack.sh looks the target group up by this name.
    expect(block(template, "CpApiTargetGroup")).toContain('      Name: !Sub "easier-${EnvId}-api-tg"\n');
  });

  test("the API never loses its last load balancer, and the shared ALB may reach the tasks", () => {
    expect(block(template, "ApiNeedsALoadBalancer")).toContain('!Not [!Equals [!Ref SharedAlbListenerArn, ""]]');
    expect(block(template, "SharedAlbNeedsSecurityGroup")).toContain('!Not [!Equals [!Ref SharedAlbSecurityGroupId, ""]]');
    const sg = block(template, "CpTaskSecurityGroup");
    expect(sg).toContain("          - UseSharedAlb\n          - IpProtocol: tcp\n            FromPort: 4000\n            ToPort: 4000\n            SourceSecurityGroupId: !Ref SharedAlbSecurityGroupId\n");
    const service = block(template, "CpService");
    expect(service).toContain("    DependsOn: CpServiceDependencies\n");
    // The service waits for the listener that forwards to its target group: with a certificate HTTP only redirects.
    const deps = block(template, "CpServiceDependencies");
    expect(deps).toContain(
      '      DedicatedListener: !If [CreateDedicatedAlb, !If [HasHttpsCert, !Ref CpHttpsListener, !Ref CpHttpListener], ""]\n',
    );
    expect(block(template, "CpHttpsListener")).toContain("          TargetGroupArn: !Ref CpTargetGroup");
    expect(block(template, "CpHttpListener")).toContain("          - Type: redirect\n");
    expect(service).toContain("            TargetGroupArn: !Ref CpTargetGroup\n");
    expect(service).toContain("            TargetGroupArn: !Ref CpApiTargetGroup\n");
  });

  test("the IAP's ALB is ready to share: 130 s idle timeout, listener and security group outputs", () => {
    expect(block(dataPlane, "IapAlb")).toContain('        - Key: idle_timeout.timeout_seconds\n          Value: "130"');
    expect(block(template, "CpAlb")).toContain('        - Key: idle_timeout.timeout_seconds\n          Value: "130"');
    expect(dataPlane).toContain("  IapHttpsListenerArn:\n    Condition: HasHttpsCert\n");
    expect(dataPlane).toContain("  IapAlbSecurityGroupId:\n    Condition: DeployIapService\n");
  });

  test("on the shared ALB the cp-5xx alarm counts the API target group only", () => {
    expect(ops).toContain("  CpSharesIapAlb: !Equals [!Ref CpLoadBalancerFullName, !Ref IapLoadBalancerFullName]\n");
    const alarm = block(ops, "Cp5xxAlarm");
    expect(alarm).toContain('Expression: !If [CpSharesIapAlb, "FILL(target, 0)", "FILL(elb, 0) + FILL(target, 0)"]');
    expect(alarm).toContain("                - Name: TargetGroup\n                  Value: !Ref CpTargetGroupFullName\n");
  });
});

describe("control-plane template: Aurora to RDS (docs/operations/database.md)", () => {
  test("defaults keep Aurora as the only database", () => {
    expect(template).toContain('  AuroraDatabase:\n    Type: String\n    Default: enabled\n');
    expect(template).toContain('  RdsDatabase:\n    Type: String\n    Default: disabled\n');
    expect(template).toContain('  DatabaseEngine:\n    Type: String\n    Default: aurora\n    AllowedValues: ["aurora", "rds"]\n');
    expect(block(template, "AuroraEngineNeedsAurora")).toContain('- Assert: !Equals [!Ref AuroraDatabase, "enabled"]');
    expect(block(template, "RdsEngineNeedsRds")).toContain('- Assert: !Equals [!Ref RdsDatabase, "enabled"]');
  });

  test("DATABASE_URL follows DatabaseEngine", () => {
    expect(template).toContain(
      "            - Name: DATABASE_URL\n              Value: !If\n                - UseRds\n" +
        '                - !Sub "postgresql://easier_admin:${DbMasterPassword}@${ControlPlaneRdsInstance.Endpoint.Address}:5432/easier?sslmode=require"\n' +
        '                - !Sub "postgresql://easier_admin:${DbMasterPassword}@${ControlPlaneDbCluster.Endpoint.Address}:5432/easier?sslmode=require"\n',
    );
    expect(block(template, "CpServiceDependencies")).toContain(
      "      Database: !If [UseRds, !Ref ControlPlaneRdsInstance, !Ref ControlPlaneDbInstance]",
    );
  });

  test("both databases keep a snapshot when deleted or replaced; the instance is protected and sized as decided", () => {
    const cluster = block(template, "ControlPlaneDbCluster");
    for (const line of ["    Condition: HasAurora\n", "    DeletionPolicy: Snapshot\n", "    UpdateReplacePolicy: Snapshot\n"]) {
      expect(cluster).toContain(line);
    }
    const rds = block(template, "ControlPlaneRdsInstance");
    for (const line of [
      "    Condition: HasRds\n",
      "    DeletionPolicy: Snapshot\n",
      "    UpdateReplacePolicy: Snapshot\n",
      '      DBInstanceIdentifier: !Sub "easier-${EnvId}-cp-db"\n',
      "      Engine: postgres\n",
      "      DBInstanceClass: !Ref DbInstanceClass\n",
      "      DBSubnetGroupName: !Ref DbSubnetGroup\n",
      "        - !Ref DbSecurityGroup\n",
      "      MultiAZ: false\n",
      "      StorageType: gp3\n",
      '      AllocatedStorage: "20"\n',
      "      MaxAllocatedStorage: 50\n",
      "      StorageEncrypted: true\n",
      "      BackupRetentionPeriod: 7\n",
      "      DeletionProtection: true\n",
      "      EnablePerformanceInsights: false\n",
    ]) {
      expect(rds).toContain(line);
    }
    expect(template).toContain("  DbInstanceClass:\n    Type: String\n    Default: db.t4g.micro\n");
  });

  test("the copy task exists only while both databases do, and the CI role may manage what the migration adds", () => {
    const copy = block(template, "DbCopyTaskDefinition");
    // Never while the control plane writes to RDS: the task definition is gone once DatabaseEngine=rds.
    expect(copy).toContain("    Condition: DbCopyAvailable\n");
    expect(template).toContain("  DbCopyAvailable: !And [!Condition HasBothDatabases, !Not [!Condition UseRds]]\n");
    expect(template).toContain("  DbCopyTaskDefinitionArn:\n    Condition: DbCopyAvailable\n");
    expect(copy).toContain('      Family: !Sub "easier-${EnvId}-cp-dbcopy"\n');
    expect(copy).toContain("          Image: public.ecr.aws/docker/library/postgres:16\n");
    expect(ops).toContain('"arn:aws:rds:${AWS::Region}:${AWS::AccountId}:db:easier-${EnvId}-cp-db"');
    expect(ops).toContain('"arn:aws:ecs:${AWS::Region}:${AWS::AccountId}:task-definition/easier-${EnvId}-cp-dbcopy:*"');
  });
});
