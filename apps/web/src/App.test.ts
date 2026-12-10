import { describe, expect, test } from "bun:test";
import { SAMPLE_PROTOTYPE_HTML, formatAppUrl, waitForBuild, type BuildState } from "./apps.ts";

describe("@easier/web", () => {
  test("formats app URLs cleanly", () => {
    expect(formatAppUrl({ hostname: "sprint.localhost", url: "" })).toBe("http://sprint.localhost:8080");
    expect(formatAppUrl({ hostname: "sprint.localhost", url: "http://sprint.localhost:8080" })).toBe(
      "http://sprint.localhost:8080",
    );
  });

  test("sample prototype queries IAP whoami endpoint", () => {
    expect(SAMPLE_PROTOTYPE_HTML).toContain("/__easier/whoami");
  });

  test("a 202 deploy is only reported live once its build succeeded", async () => {
    const poll = (states: Array<BuildState | null>) => {
      const progress: string[] = [];
      const outcome = waitForBuild(
        "rel_1",
        async () => states.shift(),
        (s) => progress.push(s),
        { intervalMs: 1 },
      );
      return { outcome, progress };
    };
    const ok = poll([
      { release_id: "rel_1", status: "building" },
      { release_id: "rel_1", status: "deploying" },
      { release_id: "rel_1", status: "succeeded" },
    ]);
    expect(await ok.outcome).toEqual({ ok: true });
    expect(ok.progress).toEqual(["building", "deploying"]);

    expect(await poll([{ release_id: "rel_1", status: "failed", error: "BUILD phase failed" }]).outcome).toEqual({
      ok: false,
      message: "build failed: BUILD phase failed",
    });
    expect((await poll([null]).outcome).ok).toBe(false);
  });
});
