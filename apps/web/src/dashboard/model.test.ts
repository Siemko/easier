import { describe, expect, test } from "bun:test";
import type { AppSummary } from "../apps.ts";
import { deployBodyBytes, planUpload, UPLOAD_LIMITS, uploadBudgetError } from "../files.ts";
import {
  accessLabel,
  appStatus,
  peopleSummary,
  type CronRun,
  cronRunStatus,
  cronRunSummary,
  cronRunTime,
  cronScheduleBadge,
  containerStateHint,
  filterApps,
  filterRepositories,
  isDashboardPath,
  isGithubRepoUrl,
  isValidBranchName,
  landingRedirect,
  parseAppTab,
  signedOutReturnPath,
  slugFromRepoUrl,
  slugFromRepository,
  slugify,
  billingStatusText,
  canManageBilling,
  canUpgrade,
  groupUsage,
  planStatusBadge,
  proLimitsText,
  type BillingSummary,
  USAGE_GROUPS,
  type UsageLimit,
  type UsageReport,
  usageAdvice,
  usageAmount,
  usageParts,
  usageTone,
  viewerPreview,
  withGrantKeys,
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
  // As the Control Plane makes them: people, owner included, are added by email.
  grants: [{ principal_type: "invite_email", principal_id: "alice@acme.com", role: "owner" }],
  ...over,
  ...(over.slug && !over.hostname ? { hostname: `${over.slug}.apps.acme.com` } : {}),
});

describe("dashboard model", () => {
  test("grants get a key per principal, so the store matches a person to their own row", () => {
    const [keyed] = withGrantKeys([
      app({
        grants: [
          { principal_type: "user", principal_id: "alice@acme.com", role: "editor" },
          { principal_type: "invite_email", principal_id: "bob@acme.com", role: "user" },
        ],
      }),
    ]);
    expect(keyed!.grants.map((g) => (g as { id?: string }).id)).toEqual(["user:alice@acme.com", "invite_email:bob@acme.com"]);
    expect(keyed!.grants[0]).toMatchObject({ principal_id: "alice@acme.com", role: "editor" });
  });

  test("statuses speak plainly", () => {
    expect(appStatus({ state: "active" }).label).toBe("Live");
    expect(appStatus({ state: "active", active_release_id: "rel_1" }).label).toBe("Live");
    // Created, nothing live yet: not "Live" (opening it shows nothing of the app's).
    expect(appStatus({ state: "active", active_release_id: "" })).toMatchObject({ key: "empty", label: "Not deployed", tone: "muted" });
    expect(appStatus({ state: "active", active_release_id: "", runtime_tier: "container", container_state: "asleep" }).key).toBe("empty");
    // Paused wins: nobody can open it either way.
    expect(appStatus({ state: "quarantined", active_release_id: "" }).key).toBe("paused");
    expect(appStatus({ state: "quarantined" })).toMatchObject({ key: "paused", tone: "err" });
    expect(appStatus({ state: "budget_paused" }).key).toBe("budget");
  });

  test("a sleeping container app (still state active) reads as asleep, and the filter finds it", () => {
    expect(appStatus({ state: "active", runtime_tier: "container", container_state: "asleep" })).toMatchObject({ key: "sleeping", label: "Asleep" });
    expect(appStatus({ state: "active", runtime_tier: "container", container_state: "running" }).label).toBe("Live");
    expect(appStatus({ state: "active", runtime_tier: "container", container_state: "" }).label).toBe("Live");
    const apps = [app({ id: "1" }), app({ id: "2", runtime_tier: "container", container_state: "asleep" })];
    expect(filterApps(apps, "", "sleeping").map((a) => a.id)).toEqual(["2"]);
    expect(filterApps(apps, "", "live").map((a) => a.id)).toEqual(["1"]);
    expect(containerStateHint("asleep")).toBe("Asleep — wakes on the next visit, in about a minute");
    expect(containerStateHint("running")).toBe("Running");
    expect(containerStateHint(null)).toBeUndefined();
  });

  test("states that keep people out say so, and say what happens next", () => {
    const asleep = appStatus({ state: "active", runtime_tier: "container", container_state: "asleep" });
    expect(`${asleep.label} — ${asleep.hint.toLowerCase()}`).toBe("Asleep — wakes in about a minute when someone opens it");
    expect(appStatus({ state: "sleeping" }).hint).toContain("about a minute");
    expect(appStatus({ state: "active" }).hint).toBe("");
    expect(appStatus({ state: "quarantined" }).hint).toBe("Nobody can open it until you resume it");
    expect(appStatus({ state: "quarantined", operator_quarantined: true }).hint).toContain("Easier team");
    expect(appStatus({ state: "active", runtime_tier: "container", container_state: "failed" }).hint).toContain("logs");
    // Every state has words; none but Live goes without a hint.
    for (const state of ["sleeping", "creating", "quarantined", "budget_paused", "deleted"] as const) {
      expect(appStatus({ state }).hint).not.toBe("");
    }
  });

  test("checking what someone sees follows the IAP: their grant, then the org, then the link", () => {
    const restricted = app({
      grants: [
        { principal_type: "invite_email", principal_id: "alice@acme.com", role: "owner" },
        { principal_type: "invite_email", principal_id: "Sarah@acme.com", role: "user" },
      ],
    });
    expect(viewerPreview(restricted, "not an email")).toBeNull();
    expect(viewerPreview(restricted, "ALICE@acme.com")?.outcome).toBe("owner");
    // Added by email (any case): they sign in, then it opens.
    expect(viewerPreview(restricted, " sarah@acme.com ")).toMatchObject({ outcome: "signs_in", title: "sarah@acme.com can open it" });
    // Not added: the request-access page.
    const tom = viewerPreview(restricted, "tom@acme.com");
    expect(tom).toMatchObject({ outcome: "needs_access", title: "tom@acme.com can't open it yet" });
    expect(tom?.detail).toContain("Request access");

    const org = app({ visibility: "org" });
    expect(viewerPreview(org, "tom@acme.com")).toMatchObject({ outcome: "signs_in" });
    expect(viewerPreview(org, "tom@ACME.com")?.detail).toContain("acme.com email");
    expect(viewerPreview(org, "tom@acme.com.evil.io")?.outcome).toBe("needs_access");
    expect(viewerPreview(org, "tom@gmail.com")?.outcome).toBe("needs_access");

    expect(viewerPreview(app({ visibility: "public" }), "anyone@gmail.com")).toMatchObject({ outcome: "opens" });
    // Public with a grant: no sign-in needed for them either.
    const publicWithSarah = viewerPreview({ ...restricted, visibility: "public" }, "sarah@acme.com");
    expect(publicWithSarah).toMatchObject({ outcome: "opens" });
    expect(publicWithSarah?.detail).toContain("without signing in");
    // A `user` grant names an account id, never an email: it doesn't match one.
    const byId = app({ grants: [{ principal_type: "user", principal_id: "tom@acme.com", role: "user" }] });
    expect(viewerPreview(byId, "tom@acme.com")?.outcome).toBe("needs_access");
  });

  test("a paused app opens for nobody, owner and people with access included, like the IAP", () => {
    const shared = {
      visibility: "public" as const,
      grants: [
        { principal_type: "invite_email" as const, principal_id: "alice@acme.com", role: "owner" as const },
        { principal_type: "invite_email" as const, principal_id: "sarah@acme.com", role: "user" as const },
      ],
    };
    for (const state of ["quarantined", "budget_paused"] as const) {
      for (const email of ["alice@acme.com", "sarah@acme.com", "anyone@gmail.com"]) {
        expect(viewerPreview(app({ ...shared, state }), email)).toMatchObject({
          outcome: "blocked",
          title: "Nobody can open it while it's paused",
        });
      }
    }
    expect(viewerPreview(app({ ...shared, state: "quarantined" }), "sarah@acme.com")?.detail).toContain("until you resume it");
    expect(viewerPreview(app({ ...shared, state: "quarantined", operator_quarantined: true }), "sarah@acme.com")?.detail).toContain(
      "Easier team",
    );
    expect(viewerPreview(app({ ...shared, state: "budget_paused" }), "sarah@acme.com")?.detail).toContain("budget");
    // The IAP refuses only quarantined and budget-paused apps by state: an archived one is decided by its sharing.
    expect(viewerPreview(app({ ...shared, state: "archived" }), "sarah@acme.com")?.outcome).toBe("opens");
    expect(viewerPreview(app({ state: "archived" }), "tom@acme.com")?.outcome).toBe("needs_access");
    // Asleep apps wake for whoever may open them.
    expect(viewerPreview(app({ ...shared, state: "sleeping" }), "sarah@acme.com")?.outcome).toBe("opens");
  });

  test("a container state left over from an earlier tier doesn't describe a static or serverless app", () => {
    // A failed container app redeployed as static files keeps container_state "failed" in the API.
    for (const runtime_tier of ["static", "serverless", undefined] as const) {
      expect(appStatus({ state: "active", runtime_tier, container_state: "failed" }).label).toBe("Live");
    }
    const apps = [app({ id: "1", runtime_tier: "static", container_state: "asleep" })];
    expect(filterApps(apps, "", "live").map((a) => a.id)).toEqual(["1"]);
    expect(filterApps(apps, "", "sleeping")).toEqual([]);
  });

  test("every container state reads plainly, like the app page's Runtime hint, and never as Live unless running", () => {
    const status = (container_state: AppSummary["container_state"]) => appStatus({ state: "active", runtime_tier: "container", container_state });
    expect(status("waking")).toMatchObject({ key: "waking", label: "Waking up", tone: "warn" });
    expect(containerStateHint("waking")).toStartWith("Waking up");
    expect(status("updating")).toMatchObject({ key: "updating", label: "Updating", tone: "warn" });
    expect(status("restarting")).toMatchObject({ key: "restarting", label: "Restarting", tone: "warn" });
    expect(containerStateHint("restarting")).toBe("Restarting");
    expect(status("failed")).toMatchObject({ key: "failed", label: "Not running", tone: "err" });
    expect(containerStateHint("failed")).toBe("Not running");
    expect(status("stopped")).toMatchObject({ key: "stopped", label: "Stopped", tone: "muted" });
    expect(containerStateHint("stopped")).toBe("Stopped");
    for (const s of ["waking", "updating", "restarting", "failed", "stopped", "asleep"] as const) {
      expect(status(s).label).not.toBe("Live");
    }
    // A state this dashboard doesn't know yet is shown the way the IAP serves it: updating.
    expect(status("rebooting" as AppSummary["container_state"]).label).toBe("Updating");

    // A waking app was asleep: the Asleep filter still finds it; Live doesn't.
    const apps = [app({ id: "1" }), app({ id: "2", runtime_tier: "container", container_state: "waking" }), app({ id: "3", runtime_tier: "container", container_state: "failed" })];
    expect(filterApps(apps, "", "sleeping").map((a) => a.id)).toEqual(["2"]);
    expect(filterApps(apps, "", "live").map((a) => a.id)).toEqual(["1"]);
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

  test("links opened signed out continue after sign-in, root links resolved, nothing off the dashboard", () => {
    expect(signedOutReturnPath("/", "?approve=apr_1")).toBe("/approvals?approve=apr_1");
    expect(signedOutReturnPath("/", "?app=app_9")).toBe("/apps/app_9?tab=config");
    expect(signedOutReturnPath("/", "?app=..%2F..%2Fevil")).toBe("/apps/..%2F..%2Fevil?tab=config");
    expect(signedOutReturnPath("/", "")).toBeNull();
    expect(signedOutReturnPath("/", "?next=https://evil.example")).toBeNull();
    expect(signedOutReturnPath("/settings", "")).toBe("/settings");
    expect(signedOutReturnPath("/apps/app_1", "?tab=logs")).toBe("/apps/app_1?tab=logs");
    expect(signedOutReturnPath("//evil.example/apps", "")).toBeNull();
    expect(signedOutReturnPath("/login", "?approve=apr_1")).toBeNull();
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

  test("uploads over the Control Plane's limits are refused before anything is read", () => {
    const MiB = 1024 * 1024;
    expect(uploadBudgetError(planUpload([{ name: "site.zip", size: 2 * MiB }]))).toBeNull();
    expect(uploadBudgetError(planUpload([{ name: "site.zip", size: UPLOAD_LIMITS.zipBytes + 1 }]))).toMatch(/over 10 MB/);
    expect(uploadBudgetError(planUpload([{ name: "a.html", size: 1000 }, { name: "b.js", size: 2000 }]))).toBeNull();
    expect(
      uploadBudgetError(planUpload([{ name: "a.bin", size: 20 * MiB }, { name: "b.bin", size: 6 * MiB }])),
    ).toMatch(/over 25 MB/);
    const many = Array.from({ length: UPLOAD_LIMITS.files + 1 }, (_, i) => ({ name: `f${i}.txt`, relativePath: `site/f${i}.txt`, size: 1 }));
    expect(uploadBudgetError(planUpload(many))).toMatch(/at most 5000/);
    expect(deployBodyBytes({ "index.html": "<h1>é</h1>" })).toBe(JSON.stringify({ files: { "index.html": "<h1>é</h1>" } }).length + 1);
  });
});

describe("plan usage", () => {
  const limit = (over: Partial<UsageLimit>): UsageLimit => ({
    name: "active_apps",
    label: "Active apps",
    unit: "count",
    used: 3,
    max: 10,
    window: null,
    resets_at: null,
    ...over,
  });

  test("amounts in plain units", () => {
    expect(usageAmount(limit({}))).toBe("3 of 10");
    expect(usageAmount(limit({ unit: "minutes", used: 12, max: 120 }))).toBe("12 min of 120 min");
    expect(usageAmount(limit({ unit: "bytes", used: 1.5 * 1024 ** 2, max: 1024 ** 3 }))).toBe("1.5 MB of 1 GB");
    expect(usageAmount(limit({ unit: "bytes", used: 100, max: 1024 ** 3 }))).toBe("1 KB of 1 GB");
  });

  test("tile amounts: thousands separators, the unit once", () => {
    expect(usageParts(limit({}))).toEqual({ used: "3", max: "10" });
    expect(usageParts(limit({ unit: "minutes", used: 2410, max: 3000 }))).toEqual({ used: "2,410", max: "3,000 min" });
    expect(usageParts(limit({ unit: "bytes", used: 1.2 * 1024 ** 3, max: 20 * 1024 ** 3 }))).toEqual({ used: "1.2 GB", max: "20 GB" });
  });

  test("groups in a fixed order; empty groups left out, unknown limits under Other", () => {
    const names = (n: string[]) => n.map((name) => limit({ name }));
    expect(groupUsage(names(["storage_bytes", "public_apps", "active_apps"]))).toEqual([
      { title: "Apps", limits: names(["active_apps", "public_apps"]) },
      { title: "Deploys and storage", limits: names(["storage_bytes"]) },
    ]);
    expect(groupUsage(names(["scheduled_crons", "gpu_hours"])).map((g) => g.title)).toEqual(["Running", "Other"]);
    // Every limit the API sends today has a group.
    const all = USAGE_GROUPS.flatMap((g) => g.names);
    expect(new Set(all).size).toBe(all.length);
    expect(groupUsage(names(all)).map((g) => g.title)).not.toContain("Other");
  });

  test("the subscription's badge", () => {
    const b = (over: Partial<BillingSummary>): Pick<UsageReport, "billing"> => ({
      billing: { enabled: true, status: "", period_end: null, cancel_at_period_end: false, grace_until: null, interval: "", intervals: ["month"], ...over },
    });
    expect(planStatusBadge({})).toBeNull();
    expect(planStatusBadge(b({}))).toBeNull();
    expect(planStatusBadge(b({ status: "active" }))).toEqual({ label: "Active", tone: "ok" });
    expect(planStatusBadge(b({ status: "active", cancel_at_period_end: true }))).toEqual({ label: "Canceled", tone: "warn" });
    expect(planStatusBadge(b({ status: "past_due" }))).toEqual({ label: "Payment failed", tone: "err" });
    expect(planStatusBadge(b({ status: "ended" }))).toEqual({ label: "Ended", tone: "muted" });
  });

  test("tone: ok, warn from 80%, err at the limit", () => {
    expect(usageTone(limit({ used: 7 }))).toBe("ok");
    expect(usageTone(limit({ used: 8 }))).toBe("warn");
    expect(usageTone(limit({ used: 10 }))).toBe("err");
    expect(usageTone(limit({ used: 0, max: 0 }))).toBe("err");
  });

  test("advice only once a limit is reached, saying what to do", () => {
    expect(usageAdvice(limit({}))).toBeNull();
    expect(usageAdvice(limit({ used: 10 }))).toBe("Delete an app you no longer need to create another.");
    expect(usageAdvice(limit({ name: "public_apps", used: 10 }))).toContain("Make an app private");
    expect(usageAdvice(limit({ name: "previews", used: 5, max: 5 }))).toContain("Close or merge a pull request");
    const deploys = limit({ name: "deploys_per_day", used: 50, max: 50, resets_at: "2026-12-11T09:30:00.000Z" });
    expect(usageAdvice(deploys, "en-GB")).toContain("You can deploy again at 11 Dec 2026");
    const minutes = limit({ name: "build_minutes_per_month", used: 120, max: 120, resets_at: "2027-01-01T00:00:00.000Z" });
    expect(usageAdvice(minutes, "en-GB")).toContain("static deploys still work");
  });

  test("a limit the plan doesn't include (always on, on Free) isn't shown as reached until something uses it", () => {
    const alwaysOn = limit({ name: "always_on_apps", used: 0, max: 0 });
    expect([usageTone(alwaysOn), usageAdvice(alwaysOn)]).toEqual(["ok", null]);
    // A grandfathered always-on app on Free: reached.
    const grandfathered = limit({ name: "always_on_apps", used: 1, max: 0 });
    expect(usageTone(grandfathered)).toBe("err");
    expect(usageAdvice(grandfathered)).toContain("Turn always on off");
  });

  test("the subscription in plain words", () => {
    const billing = (over: Partial<BillingSummary>): BillingSummary => ({
      enabled: true,
      status: "active",
      period_end: "2027-01-14T12:00:00.000Z",
      cancel_at_period_end: false,
      grace_until: null,
      interval: "month",
      intervals: ["month"],
      ...over,
    });
    const pro = { id: "pro", name: "Pro" };
    expect(billingStatusText({ plan: pro, billing: billing({}) }, "en-GB")).toBe("Billed monthly; renews on 14 January 2027.");
    expect(billingStatusText({ plan: pro, billing: billing({ cancel_at_period_end: true }) }, "en-GB")).toBe(
      "Canceled: Pro ends on 14 January 2027.",
    );
    expect(
      billingStatusText({ plan: pro, billing: billing({ status: "past_due", grace_until: "2027-01-21T12:00:00.000Z" }) }, "en-GB"),
    ).toBe("A payment failed. Pro limits stay until 21 January 2027; update your payment method to keep Pro.");
    expect(
      billingStatusText({ plan: pro, billing: billing({ status: "ended", grace_until: "2027-01-21T12:00:00.000Z" }) }, "en-GB"),
    ).toBe("Your subscription ended. Pro limits stay until 21 January 2027.");
    expect(billingStatusText({ plan: { id: "free", name: "Free" }, billing: billing({ status: "ended" }) })).toBe(
      "Your Pro subscription ended.",
    );
    expect(billingStatusText({ plan: { id: "free", name: "Free" }, billing: billing({ status: "" }) })).toBeNull();
    expect(billingStatusText({ plan: { id: "free", name: "Free" } })).toBeNull();
  });

  test("the upgrade is offered on Free and on Pro whose subscription ended; Pro's limits in a sentence", () => {
    const billing = { enabled: true, status: "", period_end: null, cancel_at_period_end: false, grace_until: null, interval: "", intervals: ["month"] } as const;
    const free = { id: "free", name: "Free" };
    const pro = { id: "pro", name: "Pro" };
    expect(canUpgrade({ plan: free, billing })).toBe(true);
    expect(canUpgrade({ plan: free, billing: { ...billing, enabled: false } })).toBe(false);
    expect(canUpgrade({ plan: free })).toBe(false);
    expect(canUpgrade({ plan: pro, billing: { ...billing, status: "ended" } })).toBe(true);
    expect(canUpgrade({ plan: pro, billing: { ...billing, status: "active" } })).toBe(false);
    expect(canUpgrade({ plan: pro, billing: { ...billing, status: "past_due" } })).toBe(false);
    expect(canUpgrade({ plan: { id: "internal", name: "Internal" }, billing: { ...billing, status: "ended" } })).toBe(false);
    // The billing portal: for a Polar customer of ours in any state (an incomplete subscription's payment is fixed
    // there), not while a payment failed (its own button), never with billing off.
    expect(canManageBilling({ billing })).toBe(false);
    expect(canManageBilling({ billing: { ...billing, customer: true } })).toBe(true);
    expect(canManageBilling({ billing: { ...billing, status: "ended" } })).toBe(true);
    expect(canManageBilling({ billing: { ...billing, customer: true, status: "past_due" } })).toBe(false);
    expect(canManageBilling({ billing: { ...billing, customer: true, enabled: false } })).toBe(false);
    expect(
      proLimitsText({
        active_apps: 100,
        deploys_per_day: 200,
        build_minutes_per_month: 3000,
        storage_bytes: 20 * 1024 ** 3,
        public_apps: 100,
        awake_containers: 10,
        previews: 20,
        always_on_apps: 1,
      }),
    ).toBe("100 apps, 200 deploys a day, 3,000 build minutes, 20 GB, 100 public apps and one always-on app.");
  });
});

describe("cron runs and schedules", () => {
  const run = (over: Partial<CronRun>): CronRun => ({
    trigger: "schedule",
    status: "succeeded",
    scheduled_at: "2026-12-15T09:00:00.000Z",
    started_at: "2026-12-15T09:00:01.000Z",
    finished_at: "2026-12-15T09:00:02.000Z",
    http_status: 200,
    duration_ms: 120,
    detail: null,
    actor_email: null,
    ...over,
  });

  test("status words and tones; missed runs stand out from failures", () => {
    expect(cronRunStatus(run({}))).toEqual({ tone: "ok", label: "Succeeded" });
    expect(cronRunStatus(run({ status: "failed" }))).toEqual({ tone: "err", label: "Failed" });
    expect(cronRunStatus(run({ status: "missed" }))).toEqual({ tone: "warn", label: "Missed" });
  });

  test("summaries say who ran it and how it answered", () => {
    expect(cronRunSummary(run({}))).toBe("Scheduled · HTTP 200 · 120 ms");
    expect(cronRunSummary(run({ trigger: "manual", actor_email: "a@b.co", http_status: 500, duration_ms: 2100 }))).toBe(
      "Run now by a@b.co · HTTP 500 · 2.1 s",
    );
    expect(cronRunSummary(run({ status: "missed", http_status: null, duration_ms: 5 }))).toBe("Scheduled");
  });

  test("a run's time is its scheduled time, else when it started", () => {
    expect(cronRunTime(run({}))).toBe("2026-12-15T09:00:00.000Z");
    expect(cronRunTime(run({ scheduled_at: null }))).toBe("2026-12-15T09:00:01.000Z");
  });

  test("schedule badges explain why a cron doesn't run on its own", () => {
    expect(cronScheduleBadge({ state: "active" }).label).toBe("Scheduled");
    expect(cronScheduleBadge({ state: "error", error: "AccessDenied" })).toMatchObject({ tone: "err", detail: "Scheduling failed (retried): AccessDenied" });
    expect(cronScheduleBadge({ state: "not_scheduled", reason: "The app is quarantined." }).detail).toBe("The app is quarantined.");
    expect(cronScheduleBadge({ state: "not_scheduled", reason: "Over plan: it runs every 5 minutes.", over_plan: true })).toEqual({
      tone: "warn",
      label: "Not scheduled: over plan",
      detail: "Over plan: it runs every 5 minutes.",
    });
  });
});

describe("connected repositories", () => {
  const repos = [
    { id: 1, full_name: "acme/site", private: true, default_branch: "main" },
    { id: 2, full_name: "acme/docs", private: false, default_branch: "trunk" },
    { id: 3, full_name: "Octo/Site-Tools", private: false, default_branch: "main" },
  ];

  test("a repository suggests its name as the app name", () => {
    expect(slugFromRepository("acme/KPI_Board.v2")).toBe("kpi-board-v2");
    expect(slugFromRepository("acme/site")).toBe("site");
    expect(slugFromRepository("")).toBe("");
  });

  test("search matches every word in owner/name, ignoring case", () => {
    expect(filterRepositories(repos, "").shown).toEqual(repos);
    expect(filterRepositories(repos, "  ").total).toBe(3);
    expect(filterRepositories(repos, "SITE").shown.map((r) => r.id)).toEqual([1, 3]);
    expect(filterRepositories(repos, "octo site").shown.map((r) => r.id)).toEqual([3]);
    expect(filterRepositories(repos, "acme/d").shown.map((r) => r.id)).toEqual([2]);
    expect(filterRepositories(repos, "nothing")).toEqual({ shown: [], total: 0 });
  });

  test("the list is capped, and says how many matched", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ full_name: `acme/repo-${i}` }));
    expect(filterRepositories(many, "", 50)).toMatchObject({ total: 120 });
    expect(filterRepositories(many, "", 50).shown).toHaveLength(50);
    expect(filterRepositories(many, "repo-11", 50).total).toBe(11);
  });

  test("the chosen repository stays in the list, even when the search or the cap would hide it", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ full_name: `acme/repo-${i}` }));
    const chosen = many[100]!;
    const capped = filterRepositories(many, "", 50, chosen);
    expect(capped.shown).toHaveLength(51);
    expect(capped.shown[0]).toBe(chosen);
    expect(capped.total).toBe(120);
    expect(filterRepositories(many, "repo-5", 50, chosen).shown.map((r) => r.full_name)).toContain("acme/repo-100");
    // Already shown: not repeated, not moved.
    const inList = filterRepositories(many, "", 50, many[3]!);
    expect(inList.shown).toHaveLength(50);
    expect(inList.shown[3]).toBe(many[3]!);
  });
});

describe("isValidBranchName", () => {
  test("accepts what the control plane accepts", () => {
    for (const ok of ["main", "release/1.2", "feature/a_b-c", "v1.0.0", "a".repeat(200), "a.lockfile"]) {
      expect(isValidBranchName(ok)).toBe(true);
    }
  });

  test("refuses what its isValidBranchName refuses", () => {
    for (const bad of [
      "",
      "a".repeat(201),
      "-main",
      "/main",
      "main/",
      "main.",
      "a//b",
      "a..b",
      "has space",
      "tilde~1",
      "colon:name",
      ".hidden",
      "a/.hidden",
      "topic.lock",
      "a/topic.lock/b",
      "é",
    ]) {
      expect(isValidBranchName(bad)).toBe(false);
    }
  });
});

describe("peopleSummary", () => {
  const grant = (email: string, role: "owner" | "editor" | "user") => ({ principal_type: "invite_email" as const, principal_id: email, role });
  const app = (grants: ReturnType<typeof grant>[], visibility: "restricted" | "org" | "public" = "restricted") => ({
    visibility,
    grants,
    org_domain: "acme.com",
  });

  test("names each person, you as You, and the general access last", () => {
    expect(peopleSummary(app([grant("me@acme.com", "owner")]), "me@acme.com")).toBe("Only you");
    expect(peopleSummary(app([grant("me@acme.com", "owner"), grant("anna@acme.com", "editor"), grant("bob@acme.com", "user")]), "ME@acme.com")).toBe(
      "You (owner), anna@acme.com (editor) and bob@acme.com",
    );
    expect(peopleSummary(app([grant("me@acme.com", "owner")], "org"), "me@acme.com")).toBe("You (owner) and anyone at acme.com");
    expect(peopleSummary(app([grant("boss@acme.com", "owner")], "public"), "me@acme.com")).toBe(
      "boss@acme.com (owner) and anyone with the link",
    );
    expect(peopleSummary(app([], "org"), "me@acme.com")).toBe("Anyone at acme.com");
    expect(peopleSummary(app([]), "me@acme.com")).toBe("Nobody yet");
  });
});
