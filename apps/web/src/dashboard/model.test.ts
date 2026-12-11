import { describe, expect, test } from "bun:test";
import type { AppSummary } from "../apps.ts";
import { planUpload } from "../files.ts";
import {
  accessLabel,
  appStatus,
  filterApps,
  isDashboardPath,
  isGithubRepoUrl,
  landingRedirect,
  parseAppTab,
  slugFromRepoUrl,
  slugify,
} from "./model.ts";

const app = (over: Partial<AppSummary>): AppSummary => ({
  id: "app_1",
  slug: "kpi-board",
  hostname: "kpi-board.apps.acme.com",
  url: "",
  owner_email: "alice@acme.com",
  org_domain: "acme.com",
  visibility: "restricted",
  state: "active",
  role: "owner",
  active_release_id: "rel_1",
  acl_epoch: 1,
  grants: [{ principal_type: "user", principal_id: "alice@acme.com", role: "owner" }],
  ...over,
  ...(over.slug && !over.hostname ? { hostname: `${over.slug}.apps.acme.com` } : {}),
});

describe("dashboard model", () => {
  test("statuses speak plainly", () => {
    expect(appStatus({ state: "active" }).label).toBe("Live");
    expect(appStatus({ state: "quarantined" })).toMatchObject({ key: "paused", tone: "err" });
    expect(appStatus({ state: "budget_paused" }).key).toBe("budget");
  });

  test("access reads like the share dialog", () => {
    expect(accessLabel(app({}))).toBe("Only you");
    expect(
      accessLabel(
        app({
          grants: [
            { principal_type: "user", principal_id: "alice@acme.com", role: "owner" },
            { principal_type: "user", principal_id: "bob@acme.com", role: "user" },
          ],
        }),
      ),
    ).toBe("2 people");
    expect(accessLabel(app({ visibility: "org" }))).toBe("Anyone at acme.com");
    expect(accessLabel(app({ visibility: "public" }))).toBe("Anyone with the link");
  });

  test("filters by text and status; paused covers budget pauses", () => {
    const apps = [
      app({ id: "1", slug: "kpi-board" }),
      app({ id: "2", slug: "standup", state: "quarantined" }),
      app({ id: "3", slug: "costs", state: "budget_paused", owner_email: "bob@acme.com" }),
      app({ id: "4", slug: "wiki", state: "sleeping" }),
    ];
    expect(filterApps(apps, "", "all")).toHaveLength(4);
    expect(filterApps(apps, "KPI", "all").map((a) => a.id)).toEqual(["1"]);
    expect(filterApps(apps, "bob@", "all").map((a) => a.id)).toEqual(["3"]);
    expect(filterApps(apps, "", "paused").map((a) => a.id)).toEqual(["2", "3"]);
    expect(filterApps(apps, "", "sleeping").map((a) => a.id)).toEqual(["4"]);
  });

  test("slugs and repo URLs", () => {
    expect(slugify("My Cool App.zip")).toBe("my-cool-app");
    expect(slugify("--weird__name--")).toBe("weird-name");
    expect(slugFromRepoUrl("https://github.com/acme/KPI-Board.git/")).toBe("kpi-board");
    expect(isGithubRepoUrl("https://github.com/acme/kpi-board")).toBe(true);
    expect(isGithubRepoUrl("https://github.com/acme/kpi-board.git")).toBe(true);
    expect(isGithubRepoUrl("https://gitlab.com/acme/kpi-board")).toBe(false);
    expect(isGithubRepoUrl("https://github.com/acme")).toBe(false);
  });

  test("links the Control Plane sends keep working", () => {
    expect(landingRedirect("")).toBe("/apps");
    expect(landingRedirect("?approve=apr_1")).toBe("/approvals?approve=apr_1");
    expect(landingRedirect("?app=app_9")).toBe("/apps/app_9?tab=config");
    expect(parseAppTab("logs")).toBe("logs");
    expect(parseAppTab("nope")).toBe("overview");
    expect(isDashboardPath("/apps/app_1")).toBe(true);
    expect(isDashboardPath("/approvals")).toBe(true);
    expect(isDashboardPath("/")).toBe(false);
    expect(isDashboardPath("/appsx")).toBe(false);
  });
});

describe("upload planning", () => {
  test("a single zip deploys as is", () => {
    const plan = planUpload([{ name: "Team Board.zip" }]);
    expect(plan).toMatchObject({ kind: "zip", suggestedName: "Team Board" });
  });

  test("a lone html file becomes index.html", () => {
    const plan = planUpload([{ name: "prototype.html" }]);
    expect(plan.kind).toBe("files");
    if (plan.kind === "files") {
      expect([...plan.files.keys()]).toEqual(["index.html"]);
      expect(plan.suggestedName).toBe("prototype");
    }
  });

  test("folders drop their root, dependencies and local env files", () => {
    const plan = planUpload([
      { name: "index.html", relativePath: "kpi/index.html" },
      { name: "app.js", relativePath: "kpi/src/app.js" },
      { name: "x.js", relativePath: "kpi/node_modules/x/x.js" },
      { name: "HEAD", relativePath: "kpi/.git/HEAD" },
      { name: ".env", relativePath: "kpi/.env" },
      { name: ".env.local", relativePath: "kpi/.env.local" },
    ]);
    expect(plan.kind).toBe("files");
    if (plan.kind === "files") {
      expect([...plan.files.keys()].sort()).toEqual(["index.html", "src/app.js"]);
      expect(plan.skipped).toBe(4);
      expect(plan.suggestedName).toBe("kpi");
    }
  });

  test("nothing deployable is empty", () => {
    expect(planUpload([]).kind).toBe("empty");
    expect(planUpload([{ name: ".env", relativePath: "kpi/.env" }]).kind).toBe("empty");
  });
});
