import { describe, expect, test } from "bun:test";
import type { AppSummary } from "../apps.ts";
import { FIRST_RUN_WINDOW_MS, firstRunState, isShared, showFirstRun, templateRuntimeLabel, type FirstRunInfo } from "./first-run.ts";
import { isDashboardPath } from "./model.ts";

const OWNER = "maker@acme.com";

function app(over: Partial<AppSummary> = {}): AppSummary {
  return {
    id: "app_1",
    slug: "prototype-1a2b",
    hostname: "prototype-1a2b.easier.app",
    url: "https://prototype-1a2b.easier.app",
    owner_email: OWNER,
    org_domain: "acme.com",
    visibility: "restricted",
    state: "active",
    role: "owner",
    active_release_id: "rel_1",
    acl_epoch: 1,
    grants: [{ principal_type: "invite_email", principal_id: OWNER, role: "owner" }],
    ...over,
  };
}

const NOW = Date.parse("2026-12-15T12:00:00Z");
const info = (over: Partial<FirstRunInfo> = {}): FirstRunInfo => ({
  signed_up_at: new Date(NOW - 60_000).toISOString(),
  first_deploy_at: null,
  first_share_at: null,
  first_viewer_visit: null,
  ...over,
});

describe("first-run checklist", () => {
  test("steps follow the funnel: deploy, then share, then someone else's visit", () => {
    expect(firstRunState([], info()).current).toBe("deploy");
    // An app without a live release isn't deployed yet.
    expect(firstRunState([app({ active_release_id: "" })], info()).current).toBe("deploy");

    const deployed = firstRunState([app()], info());
    expect(deployed.current).toBe("share");
    expect(deployed.app?.id).toBe("app_1");

    const grant = app({
      id: "app_2",
      grants: [...app().grants, { principal_type: "invite_email", principal_id: "teammate@acme.com", role: "user" }],
    });
    const shared = firstRunState([app(), grant], info());
    expect(shared.current).toBe("view");
    // The step is about the shared app, not just the first one.
    expect(shared.app?.id).toBe("app_2");

    const visited = firstRunState([grant], info({ first_viewer_visit: { app_id: "app_2", at: new Date(NOW).toISOString() } }));
    expect(visited.current).toBeNull();
    expect(visited.steps.every((s) => s.done)).toBe(true);
  });

  test("a step once done stays done: deleting or unsharing the app doesn't un-tick it", () => {
    const at = new Date(NOW - 30_000).toISOString();
    // Deployed, then the app was deleted: no apps left, deploy still done.
    const deleted = firstRunState([], info({ first_deploy_at: at }));
    expect(deleted.steps.map((s) => s.done)).toEqual([true, false, false]);
    expect(deleted.current).toBe("share");
    // Shared, then made private again (or the shared app deleted): share still done, on to the viewer visit.
    const unshared = firstRunState([app()], info({ first_deploy_at: at, first_share_at: at }));
    expect(unshared.steps.map((s) => s.done)).toEqual([true, true, false]);
    expect(unshared.current).toBe("view");
    expect(unshared.app?.id).toBe("app_1");
    // Everything happened once, nothing live now: finished, the checklist doesn't come back.
    const visit = { app_id: "app_gone", at };
    const finished = firstRunState([], info({ first_deploy_at: at, first_share_at: at, first_viewer_visit: visit }));
    expect(finished.current).toBeNull();
    expect(showFirstRun({ state: finished, myAppCount: 0, info: info(), dismissed: false, now: NOW })).toBe(false);
    // Before the milestones load (or with an older control plane), the app list alone decides.
    expect(firstRunState([app({ visibility: "org" })], null).current).toBe("view");
  });

  test("shared means org or public, or a grant to someone besides the owner", () => {
    expect(isShared(app())).toBe(false);
    expect(isShared(app({ visibility: "org" }))).toBe(true);
    expect(isShared(app({ visibility: "public" }))).toBe(true);
    expect(isShared(app({ grants: [{ principal_type: "invite_email", principal_id: "x@acme.com", role: "editor" }] }))).toBe(true);
  });

  test("shown to users with no apps, and to new accounts until finished or dismissed", () => {
    const none = firstRunState([], null);
    expect(showFirstRun({ state: none, myAppCount: 0, info: null, dismissed: false, now: NOW })).toBe(true);
    expect(showFirstRun({ state: none, myAppCount: 0, info: null, dismissed: true, now: NOW })).toBe(false);

    const halfway = firstRunState([app()], info());
    expect(showFirstRun({ state: halfway, myAppCount: 1, info: info(), dismissed: false, now: NOW })).toBe(true);
    // Not known yet (or failed to load): only with no apps.
    expect(showFirstRun({ state: halfway, myAppCount: 1, info: null, dismissed: false, now: NOW })).toBe(false);
    // A long-time user with apps never meets it.
    const old = info({ signed_up_at: new Date(NOW - FIRST_RUN_WINDOW_MS - 1).toISOString() });
    expect(showFirstRun({ state: halfway, myAppCount: 1, info: old, dismissed: false, now: NOW })).toBe(false);

    const done = firstRunState([app({ visibility: "org" })], info({ first_viewer_visit: { app_id: "app_1", at: "x" } }));
    expect(showFirstRun({ state: done, myAppCount: 1, info: info(), dismissed: false, now: NOW })).toBe(false);
  });

  test("runtime labels and the Templates page path", () => {
    expect(templateRuntimeLabel({ runtime: "static" })).toBe("Live in seconds");
    expect(templateRuntimeLabel({ runtime: "sqlite" })).toContain("few minutes");
    expect(isDashboardPath("/templates")).toBe(true);
  });
});
