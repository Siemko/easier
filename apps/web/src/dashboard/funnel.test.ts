import { describe, expect, test } from "bun:test";
import { channelRows, conversion, countWithPercent, formatDuration, p50p90, type FunnelTally } from "./funnel.ts";
import { isDashboardPath } from "./model.ts";

const tally = (over: Partial<FunnelTally> = {}): FunnelTally => ({
  signups: 0,
  deployed: 0,
  shared: 0,
  viewerVisited: 0,
  day7: { eligible: 0, active: 0 },
  sharedUrl: { fromSignup: { n: 0, p50Ms: null, p90Ms: null }, fromDeployStart: { n: 0, p50Ms: null, p90Ms: null } },
  ...over,
});

describe("operator funnel page model", () => {
  test("durations read in the largest sensible unit", () => {
    expect([formatDuration(null), formatDuration(4_400), formatDuration(5 * 60_000), formatDuration(3 * 3_600_000)]).toEqual([
      "–",
      "4 s",
      "5.0 min",
      "3.0 h",
    ]);
    expect(formatDuration(2 * 86_400_000)).toBe("2.0 d");
    expect(p50p90({ n: 0, p50Ms: null, p90Ms: null })).toBe("–");
    expect(p50p90({ n: 2, p50Ms: 5_000, p90Ms: 50_000 })).toBe("5 s / 50 s");
  });

  test("counts with their share, and conversions; nothing to divide by is a dash", () => {
    expect(countWithPercent(1, 3)).toBe("1 (33%)");
    expect(countWithPercent(0, 0)).toBe("0");
    expect(conversion({ n: 1, of: 2 })).toBe("1/2 (50%)");
    expect(conversion({ n: 0, of: 0 })).toBe("–");
  });

  test("channels in a fixed order with people-readable names, all of them last", () => {
    const totals = { ...tally({ signups: 3 }), byChannel: { none: tally({ signups: 1 }), cli: tally({ signups: 2 }) } };
    expect(channelRows(totals).map(([label, t]) => [label, t.signups])).toEqual([
      ["CLI", 2],
      ["Not deployed yet", 1],
      ["All", 3],
    ]);
  });

  test("the page is a dashboard path (a link to it survives signing in)", () => {
    expect(isDashboardPath("/ops/funnel")).toBe(true);
  });
});
