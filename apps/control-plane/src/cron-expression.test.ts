import { describe, expect, test } from "bun:test";
import { isValidTimezone, parseSchedule } from "./cron-expression.ts";
import { checkCrons, cronPathError, schedulableCrons, scheduleNameFor } from "./cron-rules.ts";

function ok(schedule: string, timezone?: string) {
  const parsed = parseSchedule(schedule, timezone);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.schedule;
}

function error(schedule: string, timezone?: string): string {
  const parsed = parseSchedule(schedule, timezone);
  if (parsed.ok) throw new Error(`expected an error for ${schedule}, got ${parsed.schedule.expression}`);
  return parsed.error;
}

describe("parseSchedule", () => {
  test("Unix five-field crons become EventBridge's six fields, days of the week as names", () => {
    expect(ok("0 9 * * 1-5")).toEqual({
      expression: "cron(0 9 ? * MON,TUE,WED,THU,FRI *)",
      timezone: "UTC",
      minIntervalMinutes: 1440,
    });
    expect(ok("*/15 * * * *").expression).toBe("cron(*/15 * * * ? *)");
    expect(ok("*/15 * * * *").minIntervalMinutes).toBe(15);
    expect(ok("30 2 1 * *").expression).toBe("cron(30 2 1 * ? *)");
    // 0 and 7 are both Sunday.
    expect(ok("0 0 * * 0,7").expression).toBe("cron(0 0 ? * SUN *)");
    expect(ok("0 0 * * sun,sat").expression).toBe("cron(0 0 ? * SUN,SAT *)");
    expect(ok("0 0 * * 0-6").expression).toBe("cron(0 0 ? * * *)");
    expect(ok("0 12 * jan,jul *").expression).toBe("cron(0 12 * JAN,JUL ? *)");
  });

  test("shortcuts", () => {
    expect(ok("@hourly")).toMatchObject({ expression: "cron(0 * * * ? *)", minIntervalMinutes: 60 });
    expect(ok("@daily").expression).toBe("cron(0 0 * * ? *)");
    expect(ok("@weekly").expression).toBe("cron(0 0 ? * SUN *)");
  });

  test("EventBridge cron(...) is checked and kept (names upper-cased)", () => {
    expect(ok("cron(0 9 ? * mon *)", "Europe/Warsaw")).toEqual({
      expression: "cron(0 9 ? * MON *)",
      timezone: "Europe/Warsaw",
      minIntervalMinutes: 1440,
    });
    expect(ok("cron(0 18 L * ? *)").expression).toBe("cron(0 18 L * ? *)");
    expect(ok("cron(15 10 ? * 6L 2026-2030)").expression).toBe("cron(15 10 ? * 6L 2026-2030)");
    expect(ok("cron(0 8 ? * MON#1 *)").expression).toBe("cron(0 8 ? * MON#1 *)");
    expect(ok("cron(0/10 8-17 ? * MON-FRI *)").minIntervalMinutes).toBe(10);
  });

  test("cron(...) day fields are checked value by value", () => {
    for (const dom of ["*", "L", "LW", "L-3", "15W", "1", "31", "1-15", "1,15,31", "*/5", "5/10"]) {
      expect(ok(`cron(0 9 ${dom} * ? *)`).expression).toBe(`cron(0 9 ${dom} * ? *)`);
    }
    for (const dow of ["*", "L", "1", "7", "SUN", "SAT", "MON-FRI", "1,3,5", "2-6", "*/2", "6L", "FRIL", "MON#1", "3#5"]) {
      expect(ok(`cron(0 9 ? * ${dow} *)`).expression).toBe(`cron(0 9 ? * ${dow} *)`);
    }
    expect(error("cron(0 9 32 * ? *)")).toContain("outside 1-31");
    expect(error("cron(0 9 0 * ? *)")).toContain("outside 1-31");
    expect(error("cron(0 9 L-31 * ? *)")).toContain("L-n");
    expect(error("cron(0 9 32W * ? *)")).toContain("nW");
    expect(error("cron(0 9 1-40 * ? *)")).toContain("outside 1-31");
    expect(error("cron(0 9 FOO * ? *)")).toContain("not a number");
    expect(error("cron(0 9 ? * 0 *)")).toContain("outside 1-7");
    expect(error("cron(0 9 ? * 8 *)")).toContain("outside 1-7");
    expect(error("cron(0 9 ? * FOO *)")).toContain("not a number or a name");
    expect(error("cron(0 9 ? * 8L *)")).toContain("not a day");
    expect(error("cron(0 9 ? * FOOL *)")).toContain("not a day");
    expect(error("cron(0 9 ? * MON#6 *)")).toContain("k in 1-5");
    expect(error("cron(0 9 ? * 0#1 *)")).toContain("not a day");
    expect(error("cron(0 9 ? * MON-SUN *)")).toContain("outside 1-7");
  });

  test("rate(...) is normalized to the unit EventBridge wants", () => {
    expect(ok("rate(1 minutes)")).toMatchObject({ expression: "rate(1 minute)", minIntervalMinutes: 1 });
    expect(ok("rate(2 hour)")).toMatchObject({ expression: "rate(2 hours)", minIntervalMinutes: 120 });
    expect(ok("rate(1 day)").minIntervalMinutes).toBe(1440);
  });

  test("the shortest interval counts the gap over midnight and uneven lists", () => {
    expect(ok("0,50 * * * *").minIntervalMinutes).toBe(10);
    expect(ok("0 0,23 * * *").minIntervalMinutes).toBe(60);
    expect(ok("55 23 * * *").minIntervalMinutes).toBe(1440);
    expect(ok("0 9,17 * * 1").minIntervalMinutes).toBe(480);
    expect(ok("* * * * *").minIntervalMinutes).toBe(1);
  });

  test("refusals say why", () => {
    expect(error("")).toContain("empty");
    expect(error("0 9 * *")).toContain("neither a 5-field cron");
    expect(error("0 9 1 * 1")).toContain("restricts both");
    expect(error("61 * * * *")).toContain("outside 0-59");
    expect(error("0 25 * * *")).toContain("outside 0-23");
    expect(error("*/0 * * * *")).toContain("at least 1");
    expect(error("cron(0 9 * * * *)")).toContain("exactly one of day-of-month and day-of-week");
    expect(error("cron(0 9 ? * ? *)")).toContain("exactly one");
    expect(error("cron(0 9 * * ?)")).toContain("needs 6 fields");
    expect(error("at(2026-12-24T18:00:00)")).toContain("one-time");
    expect(error("rate(0 minutes)")).toContain("at least 1");
    expect(error("rate(5 weeks)")).toContain("rate(<number> minutes|hours|days)");
    expect(error("0 9 * * *", "Mars/Olympus")).toContain("not a known time zone");
    expect(error("0 9 * * *", "UTC; rm -rf")).toContain("not a known time zone");
  });

  test("time zones", () => {
    expect(isValidTimezone("Europe/Warsaw")).toBe(true);
    expect(isValidTimezone("America/Argentina/Buenos_Aires")).toBe(true);
    expect(isValidTimezone("UTC")).toBe(true);
    expect(isValidTimezone("Nowhere/Land")).toBe(false);
    // The database's spelling only: the runtime takes other cases, EventBridge needn't.
    expect(isValidTimezone("europe/warsaw")).toBe(false);
    expect(isValidTimezone("utc")).toBe(false);
    expect(isValidTimezone("EUROPE/WARSAW")).toBe(false);
    expect(error("0 9 * * *", "europe/warsaw")).toBe("time zone 'europe/warsaw' must be spelled 'Europe/Warsaw'");
    expect(error("0 9 * * *", "utc")).toContain("must be spelled 'UTC'");
    expect(ok("0 9 * * *", " ").timezone).toBe("UTC");
  });
});

describe("cron rules", () => {
  test("paths: one absolute path on the app's origin", () => {
    expect(cronPathError("/__cron/monday-digest")).toBeNull();
    expect(cronPathError("/cron-nightly")).toBeNull();
    expect(cronPathError("/__cron/digest%20weekly")).toBeNull();
    for (const bad of [
      "cron",
      "//evil.example/x",
      "/a//b",
      "/a/../b",
      "/a/./b",
      "/a?x=1",
      "/a#b",
      "/a b",
      "/a\\b",
      "/user@host",
      "/a/%2e%2e/b",
      "/a/%2E%2E/b",
      "/a%2fb",
      "/a%2Fb",
      "/a%5cb",
      "/a%5Cb",
    ]) {
      expect(cronPathError(bad)).not.toBeNull();
    }
  });

  test("schedule names are unique per (app, cron), short, and in EventBridge's alphabet", () => {
    const a = scheduleNameFor("app_0123456789abcdef", "nightly");
    expect(a).toMatch(/^app_0123456789abcdef\.[0-9a-f]{16}$/);
    expect(a.length).toBeLessThanOrEqual(64);
    expect(scheduleNameFor("app_0123456789abcdef", "nightly ")).not.toBe(a);
    expect(scheduleNameFor("app_x", "a/b ü")).toMatch(/^[0-9a-zA-Z_.-]+$/);
  });

  test("a release's crons are refused with every problem listed", () => {
    expect(checkCrons(undefined)).toEqual([]);
    const crons = checkCrons([
      { name: "digest", schedule: "0 9 * * 1", timezone: "Europe/Warsaw", path: "/__cron/digest" },
    ]);
    expect(crons[0]!.schedule).toEqual({
      expression: "cron(0 9 ? * MON *)",
      timezone: "Europe/Warsaw",
      minIntervalMinutes: 1440,
    });
    try {
      checkCrons([
        { name: "a", schedule: "nope", path: "/a" },
        { name: "a", schedule: "@daily", path: "/b" },
        { name: "b", schedule: "@daily", path: "relative" },
      ]);
      throw new Error("not refused");
    } catch (err) {
      const e = err as { code: string; status: number; details: { problems: string[] } };
      expect(e.code).toBe("invalid_cron");
      expect(e.status).toBe(422);
      expect(e.details.problems).toHaveLength(3);
      expect(e.details.problems[1]).toContain("used twice");
    }
  });

  test("stored manifests: what can't be scheduled is skipped, not refused", () => {
    const crons = schedulableCrons([
      { name: "ok", schedule: "@hourly", path: "/ok" },
      { name: "bad", schedule: "whenever", path: "/bad" },
      { name: "ok", schedule: "@daily", path: "/dup" },
    ]);
    expect(crons.map((c) => c.rule.name)).toEqual(["ok"]);
  });
});
