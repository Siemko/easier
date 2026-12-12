import { describe, expect, test } from "bun:test";
import { SAMPLE_PROTOTYPE_HTML, containerBanner, formatAppUrl, waitForBuild, type BuildState } from "./apps.ts";

describe("@easier/web", () => {
  test("formats app URLs cleanly", () => {
    expect(formatAppUrl({ hostname: "sprint.localhost", url: "" })).toBe("http://sprint.localhost:8080");
    expect(formatAppUrl({ hostname: "sprint.localhost", url: "http://sprint.localhost:8080" })).toBe(
      "http://sprint.localhost:8080",
    );
    expect(formatAppUrl({ hostname: "sprint.easierapps.online", url: "" })).toBe("https://sprint.easierapps.online");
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

  test("container apps: the banner says what the task is doing and why it failed", () => {
    expect(containerBanner(null)).toBeNull();
    expect(containerBanner({ kind: "container", state: "running" })).toBeNull();
    expect(containerBanner({ kind: "container", state: "updating" })?.text).toStartWith("Updating");
    expect(
      containerBanner({ kind: "container", state: "failed", last_error: "The app failed to start: boom" }),
    ).toEqual({
      tone: "err",
      text: "The app is unavailable: The app failed to start: boom",
    });
    expect(
      containerBanner({
        kind: "container",
        state: "running",
        last_error: "Deploy of release #2 failed. Restored release #1",
      }),
    ).toEqual({ tone: "info", text: "Deploy of release #2 failed. Restored release #1" });
    expect(containerBanner({ kind: "container", state: "stopped", maintenance_hold: true })?.text).toStartWith(
      "Under maintenance",
    );
  });
});
