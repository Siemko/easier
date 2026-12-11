import { describe, expect, test } from "bun:test";
import { decide, type Run } from "./smoke-alert.ts";

const T0 = Date.parse("2026-12-10T12:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const run = (id: number, startMin: number, endMin: number | null, conclusion = ""): Run => ({
  databaseId: id,
  status: endMin === null ? "in_progress" : "completed",
  conclusion,
  startedAt: at(startMin),
  updatedAt: at(endMin ?? startMin),
});

const now = T0 + 121 * 60_000;
const current = run(9, 120, null);

describe("decide", () => {
  test("first failure alerts, the next one doesn't, recovery alerts", () => {
    const passed = [current, run(8, 90, 91, "success")];
    expect(decide({ outcome: "failure", runId: 9, now, smokeRuns: passed, deployRuns: [] }).notify).toBe("failing");
    const failed = [current, run(8, 90, 91, "failure")];
    expect(decide({ outcome: "failure", runId: 9, now, smokeRuns: failed, deployRuns: [] }).notify).toBe("");
    expect(decide({ outcome: "success", runId: 9, now, smokeRuns: failed, deployRuns: [] }).notify).toBe("recovered");
    expect(decide({ outcome: "success", runId: 9, now, smokeRuns: passed, deployRuns: [] }).notify).toBe("");
  });

  test("no history: a failure alerts", () => {
    expect(decide({ outcome: "failure", runId: 9, now, smokeRuns: [current], deployRuns: [] }).notify).toBe("failing");
  });

  test("silent while a Deploy run is in progress or waiting", () => {
    const smokeRuns = [current, run(8, 90, 91, "success")];
    for (const status of ["in_progress", "queued", "waiting"]) {
      const deploy = { ...run(1, 110, null), status };
      expect(decide({ outcome: "failure", runId: 9, now, smokeRuns, deployRuns: [deploy] })).toEqual({
        notify: "",
        why: "a Deploy run is in progress",
      });
    }
  });

  test("a Deploy run stuck 'in progress' for over 100 minutes doesn't silence alerts", () => {
    const smokeRuns = [current, run(8, 90, 91, "success")];
    const stuck = { ...run(1, 0, null), status: "waiting" }; // started 2 h before now
    expect(decide({ outcome: "failure", runId: 9, now, smokeRuns, deployRuns: [stuck] }).notify).toBe("failing");
    // its window ends 100 minutes after it started, so runs after that still count as history
    const failedAfter = [current, run(8, 105, 106, "failure")];
    expect(decide({ outcome: "failure", runId: 9, now, smokeRuns: failedAfter, deployRuns: [stuck] }).notify).toBe("");
  });

  test("silent when a Deploy run finished during this run", () => {
    const smokeRuns = [current, run(8, 90, 91, "success")];
    const deployRuns = [run(1, 100, 120.5, "success")];
    expect(decide({ outcome: "failure", runId: 9, now, smokeRuns, deployRuns }).notify).toBe("");
  });

  test("runs that overlapped a deploy don't count as the previous outcome", () => {
    // 8 failed during a deploy (not alerted); 7 passed before it: this failure is the first real one.
    const smokeRuns = [current, run(8, 90, 91, "failure"), run(7, 60, 61, "success")];
    const deployRuns = [run(1, 85, 95, "success")];
    expect(decide({ outcome: "failure", runId: 9, now, smokeRuns, deployRuns }).notify).toBe("failing");
    // and a pass now isn't a recovery from the deploy-time failure
    expect(decide({ outcome: "success", runId: 9, now, smokeRuns, deployRuns }).notify).toBe("");
  });

  test("ignores cancelled and skipped runs", () => {
    const smokeRuns = [current, run(8, 90, 91, "cancelled"), run(7, 60, 61, "failure")];
    expect(decide({ outcome: "success", runId: 9, now, smokeRuns, deployRuns: [] }).notify).toBe("recovered");
  });

  test("a skipped or cancelled smoke step never alerts", () => {
    expect(decide({ outcome: "skipped", runId: 9, now, smokeRuns: [current], deployRuns: [] }).notify).toBe("");
  });
});
