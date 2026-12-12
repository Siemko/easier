import { describe, expect, test } from "bun:test";
import { METRICS_NAMESPACE, STUCK_WAKE_AFTER_MS, stuckWakesLine, wakeMetricLine } from "./wake-metrics.ts";

const NOW = 1_800_000_000_000;

describe("wake metrics (CloudWatch EMF)", () => {
  test("a completed wake: WakeDurationSeconds, dimension Environment only, the app id a plain field", () => {
    const line = wakeMetricLine("hosted-dev", "app_1", { kind: "woke", durationMs: 181_500, trigger: "request" }, NOW);
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({
      _aws: {
        Timestamp: NOW,
        CloudWatchMetrics: [
          {
            Namespace: "Easier/ControlPlane",
            Dimensions: [["Environment"]],
            Metrics: [{ Name: "WakeDurationSeconds", Unit: "Seconds" }],
          },
        ],
      },
      Environment: "hosted-dev",
      WakeDurationSeconds: 181.5,
      event: "app.woke",
      app_id: "app_1",
      trigger: "request",
    });
  });

  test("a failed wake: WakeFailed = 1", () => {
    expect(JSON.parse(wakeMetricLine("hosted-dev", "app_1", { kind: "failed", failures: 2 }, NOW))).toEqual({
      _aws: {
        Timestamp: NOW,
        CloudWatchMetrics: [
          { Namespace: "Easier/ControlPlane", Dimensions: [["Environment"]], Metrics: [{ Name: "WakeFailed", Unit: "Count" }] },
        ],
      },
      Environment: "hosted-dev",
      WakeFailed: 1,
      event: "app.wake_failed",
      app_id: "app_1",
      failures: 2,
    });
  });

  test("the stuck-wakes gauge: the count (0 included), at most 20 ids listed", () => {
    expect(JSON.parse(stuckWakesLine("hosted-dev", [], NOW))).toEqual({
      _aws: {
        Timestamp: NOW,
        CloudWatchMetrics: [
          { Namespace: "Easier/ControlPlane", Dimensions: [["Environment"]], Metrics: [{ Name: "StuckWakes", Unit: "Count" }] },
        ],
      },
      Environment: "hosted-dev",
      StuckWakes: 0,
      event: "stuck_wakes",
      app_ids: [],
    });
    const ids = Array.from({ length: 25 }, (_, i) => `app_${i}`);
    const line = JSON.parse(stuckWakesLine("hosted-dev", ids, NOW));
    expect([line.StuckWakes, line.app_ids]).toEqual([25, ids.slice(0, 20)]);
    expect(STUCK_WAKE_AFTER_MS).toBe(15 * 60_000);
  });

  test("the ops stack's wake alarms read these metrics: >= 1 failure, a wake over 180 s, >= 1 stuck wake twice; never on missing data", async () => {
    const template = await Bun.file(new URL("../../../infra/ops/easier-ops.yaml", import.meta.url)).text();
    const block = (name: string) => {
      const start = template.indexOf(`\n  ${name}:\n`);
      expect(start).toBeGreaterThan(-1);
      return template.slice(start, template.indexOf("\n\n", start));
    };
    expect(template).toContain("  WakeFailedThreshold:\n    Type: Number\n    Default: 1\n");
    expect(template).toContain("  SlowWakeSeconds:\n    Type: Number\n    Default: 180\n");
    expect(template).toContain("  StuckWakeThreshold:\n    Type: Number\n    Default: 1\n");
    for (const [name, alarm, metric, stat, threshold, operator, periods] of [
      ["WakeFailedAlarm", "wake-failed", "WakeFailed", "Sum", "WakeFailedThreshold", "GreaterThanOrEqualToThreshold", 1],
      ["SlowWakeAlarm", "slow-wake", "WakeDurationSeconds", "Maximum", "SlowWakeSeconds", "GreaterThanThreshold", 1],
      ["StuckWakeAlarm", "stuck-wake", "StuckWakes", "Maximum", "StuckWakeThreshold", "GreaterThanOrEqualToThreshold", 2],
    ] as const) {
      const text = block(name);
      expect(text.includes("DatapointsToAlarm")).toBe(periods > 1);
      for (const line of [
        "    Type: AWS::CloudWatch::Alarm",
        // Inside the alerts topic policy's easier-<env>-* alarm condition.
        `      AlarmName: !Sub "easier-\${EnvId}-${alarm}"`,
        `      Namespace: ${METRICS_NAMESPACE}`,
        `      MetricName: ${metric}`,
        "      Dimensions:\n        - Name: Environment\n          Value: !Ref EnvId",
        `      Statistic: ${stat}`,
        "      Period: 300",
        `      EvaluationPeriods: ${periods}`,
        ...(periods > 1 ? [`      DatapointsToAlarm: ${periods}`] : []),
        `      Threshold: !Ref ${threshold}`,
        `      ComparisonOperator: ${operator}`,
        "      TreatMissingData: notBreaching",
        "      AlarmActions: [!Ref AlertsTopic]",
        "      OKActions: [!Ref AlertsTopic]",
      ]) {
        expect(text).toContain(line);
      }
    }
  });
});
