import { describe, expect, test } from "bun:test";

const template = await Bun.file(new URL("../../infra/ops/easier-ops.yaml", import.meta.url)).text();

/** A top-level resource's or parameter's text (up to the next blank line). */
function block(name: string): string {
  const start = template.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(-1);
  return template.slice(start, template.indexOf("\n\n", start));
}

describe("ops stack template", () => {
  // An inline template (--template-body) is capped at 51,200 bytes; through S3 the limit is 1 MB.
  test("ops-stack.sh deploys it through the artifact bucket, so its size isn't capped at 51,200 bytes", async () => {
    const script = await Bun.file(new URL("./ops-stack.sh", import.meta.url)).text();
    expect(script).toContain('--s3-bucket "$ARTIFACT_BUCKET" --s3-prefix templates/ops');
    expect(script).toContain('ARTIFACT_BUCKET="${ARTIFACT_BUCKET:-easier-cfn-artifacts-378529104742-euw1}"');
    expect(new TextEncoder().encode(template).byteLength).toBeLessThan(1_000_000);
  });

  test("the monthly budget alerts the alerts topic at 80% and 100% actual and 100% forecast", () => {
    expect(block("MonthlyBudgetUsd")).toContain("    Type: Number\n    Default: 300\n    MinValue: 0\n");
    expect(template).toContain('  HasBudget: !Not [!Equals [!Ref MonthlyBudgetUsd, "0"]]\n');
    const budget = block("MonthlyBudget");
    for (const line of [
      "    Type: AWS::Budgets::Budget",
      "    Condition: HasBudget",
      // Budgets checks it may publish when the notifications are created.
      "    DependsOn: AlertsTopicPolicy",
      '        BudgetName: !Sub "easier-${EnvId}-monthly"',
      "        BudgetType: COST",
      "        TimeUnit: MONTHLY",
      "        BudgetLimit:\n          Amount: !Ref MonthlyBudgetUsd\n          Unit: USD",
    ]) {
      expect(budget).toContain(line);
    }
    const notifications = [...budget.matchAll(/NotificationType: (\w+)\n.*\n\s+Threshold: (\d+)\n\s+ThresholdType: (\w+)/g)];
    expect(notifications.map(([, type, threshold, kind]) => `${type} ${threshold} ${kind}`)).toEqual([
      "ACTUAL 80 PERCENTAGE",
      "ACTUAL 100 PERCENTAGE",
      "FORECASTED 100 PERCENTAGE",
    ]);
    expect(budget.match(/ComparisonOperator: GREATER_THAN/g)).toHaveLength(3);
    expect(budget.match(/Subscribers: \[\{ SubscriptionType: SNS, Address: !Ref AlertsTopic \}\]/g)).toHaveLength(3);
  });

  test("only this budget of this account may publish to the alerts topic", () => {
    const policy = block("AlertsTopicPolicy");
    const statement = policy.slice(policy.indexOf("- Sid: Budget"));
    expect(statement).toContain("Service: budgets.amazonaws.com");
    expect(statement).toContain("Action: sns:Publish");
    expect(statement).toContain("Resource: !Ref AlertsTopic");
    expect(statement).toContain(
      'aws:SourceArn: !Sub "arn:aws:budgets::${AWS::AccountId}:budget/easier-${EnvId}-monthly"',
    );
    expect(statement).toContain("aws:SourceAccount: !Ref AWS::AccountId");
    // The SourceArn names the budget the stack creates.
    expect(block("MonthlyBudget")).toContain('BudgetName: !Sub "easier-${EnvId}-monthly"');
  });

  describe("the alerts role's trust", () => {
    const subjects = () =>
      block("GitHubAlertsRole")
        .split("\n")
        .filter((l) => l.trim().startsWith('- !Sub "${GitHubSubjectPrefix}:'))
        .map((l) => l.trim().slice('- !Sub "'.length, -1));
    const onMain = "refs/heads/${DeployBranch}";
    const wf = (name: string) => `job_workflow_ref:\${GitHubRepository}/.github/workflows/${name}@${onMain}`;

    test("accepts exactly the smoke and deploy workflows on main (no environment) and the e2e journey in its environment", () => {
      expect(subjects()).toEqual([
        `\${GitHubSubjectPrefix}:ref:${onMain}:${wf("smoke.yml")}`,
        `\${GitHubSubjectPrefix}:ref:${onMain}:${wf("deploy.yml")}`,
        `\${GitHubSubjectPrefix}:environment:e2e-journey:${wf("e2e-journey.yml")}`,
      ]);
    });

    test("the journey's subject matches its alert job: the e2e-journey environment, main, the alerts role", async () => {
      const workflow = await Bun.file(new URL("../../.github/workflows/e2e-journey.yml", import.meta.url)).text();
      const alert = workflow.slice(workflow.indexOf("\n  alert:\n"));
      expect(alert).toContain("environment: e2e-journey");
      expect(alert).toContain("id-token: write");
      expect(alert).toContain("github.ref == 'refs/heads/main'");
      expect(alert).toContain("needs.journey.result == 'failure'");
      expect(alert).toContain("role-to-assume: arn:aws:iam::378529104742:role/easier-hosted-dev-github-alerts");
      // Only the alert job may mint an OIDC token: the job that runs the journey with the tokens must not.
      expect(workflow.slice(0, workflow.indexOf("\n  alert:\n"))).not.toContain("id-token");
    });
  });
});
