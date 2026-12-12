import { describe, expect, test } from "bun:test";

const template = await Bun.file(new URL("../../infra/ops/easier-ops.yaml", import.meta.url)).text();

/** A top-level resource's or parameter's text (up to the next blank line). */
function block(name: string): string {
  const start = template.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(-1);
  return template.slice(start, template.indexOf("\n\n", start));
}

describe("ops stack template", () => {
  // ops-stack.sh deploys it inline (--template-body), which CloudFormation caps at 51,200 bytes.
  test("fits CloudFormation's inline template limit", () => {
    expect(new TextEncoder().encode(template).byteLength).toBeLessThan(51_200);
  });

  test("the monthly budget alerts the alerts topic at 80% and 100% actual and 100% forecast", () => {
    expect(block("MonthlyBudgetUsd")).toContain("    Type: Number\n    Default: 250\n    MinValue: 0\n");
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
});
