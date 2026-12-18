import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATIC_BUILD_QUEUE_MINUTES, STATIC_BUILD_RUN_MINUTES, STATIC_BUILD_URL_EXPIRY_SECONDS } from "../../apps/control-plane/src/lambda-runtime.ts";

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

/** A top-level resource's whole text, blank lines included (up to the next top-level key). */
function resource(text: string, name: string): string {
  const start = text.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(-1);
  const next = text.slice(start + 1).search(/\n  [A-Za-z0-9]+:\n|\n[A-Za-z]+:\n/);
  return next === -1 ? text.slice(start) : text.slice(start, start + 1 + next);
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

  test("a replacement task starts before the old one stops (docs/operations/iap-sync.md)", () => {
    const service = resource(template, "CpService");
    expect(service).toContain("        MaximumPercent: 200\n        MinimumHealthyPercent: 100\n");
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

  test("DATABASE_URL follows DatabaseEngine; on RDS it carries no password", () => {
    expect(template).toContain(
      "            - Name: DATABASE_URL\n              Value: !If\n                - UseRds\n" +
        '                - !Sub "postgresql://easier_admin@${ControlPlaneRdsInstance.Endpoint.Address}:5432/easier?sslmode=require"\n' +
        '                - !Sub "postgresql://easier_admin:${DbMasterPassword}@${ControlPlaneDbCluster.Endpoint.Address}:5432/easier?sslmode=require"\n',
    );
    expect(block(template, "CpServiceDependencies")).toContain(
      "      Database: !If [UseRds, !Ref ControlPlaneRdsInstance, !Ref ControlPlaneDbInstance]",
    );
  });

  test("the RDS password lives only in Secrets Manager: generated, resolved by the instance, injected by ECS", () => {
    const secret = resource(template, "CpDbMasterSecret");
    for (const line of [
      "    Type: AWS::SecretsManager::Secret\n",
      "    Condition: HasRds\n",
      // Inside the CloudFormation service role's easier/<env>/* scope; the GitHub deploy role can't read secrets.
      '      Name: !Sub "easier/${EnvId}/cp-db-master"\n',
      "        SecretStringTemplate: '{\"username\":\"easier_admin\"}'\n",
      "        GenerateStringKey: password\n",
      "        ExcludePunctuation: true\n",
    ]) {
      expect(secret).toContain(line);
    }
    // The AWS-managed key (no KMS permission needed) and no rotation (tasks read the password at start).
    expect(secret).not.toContain("KmsKeyId");
    expect(template).not.toContain("AWS::SecretsManager::RotationSchedule");
    expect(template).not.toContain("ManageMasterUserPassword");

    const rds = resource(template, "ControlPlaneRdsInstance");
    expect(rds).toContain(
      '      MasterUserPassword: !Sub "{{resolve:secretsmanager:${CpDbMasterSecret}:SecretString:password}}"\n',
    );
    // DbMasterPassword is Aurora's only: no line puts it next to the RDS instance.
    for (const line of template.split("\n")) {
      expect({ line, both: line.includes("DbMasterPassword") && line.includes("ControlPlaneRdsInstance") }).toEqual({
        line,
        both: false,
      });
    }
    expect(rds).not.toContain("DbMasterPassword");

    const task = resource(template, "CpTaskDefinition");
    expect(task).toContain(
      "                - UseRds\n                - Name: PGPASSWORD\n                  ValueFrom: !Sub \"${CpDbMasterSecret}:password::\"\n",
    );
    expect(task.slice(0, task.indexOf("          Secrets:"))).not.toContain("Name: PGPASSWORD");
    expect(template).toContain(
      "  HasContainerSecrets: !Or [!Condition HasSmokeToken, !Condition HasEvalToken, !Condition HasE2eToken, !Condition EnableLambdaRuntime, !Condition UseRds, !Condition HasGoogleOAuth, !Condition HasCronSecret, !Condition HasPolar, !Condition HasGitHubApp]\n",
    );
    expect(task).toContain("          Secrets: !If\n            - HasContainerSecrets\n");
  });

  test("the execution role may read exactly that secret, from the instance's creation on", () => {
    expect(template).toContain(
      "  HasTaskSecrets: !Or [!Condition HasSmokeToken, !Condition HasEvalToken, !Condition HasE2eToken, !Condition EnableLambdaRuntime, !Condition HasRds, !Condition HasGoogleOAuth, !Condition HasCronSecret, !Condition HasPolar, !Condition HasGitHubApp]\n",
    );
    const role = resource(template, "CpExecutionRole");
    const statement = role.slice(role.indexOf("Action: secretsmanager:GetSecretValue"));
    expect(statement).toContain("                    - !If [HasRds, !Ref CpDbMasterSecret, !Ref AWS::NoValue]\n");
    // sts:AssumeRole (trust), secretsmanager:GetSecretValue, and kms:Decrypt for the cron secret (below).
    expect(role.match(/Action:/g)).toHaveLength(3);
    expect(role).not.toContain('Resource: "*"');
    expect(role.match(/kms:[A-Za-z*]+/g)).toEqual(["kms:Decrypt", "kms:ViaService", "kms:ResourceAliases"]);
    // The deploy role GitHub Actions assumes reads no secret.
    expect(resource(ops, "GitHubDeployRole")).not.toContain("secretsmanager");
  });

  test("Google sign-in's OAuth client comes only from its secret, read by the execution role when configured", () => {
    expect(template).toContain('  HasGoogleOAuth: !Not [!Equals [!Ref GoogleOAuthSecretArn, ""]]\n');
    const role = resource(template, "CpExecutionRole");
    expect(role).toContain("                    - !If [HasGoogleOAuth, !Ref GoogleOAuthSecretArn, !Ref AWS::NoValue]\n");
    const task = resource(template, "CpTaskDefinition");
    const secrets = task.slice(task.indexOf("          Secrets:"));
    expect(secrets).toContain(
      "                - HasGoogleOAuth\n                - Name: EASIER_GOOGLE_OAUTH\n                  ValueFrom: !Ref GoogleOAuthSecretArn\n",
    );
    // Never a plain environment variable (the task definition would show it to anyone who can describe it).
    expect(task.slice(0, task.indexOf("          Secrets:"))).not.toContain("EASIER_GOOGLE_OAUTH");
  });

  test("the e2e journey's credential comes only from its secret, read by the execution role when configured", () => {
    expect(template).toContain('  HasE2eToken: !Not [!Equals [!Ref E2eTokenSecretArn, ""]]\n');
    const role = resource(template, "CpExecutionRole");
    expect(role).toContain("                    - !If [HasE2eToken, !Ref E2eTokenSecretArn, !Ref AWS::NoValue]\n");
    const task = resource(template, "CpTaskDefinition");
    const secrets = task.slice(task.indexOf("          Secrets:"));
    expect(secrets).toContain(
      "                - HasE2eToken\n                - Name: EASIER_E2E_CREDENTIAL\n                  ValueFrom: !Ref E2eTokenSecretArn\n",
    );
    expect(task.slice(0, task.indexOf("          Secrets:"))).not.toContain("EASIER_E2E_CREDENTIAL");
  });

  test("the GitHub App comes only from its secret, read by the execution role when configured", () => {
    expect(template).toContain('  HasGitHubApp: !Not [!Equals [!Ref GitHubAppSecretArn, ""]]\n');
    expect(template).toContain("!Condition HasPolar, !Condition HasGitHubApp]\n");
    const role = resource(template, "CpExecutionRole");
    expect(role).toContain("                    - !If [HasGitHubApp, !Ref GitHubAppSecretArn, !Ref AWS::NoValue]\n");
    const task = resource(template, "CpTaskDefinition");
    const secrets = task.slice(task.indexOf("          Secrets:"));
    expect(secrets).toContain(
      "                - HasGitHubApp\n                - Name: EASIER_GITHUB_APP\n                  ValueFrom: !Ref GitHubAppSecretArn\n",
    );
    // Never a plain environment variable, and the retired per-repository webhook secret is gone for good.
    expect(task.slice(0, task.indexOf("          Secrets:"))).not.toContain("EASIER_GITHUB_APP");
    expect(template).not.toContain("EASIER_GITHUB_WEBHOOK_SECRET");
  });

  test("billing's Polar settings come only from their secret, read by the execution role when configured", () => {
    expect(template).toContain('  HasPolar: !Not [!Equals [!Ref PolarSecretArn, ""]]\n');
    expect(template).toContain(
      "  HasContainerSecrets: !Or [!Condition HasSmokeToken, !Condition HasEvalToken, !Condition HasE2eToken, !Condition EnableLambdaRuntime, !Condition UseRds, !Condition HasGoogleOAuth, !Condition HasCronSecret, !Condition HasPolar, !Condition HasGitHubApp]\n",
    );
    const role = resource(template, "CpExecutionRole");
    expect(role).toContain("                    - !If [HasPolar, !Ref PolarSecretArn, !Ref AWS::NoValue]\n");
    const task = resource(template, "CpTaskDefinition");
    const secrets = task.slice(task.indexOf("          Secrets:"));
    expect(secrets).toContain("                - HasPolar\n                - Name: EASIER_POLAR\n                  ValueFrom: !Ref PolarSecretArn\n");
    expect(task.slice(0, task.indexOf("          Secrets:"))).not.toContain("EASIER_POLAR");
  });

  test("the copy task gets the RDS password from the secret and Aurora's as before", () => {
    const copy = resource(template, "DbCopyTaskDefinition");
    expect(copy).toContain("            - Name: SOURCE_PASSWORD\n              Value: !Ref DbMasterPassword\n");
    expect(copy).toContain(
      "          Secrets:\n            - Name: TARGET_PASSWORD\n              ValueFrom: !Sub \"${CpDbMasterSecret}:password::\"\n",
    );
    expect(copy).not.toContain("- Name: PGPASSWORD\n              Value:");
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

describe("control-plane template: the design-partner form (docs/operations/contact-form.md)", () => {
  // The repository is public: the recipient is a deploy-time parameter, and a CI change set that leaves it out keeps
  // the form off.
  test("ContactEmail defaults to empty and becomes EASIER_CONTACT_EMAIL only when set", () => {
    expect(block(template, "ContactEmail")).toContain('    Type: String\n    Default: ""\n');
    expect(template).toContain('  HasContactEmail: !Not [!Equals [!Ref ContactEmail, ""]]\n');
    const task = resource(template, "CpTaskDefinition");
    expect(task).toContain(
      "            - !If\n              - HasContactEmail\n              - Name: EASIER_CONTACT_EMAIL\n                Value: !Ref ContactEmail\n              - !Ref AWS::NoValue\n",
    );
    expect(template.match(/EASIER_CONTACT_EMAIL/g)).toHaveLength(2); // the parameter's description and the task
  });
});

describe("control-plane template: scheduled crons (docs/operations/crons.md)", () => {
  const conditional = [
    "CronRunsDeadLetterQueue",
    "CronRunsQueue",
    "CronRunsQueuePolicy",
    "CronRunsDeadLetterQueuePolicy",
    "CronScheduleGroup",
    "CronSchedulerRole",
  ];

  // A CI change set leaves new parameters out: their defaults must change nothing (no IAM change CI can't make).
  test("off by default: no secret, no scheduler, nothing created", () => {
    expect(template).toContain('  CronScheduler:\n    Type: String\n    Default: disabled\n    AllowedValues: ["disabled", "enabled"]\n');
    expect(block(template, "CronSecretArn")).toContain('    Default: ""\n');
    for (const name of conditional) expect(resource(template, name)).toContain("    Condition: EnableCronScheduler\n");
    const taskRole = resource(template, "CpTaskRole");
    expect(taskRole).toContain("        - !If\n          - EnableCronScheduler\n          - PolicyName: EasierCpCronScheduler\n");
    const task = resource(template, "CpTaskDefinition");
    for (const name of ["EASIER_CRON_SCHEDULER", "EASIER_CRON_QUEUE_URL", "EASIER_CRON_SCHEDULER_ROLE_ARN"]) {
      expect(task).toContain(`              - EnableCronScheduler\n              - Name: ${name}\n`);
    }
    expect(template).toContain("  CronSchedulerNeedsSecret:\n    RuleCondition: !Equals [!Ref CronScheduler, \"enabled\"]\n");
  });

  test("the cron secret comes only from its secret, read by the execution role when configured", () => {
    const task = resource(template, "CpTaskDefinition");
    const secrets = task.slice(task.indexOf("          Secrets:"));
    expect(secrets).toContain(
      '                - HasCronSecret\n                - Name: EASIER_CRON_SECRET\n                  ValueFrom: !Sub "${CronSecretArn}:cron_secret::"\n',
    );
    expect(task.slice(0, task.indexOf("          Secrets:"))).not.toContain("EASIER_CRON_SECRET");
    expect(resource(template, "CpExecutionRole")).toContain("                    - !If [HasCronSecret, !Ref CronSecretArn, !Ref AWS::NoValue]\n");
    expect(dataPlane).toContain("  IapCronSecretArn:\n    Condition: DeployIapService\n");
  });

  test("only the schedules send runs; the control plane manages its own group's schedules and reads its queues", () => {
    const role = resource(template, "CronSchedulerRole");
    expect(role).toContain("              Service: scheduler.amazonaws.com\n");
    // Scheduler's aws:SourceArn is the schedule group's ARN (a schedule's ARN would never match: no run delivered).
    expect(role).toContain(
      "              StringEquals:\n                aws:SourceAccount: !Ref AWS::AccountId\n                aws:SourceArn: !GetAtt CronScheduleGroup.Arn\n",
    );
    expect(role).not.toContain("ArnLike");
    expect(role).not.toContain(":schedule/");
    expect(role.match(/Action:/g)).toHaveLength(2); // sts:AssumeRole and sqs:SendMessage
    const policy = resource(template, "CronRunsQueuePolicy");
    expect(policy).toContain("            Effect: Deny\n            Principal: \"*\"\n            Action: sqs:SendMessage\n");
    expect(policy).toContain("                aws:PrincipalArn: !GetAtt CronSchedulerRole.Arn\n");
    // The dead-letter queue: the schedules' role (undeliverable firings) or SQS's redrive from the runs queue only.
    const dead = resource(template, "CronRunsDeadLetterQueuePolicy");
    expect(dead).toContain("        - !Ref CronRunsDeadLetterQueue\n");
    expect(dead).toContain("            Effect: Deny\n            Principal: \"*\"\n            Action: sqs:SendMessage\n");
    expect(dead).toContain(
      "              ArnNotEquals:\n                aws:PrincipalArn: !GetAtt CronSchedulerRole.Arn\n                aws:SourceArn: !GetAtt CronRunsQueue.Arn\n",
    );
    const taskRole = resource(template, "CpTaskRole");
    const cron = taskRole.slice(taskRole.indexOf("PolicyName: EasierCpCronScheduler"));
    expect(cron).toContain('Resource: !Sub "arn:aws:scheduler:${AWS::Region}:${AWS::AccountId}:schedule/easier-${EnvId}-crons/*"');
    expect(cron).toContain("                      iam:PassedToService: scheduler.amazonaws.com\n");
    expect(cron).not.toContain("sqs:SendMessage");
    // Only what cron-aws.ts calls.
    expect(cron.match(/scheduler:[A-Za-z]+/g)).toEqual([
      "scheduler:CreateSchedule",
      "scheduler:UpdateSchedule",
      "scheduler:DeleteSchedule",
      "scheduler:ListSchedules",
    ]);
    // Above a run's 120 s, so a run in progress isn't handed to another task.
    expect(resource(template, "CronRunsQueue")).toContain("      VisibilityTimeout: 300\n");
  });
});

describe("static builds (docs/operations/lambda.md#static-sites-with-a-build-script)", () => {
  const staticResources = ["StaticBuildServiceRole", "StaticBuilderProject"];
  const noComments = (text: string) => text.replace(/^\s*#.*$/gm, "");
  const role = () => noComments(resource(dataPlane, "StaticBuildServiceRole"));
  const project = () => noComments(resource(dataPlane, "StaticBuilderProject"));
  const buildSpec = () => project().slice(project().indexOf("BuildSpec: |"));
  const buildSpecWithComments = () => {
    const raw = resource(dataPlane, "StaticBuilderProject");
    return raw.slice(raw.indexOf("BuildSpec: |"));
  };

  // A CI change set leaves a new parameter out, so the defaults must change nothing (and so need no admin).
  test("off by default: the data plane's new resources, grant and output follow StaticBuilds", () => {
    expect(dataPlane).toContain('  StaticBuilds:\n    Type: String\n    Default: disabled\n    AllowedValues: ["enabled", "disabled"]\n');
    expect(dataPlane).toContain('  EnableStaticBuilds: !Equals [!Ref StaticBuilds, "enabled"]\n');
    for (const name of staticResources) expect(resource(dataPlane, name)).toContain("    Condition: EnableStaticBuilds\n");
    expect(block(dataPlane, "CodeBuildStaticProjectName")).toContain("    Condition: EnableStaticBuilds\n");
    // The control plane's role gets its statement only while enabled, so the disabled policy document is today's.
    const grant = resource(dataPlane, "ControlPlaneRole");
    expect(grant).toContain(
      "              - !If\n                - EnableStaticBuilds\n                - Sid: ManageEnvStaticBuilds\n",
    );
    expect(grant).toContain("                - !Ref AWS::NoValue\n");
    const statement = grant.slice(grant.indexOf("Sid: ManageEnvStaticBuilds"), grant.indexOf("Sid: CreateAppRolesOnlyWithBoundary"));
    expect(statement).toContain("                    - codebuild:StartBuild\n                    - codebuild:StopBuild\n                    - codebuild:BatchGetBuilds\n");
    // By name, not !GetAtt (dataplane-roles.test.ts: a reference makes every buildspec change an IAM change).
    expect(statement).toContain(
      '                  Resource: !Sub "arn:aws:codebuild:${AWS::Region}:${AWS::AccountId}:project/easier-${EnvId}-static-builder"\n',
    );
    // The app builder's statement is untouched (apart from naming its project the same way).
    expect(grant).toContain(
      '                Resource: !Sub "arn:aws:codebuild:${AWS::Region}:${AWS::AccountId}:project/easier-${EnvId}-builder"\n',
    );
  });

  /**
   * The role's policy statements as CloudFormation resolves them for a `StaticBuildS3Access` value (the template's own
   * `!If` on StaticBuildRoleHasS3 evaluated: the YAML parser keeps an `!If` as [condition, then, else]).
   */
  const statements = (access: "role" | "presigned") => {
    const doc = Bun.YAML.parse(dataPlane) as {
      Conditions: Record<string, unknown>;
      Resources: Record<string, { Properties: { Policies: Array<{ PolicyDocument: { Statement: unknown[] } }> } }>;
    };
    expect(doc.Conditions["StaticBuildRoleHasS3"]).toEqual(["StaticBuildS3Access", "role"]);
    const policy = doc.Resources["StaticBuildServiceRole"]!.Properties.Policies[0]!.PolicyDocument.Statement;
    return policy.flatMap((entry) => {
      if (!Array.isArray(entry)) return [entry as Record<string, unknown>];
      expect(entry[0]).toBe("StaticBuildRoleHasS3");
      const chosen = access === "role" ? entry[1] : entry[2];
      return chosen === "AWS::NoValue" ? [] : [chosen as Record<string, unknown>];
    });
  };
  const actionsOf = (list: Array<Record<string, unknown>>) => list.flatMap((st) => st["Action"] as string[]).sort();

  test("StaticBuildS3Access: `role` is the default (a CI deploy changes no IAM), `presigned` is chosen by an admin change set", () => {
    expect(dataPlane).toContain('  StaticBuildS3Access:\n    Type: String\n    Default: role\n    AllowedValues: ["role", "presigned"]\n');
    expect(dataPlane).toContain('  StaticBuildRoleHasS3: !Equals [!Ref StaticBuildS3Access, "role"]\n');
    // Only the two S3/KMS statements follow the condition: the role, its trust and its log statement are the same in both.
    expect(resource(dataPlane, "StaticBuildServiceRole").match(/StaticBuildRoleHasS3/g)).toHaveLength(2);
    expect(dataPlane.match(/StaticBuildRoleHasS3/g)).toHaveLength(3); // the condition and the two statements
  });

  test("by default the builder's role reads and writes only the staging prefix of static builds (today's policy, unchanged)", () => {
    const list = statements("role");
    expect(list).toHaveLength(3);
    expect(list[0]).toEqual({
      Effect: "Allow",
      Action: ["s3:GetObject", "s3:PutObject"],
      Resource: "${DataBucket.Arn}/_staging/static-builds/*",
    });
    expect(list[1]).toEqual({
      Effect: "Allow",
      Action: ["kms:Decrypt", "kms:GenerateDataKey"],
      Resource: "EnvKmsKey.Arn",
      Condition: { StringEquals: { "kms:ViaService": "s3.${AWS::Region}.amazonaws.com" } },
    });
    // Everything it may do: its own prefix, KMS through S3, its own log streams.
    expect(actionsOf(list)).toEqual(["kms:Decrypt", "kms:GenerateDataKey", "logs:CreateLogStream", "logs:PutLogEvents", "s3:GetObject", "s3:PutObject"]);
    const text = role();
    expect(text).not.toContain("ListBucket");
    expect(text).not.toContain("AppsEcrRepository");
    expect(text).not.toContain('Resource: "*"');
    // Not under the server builder's prefix: it can't read their sources.
    expect(text).not.toContain("_staging/builds");
  });

  test("with StaticBuildS3Access=presigned the role has no S3 or KMS statement: only its own log streams", () => {
    const list = statements("presigned");
    expect(list).toHaveLength(1);
    expect(actionsOf(list)).toEqual(["logs:CreateLogStream", "logs:PutLogEvents"]);
    // Its log permissions cover its own streams only (`static/…`), not the server builder's in the same group.
    expect(list[0]!["Resource"]).toBe("arn:aws:logs:${AWS::Region}:${AWS::AccountId}:log-group:${BuildsLogGroup}:log-stream:static/*");
    expect(JSON.stringify(list)).not.toMatch(/s3:|kms:|DataBucket|EnvKmsKey/);
    // Same for the logs statement in both modes.
    expect(statements("role").at(-1)).toEqual(list[0]);
    expect(role()).not.toContain("BuildsLogGroup.Arn");
  });

  test("the builder project has no Docker, no secrets and no network to the VPC, and its own log lines are the build's", () => {
    const text = project();
    expect(text).toContain("      PrivilegedMode: false\n");
    expect(text).not.toContain("PrivilegedMode: true");
    expect(text).not.toContain("VpcConfig");
    expect(text).not.toContain("SECRETS_MANAGER");
    expect(text).not.toContain("PARAMETER_STORE");
    // Only these environment variables (StartBuild adds APP_ID, RELEASE_ID and the two keys).
    const names = [...text.matchAll(/- Name: ([A-Z_]+)\n\s+Value:/g)].map((m) => m[1]);
    expect(names).toEqual(["DATA_BUCKET", "CI"]);
    expect(text).toContain('      Name: !Sub "easier-${EnvId}-static-builder"\n');
    expect(text).toContain("          GroupName: !Ref BuildsLogGroup\n");
    expect(text).toContain("      ServiceRole: !GetAtt StaticBuildServiceRole.Arn\n");
    // The timeout is what the control plane reserves per build (BUILD_RESERVATION_MINUTES), and builds are capped.
    expect(text).toContain("      TimeoutInMinutes: 10\n");
    // A build that can't start (the project's concurrency is used up) is dropped after 15 minutes, not CodeBuild's 8 hours.
    expect(text).toContain("      QueuedTimeoutInMinutes: 15\n");
    expect(text).toContain("      ConcurrentBuildLimit: !Ref StaticBuildConcurrency\n");
    expect(text).toContain("          StreamName: static\n");
    expect(dataPlane).toContain("  StaticBuildConcurrency:\n    Type: Number\n    Default: 5\n");
  });

  test("the presigned URLs' expiry is tied to the project's queue and run timeouts", () => {
    // The control plane's URLs (STATIC_BUILD_URL_EXPIRY_SECONDS) must outlast a build that waits its whole queue time and
    // then runs its whole timeout: change either number in the template and this fails until the constants follow.
    const properties = (Bun.YAML.parse(dataPlane) as {
      Resources: { StaticBuilderProject: { Properties: { QueuedTimeoutInMinutes: number; TimeoutInMinutes: number } } };
    }).Resources.StaticBuilderProject.Properties;
    expect(properties.QueuedTimeoutInMinutes).toBe(STATIC_BUILD_QUEUE_MINUTES);
    expect(properties.TimeoutInMinutes).toBe(STATIC_BUILD_RUN_MINUTES);
    expect(STATIC_BUILD_URL_EXPIRY_SECONDS).toBeGreaterThan((properties.QueuedTimeoutInMinutes + properties.TimeoutInMinutes) * 60);
  });

  test("the buildspec installs by lockfile, builds with NODE_ENV=production, and uploads only a successful build's output", () => {
    const spec = buildSpec();
    expect(spec).not.toContain("docker");
    for (const lock of ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"]) expect(spec).toContain(lock);
    expect(spec).toContain("bun) bun install ;;");
    expect(spec).toContain("npm) npm ci ;;");
    for (const pm of ["bun", "pnpm", "yarn", "npm"]) expect(spec).toContain(`${pm}) NODE_ENV=production ${pm} run build ;;`);
    // NODE_ENV only for the build: the install keeps the dev dependencies the build needs.
    expect(spec.match(/NODE_ENV/g)).toHaveLength(4);
    // The same output folders as the in-process build, the first with an index.html.
    expect(spec).toContain("for d in dist build out .output/public public; do");
    // A folder named by easier.toml's [static] output (OUTPUT_DIR) wins, and can't leave the project.
    expect(spec).toContain('if [ -n "${OUTPUT_DIR:-}" ]; then');
    // Any `..` (the control plane's staticOutputDir refuses the same: one rule on both sides).
    expect(spec).toContain("/*|*..*) echo");
    // The comments say what the in-container hardening is worth: nothing against the site's own code.
    expect(buildSpecWithComments()).toContain("defence in depth only");
    expect(spec).toContain('if [ -f "$d/index.html" ]; then');
    // The site's scripts don't see the project's AWS credentials.
    expect(spec).toContain("unset AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_CREDENTIALS_FULL_URI");
    expect(spec).toContain("AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN");
    // Links aren't archived; the archive is written only after a build that didn't fail.
    expect(spec).toContain("if not os.path.islink(path):");
    expect(spec).toContain("              on-failure: ABORT\n");
    // A source that can't be fetched or unzipped aborts too: post_build never runs against a missing output.zip.
    const phases = (Bun.YAML.parse(spec.slice("BuildSpec: |\n".length).replace(/^ {10}/gm, "").replace(/\n {6}Tags:[\s\S]*$/, "")) as {
      phases: Record<string, Record<string, unknown>>;
    }).phases;
    expect(phases["pre_build"]).toMatchObject({ "on-failure": "ABORT" });
    expect(phases["build"]).toMatchObject({ "on-failure": "ABORT" });
    const post = spec.slice(spec.indexOf("post_build:"));
    // Presigned (the control plane gave URLs) or, during the rollout, the role's own access.
    expect(post).toContain('aws s3 cp /tmp/output.zip "s3://${DATA_BUCKET}/${OUTPUT_S3_KEY}"');
    expect(post).toContain('if [ -n "${OUTPUT_UPLOAD_URL:-}" ]; then');
    expect(spec.indexOf("OUTPUT_S3_KEY")).toBeGreaterThan(spec.indexOf("post_build:"));
    expect(spec).toContain('aws s3 cp "s3://${DATA_BUCKET}/${SOURCE_S3_KEY}" /tmp/source.zip');
    expect(spec).toContain('if [ -n "${SOURCE_URL:-}" ]; then');
  });

  test("the site's own scripts don't get the presigned URLs, and the buildspec never prints them", () => {
    const spec = buildSpec();
    // Unset with the credentials, as defence in depth (the code is root in the container and could read /proc).
    expect(spec).toContain("AWS_SESSION_TOKEN SOURCE_URL OUTPUT_UPLOAD_URL OUTPUT_UPLOAD_FIELDS");
    // curl's errors (-f, no -v, never --fail-with-body: its body echoes a signature mismatch's canonical request) don't
    // name the URL; nothing echoes it; the form goes in on stdin, not on a command line.
    expect(spec).toContain('curl -fsS --retry 2 -o /tmp/source.zip "$SOURCE_URL"');
    expect(spec).toContain("| curl -fsS -K - -o /dev/null");
    expect(spec).not.toMatch(/echo[^\n]*(SOURCE_URL|OUTPUT_UPLOAD)/);
    expect(spec).not.toMatch(/curl[^\n]*(-v\b|--verbose|--fail-with-body|--trace)/);
    expect(spec).not.toContain("set -x");
    expect(spec).not.toContain("set -o xtrace");
  });

  describe("the buildspec's transfer commands, run for real against a local S3 stand-in", () => {
    const parsed = () => {
      const text = project();
      const raw = text.slice(text.indexOf("BuildSpec: |\n") + "BuildSpec: |\n".length, text.indexOf("      Tags:"));
      return Bun.YAML.parse(raw.replace(/^ {10}/gm, "")) as { phases: Record<string, { commands: string[] }> };
    };
    const download = () => parsed().phases["pre_build"]!.commands.find((c) => c.includes("SOURCE_URL"))!;
    const upload = () => parsed().phases["post_build"]!.commands.find((c) => c.includes("OUTPUT_UPLOAD_URL"))!;
    const SECRET = "SECRETSIG123";

    /** Runs a buildspec command with /tmp pointed at a scratch folder; `aws` is a stub that records its arguments. */
    async function run(command: string, dir: string, env: Record<string, string>) {
      const bin = join(dir, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "aws"), `#!/bin/sh\necho "aws $*" >> "${dir}/aws.log"\n`, { mode: 0o755 });
      const proc = Bun.spawn(["bash", "-c", command.replaceAll("/tmp/", `${dir}/`)], {
        env: { PATH: `${bin}:${process.env["PATH"]}`, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = [await new Response(proc.stdout).text(), await new Response(proc.stderr).text(), await proc.exited];
      return { output: out + err, code };
    }

    async function withServer(
      handler: (req: Request) => Response | Promise<Response>,
      body: (base: string, dir: string) => Promise<void>,
    ) {
      const dir = mkdtempSync(join(tmpdir(), "easier-buildspec-"));
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
      try {
        await body(`http://127.0.0.1:${server.port}`, dir);
      } finally {
        await server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    }

    test("the source is fetched from SOURCE_URL with curl, never printed, and no aws call is made", async () => {
      await withServer(
        (req) => (new URL(req.url).pathname === "/src/source.zip" ? new Response("ZIPBYTES") : new Response(`<Error>${SECRET}</Error>`, { status: 403 })),
        async (base, dir) => {
          const ok = await run(download(), dir, { SOURCE_URL: `${base}/src/source.zip?X-Amz-Signature=${SECRET}` });
          expect(ok.code).toBe(0);
          expect(readFileSync(join(dir, "source.zip"), "utf8")).toBe("ZIPBYTES");
          expect(ok.output).not.toContain(SECRET);
          expect(existsSync(join(dir, "aws.log"))).toBe(false);
          // A refused URL (expired, wrong key) fails the build, and neither the URL nor the body is printed.
          const refused = await run(download(), dir, { SOURCE_URL: `${base}/other.zip?X-Amz-Signature=${SECRET}` });
          expect(refused.code).not.toBe(0);
          expect(refused.output).not.toContain(SECRET);
          expect(refused.output).not.toContain("127.0.0.1");
        },
      );
    });

    test("the output is POSTed as a form with every field before the file, never printed, and no aws call is made", async () => {
      const seen: Array<{ keys: string[]; fields: Record<string, string>; file: string }> = [];
      await withServer(
        async (req) => {
          const form = await req.formData();
          const file = form.get("file") as File;
          seen.push({
            keys: [...form.keys()],
            fields: Object.fromEntries([...form].filter(([k]) => k !== "file").map(([k, v]) => [k, String(v)])),
            file: await file.text(),
          });
          return String(form.get("X-Amz-Signature")) === SECRET ? new Response(null, { status: 204 }) : new Response(SECRET, { status: 403 });
        },
        async (base, dir) => {
          writeFileSync(join(dir, "output.zip"), "PK-output-archive");
          const fields = { key: "_staging/static-builds/a/b/output.zip", Policy: "eyJleHBpcmF0aW9uIjoi==", "X-Amz-Signature": SECRET, odd: 'a"b\\c', "@name": "<x;type=y" };
          const env = { OUTPUT_UPLOAD_URL: `${base}/`, OUTPUT_UPLOAD_FIELDS: JSON.stringify(fields), OUTPUT_S3_KEY: "k", DATA_BUCKET: "b" };
          const ok = await run(upload(), dir, env);
          expect(ok.code).toBe(0);
          expect(ok.output).not.toContain(SECRET);
          expect(ok.output).not.toContain("127.0.0.1");
          expect(existsSync(join(dir, "aws.log"))).toBe(false);
          expect(seen).toHaveLength(1);
          expect(seen[0]!.keys.at(-1)).toBe("file"); // S3 ignores everything after the file field
          expect(seen[0]!.fields).toEqual(fields); // values arrive literally: quotes, backslashes, `@`, `<`
          expect(seen[0]!.file).toBe("PK-output-archive");
          // The policy refusing it (expired, too large, other key) fails the build without echoing the response.
          const refused = await run(upload(), dir, { ...env, OUTPUT_UPLOAD_FIELDS: JSON.stringify({ ...fields, "X-Amz-Signature": "bad" }) });
          expect(refused.code).not.toBe(0);
          expect(refused.output).not.toContain(SECRET);
        },
      );
    });

    test("an output over 50 MB is refused before the upload", async () => {
      await withServer(
        () => new Response(null, { status: 204 }),
        async (base, dir) => {
          const big = join(dir, "output.zip");
          writeFileSync(big, Buffer.alloc(50 * 1024 * 1024 + 1));
          const result = await run(upload(), dir, { OUTPUT_UPLOAD_URL: `${base}/`, OUTPUT_UPLOAD_FIELDS: "{}" });
          expect(result.code).not.toBe(0);
          expect(result.output).toContain("larger than 50 MB");
        },
      );
    });

    test("without the URLs (a control plane from before presigning) it falls back to the role's aws s3 cp", async () => {
      const dir = mkdtempSync(join(tmpdir(), "easier-buildspec-"));
      try {
        writeFileSync(join(dir, "output.zip"), "PK");
        const env = { DATA_BUCKET: "the-bucket", SOURCE_S3_KEY: "k/source.zip", OUTPUT_S3_KEY: "k/output.zip" };
        expect((await run(download(), dir, env)).code).toBe(0);
        expect((await run(upload(), dir, env)).code).toBe(0);
        expect(readFileSync(join(dir, "aws.log"), "utf8").trim().split("\n")).toEqual([
          `aws s3 cp s3://the-bucket/k/source.zip ${dir}/source.zip --only-show-errors`,
          `aws s3 cp ${dir}/output.zip s3://the-bucket/k/output.zip --only-show-errors`,
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test("the buildspec is valid YAML whose every command is valid shell, and its archiver is valid Python", () => {
    const text = project();
    const raw = text.slice(text.indexOf("BuildSpec: |\n") + "BuildSpec: |\n".length, text.indexOf("      Tags:"));
    const spec = Bun.YAML.parse(raw.replace(/^ {10}/gm, "")) as {
      version: number | string;
      phases: Record<string, { commands: string[]; "on-failure"?: string }>;
    };
    expect(Object.keys(spec.phases)).toEqual(["install", "pre_build", "build", "post_build"]);
    for (const phase of Object.values(spec.phases)) {
      for (const command of phase.commands) {
        const check = Bun.spawnSync(["bash", "-n"], { stdin: new TextEncoder().encode(command) });
        expect({ command: command.slice(0, 60), ok: check.exitCode === 0, err: check.stderr.toString() }).toEqual({
          command: command.slice(0, 60),
          ok: true,
          err: "",
        });
      }
    }
    // The archiver: the python between the heredoc markers compiles.
    const archiver = spec.phases["build"]!.commands.find((c) => c.includes("python3 -"))!;
    const py = archiver.slice(archiver.indexOf("<<'PY'\n") + "<<'PY'\n".length, archiver.lastIndexOf("PY"));
    const compiled = Bun.spawnSync(["python3", "-c", "import sys; compile(sys.stdin.read(), 'archiver', 'exec')"], {
      stdin: new TextEncoder().encode(py),
    });
    expect(compiled.exitCode).toBe(0);
  });

  test("the control-plane template: off by default, and only with the Lambda runtime does the task get the project", () => {
    expect(template).toContain('  StaticBuilds:\n    Type: String\n    Default: disabled\n    AllowedValues: ["disabled", "enabled"]\n');
    expect(template).toContain("  EnableStaticBuilds: !And\n    - !Condition EnableLambdaRuntime\n    - !Equals [!Ref StaticBuilds, \"enabled\"]\n");
    expect(template).toContain(
      '            - !If\n              - EnableStaticBuilds\n              - Name: EASIER_STATIC_BUILD_PROJECT\n                Value: !Sub "easier-${EnvId}-static-builder"\n              - !Ref AWS::NoValue\n',
    );
    // The name the data plane gives its project.
    expect(dataPlane).toContain('      Name: !Sub "easier-${EnvId}-static-builder"\n');
    expect(block(template, "StaticBuildsNeedLambdaRuntime")).toContain('Assert: !Equals [!Ref DynamicRuntime, "lambda"]');
    // Only the data plane's parameter creates anything: this stack adds no IAM for it.
    expect(template).not.toContain("EasierStaticBuildRole");
  });

  test("the control-plane template: who is built is an allowlist, empty (nobody) by default, set only with static builds", () => {
    expect(template).toContain('  StaticBuildsAllowlist:\n    Type: String\n    Default: ""\n');
    expect(template).toContain(
      "  EnableStaticBuildsAllowlist: !And\n    - !Condition EnableStaticBuilds\n    - !Not [!Equals [!Ref StaticBuildsAllowlist, \"\"]]\n",
    );
    expect(template).toContain(
      "            - !If\n              - EnableStaticBuildsAllowlist\n              - Name: EASIER_STATIC_BUILD_ALLOWLIST\n                Value: !Ref StaticBuildsAllowlist\n              - !Ref AWS::NoValue\n",
    );
    // Enabling builds without an allowlist is valid: it builds for nobody (unlike the Lambda runtime's, which needs one).
    expect(template).not.toContain("StaticBuildsNeedAllowlist");
  });
});

describe("data retention: purging deleted apps' AWS resources (docs/operations/data-retention.md)", () => {
  type Statement = {
    Sid: string;
    Effect: string;
    Action: string | string[];
    Resource: string | string[];
    Condition?: Record<string, Record<string, unknown>>;
  };
  const policy = () => {
    const doc = Bun.YAML.parse(dataPlane) as {
      Resources: Record<string, { Condition?: string; Properties: { PolicyDocument: { Statement: Statement[] } } }>;
    };
    return doc.Resources["AppDataPurgePolicy"]!;
  };
  const actions = (st: Statement) => ([] as string[]).concat(st.Action);
  const resources = (st: Statement) => ([] as string[]).concat(st.Resource);

  // A CI change set leaves new parameters out: their defaults must change nothing (no IAM change CI can't make).
  test("off by default in both stacks: nothing is created, the role's properties are today's, the task has no variable", () => {
    for (const text of [dataPlane, template]) {
      expect(text).toContain('  AppDataPurge:\n    Type: String\n    Default: disabled\n');
    }
    expect(dataPlane).toContain('  EnableAppDataPurge: !Equals [!Ref AppDataPurge, "enabled"]\n');
    expect(policy().Condition).toBe("EnableAppDataPurge");
    // Disabled, the property resolves to nothing: the role is as it was.
    expect(resource(dataPlane, "ControlPlaneRole")).toContain(
      "      ManagedPolicyArns: !If\n        - EnableAppDataPurge\n        - [!Ref AppDataPurgePolicy]\n        - !Ref AWS::NoValue\n",
    );
    expect(template).toContain(
      '            - !If\n              - EnableAppDataPurge\n              - Name: EASIER_APP_PURGE\n                Value: "enabled"\n              - !Ref AWS::NoValue\n',
    );
    // The purge's deletes are the environment role's: this stack's task role gets no new permission for it.
    expect(resource(template, "CpTaskRole")).not.toMatch(/DeleteFunction|DeleteRole|DeleteLogGroup|DeleteAccessPoint|BatchDeleteImage|AppDataPurge/);
  });

  test("the role may delete only this environment's app resources, by name or by the tags the control plane puts on them", () => {
    const statements = policy().Properties.PolicyDocument.Statement;
    expect(statements.map((st) => st.Sid)).toEqual([
      "PurgeAppFunctions",
      "PurgeAppRoles",
      "PurgeAppLogGroups",
      "PurgeAppServices",
      "PurgeAppTaskDefinitions",
      "PurgeAppTaskDefinitionsUnscoped",
      "RunAppWipeTasks",
      "TagAppWipeTasksOnCreate",
      "PurgeAppAccessPoints",
      "PurgeAppDiscoveryServices",
      "TagAppDiscoveryServicesWithEnv",
      "DenyPurgeOfOtherEnvironments",
      "PurgeAppImages",
    ]);
    // Everything allows, but the one statement that refuses another environment's access points and services.
    expect(statements.filter((st) => st.Effect !== "Allow").map((st) => st.Sid)).toEqual(["DenyPurgeOfOtherEnvironments"]);
    expect(statements.filter((st) => st.Effect === "Allow").flatMap(actions).sort()).toEqual([
      "ecr:BatchDeleteImage",
      "ecr:ListImages",
      "ecs:DeleteService",
      "ecs:DeleteTaskDefinitions",
      "ecs:DeregisterTaskDefinition",
      "ecs:ListTaskDefinitions",
      "ecs:RunTask",
      "ecs:TagResource",
      "elasticfilesystem:DeleteAccessPoint",
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
      "lambda:DeleteFunction",
      "logs:DeleteLogGroup",
      "servicediscovery:DeleteService",
      "servicediscovery:TagResource",
    ]);
    const by = (sid: string) => statements.find((st) => st.Sid === sid)!;
    // Never "*" as a resource and never a wildcard action; names carry the environment id. Exactly two actions have no
    // resource-level permissions in IAM (AWS Service Authorization Reference, Amazon ECS: no resource types, no condition
    // keys), so a task-definition ARN would never match and "*" is the only resource that works for them. Cloud Map's
    // TagResource also has no resource type (it is limited by its tag conditions instead).
    const UNSCOPED = new Set(["ecs:DeregisterTaskDefinition", "ecs:ListTaskDefinitions", "servicediscovery:TagResource"]);
    for (const st of statements) {
      for (const action of actions(st)) expect(action).not.toContain("*");
      if (actions(st).some((a) => UNSCOPED.has(a))) {
        expect(actions(st).every((a) => UNSCOPED.has(a))).toBe(true);
        expect(resources(st)).toEqual(["*"]);
      } else {
        expect(resources(st)).not.toContain("*");
      }
    }
    expect(actions(by("PurgeAppTaskDefinitionsUnscoped")).sort()).toEqual(["ecs:DeregisterTaskDefinition", "ecs:ListTaskDefinitions"]);
    // DeleteTaskDefinitions does support the task-definition resource: scoped to this environment's apps.
    expect(actions(by("PurgeAppTaskDefinitions"))).toEqual(["ecs:DeleteTaskDefinitions"]);
    expect(resources(by("PurgeAppTaskDefinitions"))).toEqual(["arn:aws:ecs:${AWS::Region}:${AWS::AccountId}:task-definition/easier-${EnvId}-app-*:*"]);
    for (const sid of ["PurgeAppFunctions", "PurgeAppRoles", "PurgeAppLogGroups", "PurgeAppServices", "PurgeAppTaskDefinitions", "RunAppWipeTasks", "TagAppWipeTasksOnCreate"]) {
      for (const r of resources(by(sid))) expect(r).toContain("${EnvId}");
    }
    expect(resources(by("PurgeAppFunctions"))).toEqual(["arn:aws:lambda:${AWS::Region}:${AWS::AccountId}:function:easier-${EnvId}-app-*"]);
    // Roles: only those the control plane made (tagged), and only app roles by name.
    expect(by("PurgeAppRoles").Condition).toEqual({ StringEquals: { "aws:ResourceTag/easier:managed": "true" } });
    expect(resources(by("PurgeAppRoles"))).toEqual(["arn:aws:iam::${AWS::AccountId}:role/easier-${EnvId}-app-*"]);
    // Access points and discovery services have no name to scope by: only ones tagged with an app ...
    for (const sid of ["PurgeAppAccessPoints", "PurgeAppDiscoveryServices"]) {
      expect(by(sid).Condition).toEqual({ Null: { "aws:ResourceTag/easier-app-id": "false" } });
    }
    // ... and never one tagged for another environment (neither action has a name, parent or namespace key to scope by).
    const deny = by("DenyPurgeOfOtherEnvironments");
    expect(actions(deny).sort()).toEqual(["elasticfilesystem:DeleteAccessPoint", "servicediscovery:DeleteService"]);
    expect(resources(deny)).toEqual([
      "arn:aws:elasticfilesystem:${AWS::Region}:${AWS::AccountId}:access-point/*",
      "arn:aws:servicediscovery:${AWS::Region}:${AWS::AccountId}:service/*",
    ]);
    expect(deny.Condition).toEqual({
      Null: { "aws:ResourceTag/easier:env": "false" },
      StringNotEquals: { "aws:ResourceTag/easier:env": "EnvId" },
    });
    // New Cloud Map services get that tag (the role's own policy allows only its two keys: this adds the third, here).
    expect(by("TagAppDiscoveryServicesWithEnv").Condition).toEqual({
      Null: { "aws:RequestTag/easier-app-id": "false" },
      StringEquals: { "aws:RequestTag/easier:env": "EnvId" },
      "ForAllValues:StringEquals": { "aws:TagKeys": ["easier-app-id", "easier:managed", "easier:env"] },
    });
    expect(resource(dataPlane, "ControlPlaneRole")).toContain("aws:TagKeys: [easier-app-id, \"easier:managed\"]\n");
    // Only the wipe task definitions can be run, in the environment's cluster; its task is tagged only as RunTask creates it.
    expect(resources(by("RunAppWipeTasks"))).toEqual(["arn:aws:ecs:${AWS::Region}:${AWS::AccountId}:task-definition/easier-${EnvId}-app-*-wipe:*"]);
    expect(by("RunAppWipeTasks").Condition).toEqual({ ArnEquals: { "ecs:cluster": "EnvEcsCluster.Arn" } });
    expect(by("TagAppWipeTasksOnCreate").Condition).toEqual({ StringEquals: { "ecs:CreateAction": "RunTask" } });
    expect(by("PurgeAppServices").Condition).toEqual({ ArnEquals: { "ecs:cluster": "EnvEcsCluster.Arn" } });
    // Deleting by tag and finding the app's orphaned tags (ListImages): both on the apps repository only.
    expect(actions(by("PurgeAppImages")).sort()).toEqual(["ecr:BatchDeleteImage", "ecr:ListImages"]);
    expect(resources(by("PurgeAppImages"))).toEqual(["AppsEcrRepository.Arn"]);
    // The purge checks a Cloud Map service's namespace (GetService) before deleting it: the role already may read the
    // app services it made (no new statement), and that read is scoped to tagged services like the delete.
    const role = resource(dataPlane, "ControlPlaneRole");
    expect(role).toContain("Sid: ReadAppDiscoveryServices");
    expect(role).toMatch(/- servicediscovery:GetService\n/);
    // Not in the role's own inline policy (which shares 10,240 characters with the rest): a policy of its own.
    expect(resource(dataPlane, "ControlPlaneRole")).not.toContain("DeleteFunction");
  });

  test("audit retention has an off switch in the stack: a Number parameter, default a year, 0 = off, no IAM", () => {
    expect(template).toContain("  AuditRetentionDays:\n    Type: Number\n    Default: 365\n    MinValue: 0\n");
    expect(template).toContain("            - Name: EASIER_AUDIT_RETENTION_DAYS\n              Value: !Ref AuditRetentionDays\n");
    // Nothing of it in the IAM the task has (CI applies parameter-only change sets).
    expect(resource(template, "CpTaskRole")).not.toContain("AuditRetention");
  });

  test("the wipe task's family is what the control plane registers (app-purge.ts), within the role's existing task-definition scope", () => {
    const grant = resource(dataPlane, "ControlPlaneRole");
    // RegisterAppTaskDefinitions: easier-<env>-app-*:* covers `easier-<env>-app-<id>-wipe`, tagged and small.
    expect(grant).toContain('Resource: !Sub "arn:aws:ecs:${AWS::Region}:${AWS::AccountId}:task-definition/easier-${EnvId}-app-*:*"');
    expect(grant).toContain("                    aws:RequestTag/easier-app-id: \"false\"\n");
  });
});

describe("the CI service role can read what the control-plane template's !GetAtt resolves (docs/operations/crons.md)", () => {
  // A CI change set that touches CpTaskDefinition resolves !GetAtt CronRunsQueue.Arn etc.; without the reads it fails
  // with "not authorized to perform: sqs:getqueueattributes" once an admin has enabled the cron scheduler.
  test("the cron queues, the schedule group and the scheduler role", () => {
    const cfn = resource(ops, "CfnServiceRole");
    for (const [name, arn] of [
      ["CronRunsQueue", '"arn:aws:sqs:${AWS::Region}:${AWS::AccountId}:easier-${EnvId}-cron-runs"'],
      ["CronRunsDeadLetterQueue", '"arn:aws:sqs:${AWS::Region}:${AWS::AccountId}:easier-${EnvId}-cron-runs-dlq"'],
      ["CronScheduleGroup", '"arn:aws:scheduler:${AWS::Region}:${AWS::AccountId}:schedule-group/easier-${EnvId}-crons"'],
      ["CronSchedulerRole", '"arn:aws:iam::${AWS::AccountId}:role/EasierCronSchedulerRole-${EnvId}"'],
    ] as const) {
      expect(template).toContain(`!GetAtt ${name}.Arn`);
      expect(cfn).toContain(arn);
    }
    for (const action of ["sqs:GetQueueAttributes", "scheduler:GetScheduleGroup", "iam:GetRole"]) {
      expect(cfn).toContain(`- ${action}\n`);
    }
    // Reads only: the CI role never changes these (an admin change set does).
    expect(cfn).not.toMatch(/- (sqs|scheduler):(?!Get|List)/);
  });

  test("the data-retention purge policy, once AppDataPurge attaches it to ControlPlaneRole", () => {
    expect(resource(ops, "CfnServiceRole")).toContain(
      '"arn:aws:iam::${AWS::AccountId}:policy/EasierControlPlaneAppDataPurge-${EnvId}"',
    );
  });
});
