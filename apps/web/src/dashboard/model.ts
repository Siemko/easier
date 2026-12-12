/** Pure view-model helpers for the dashboard (no DOM, no API), unit-tested in model.test.ts. */
import type { AppSummary } from "../apps.ts";

export type StatusTone = "ok" | "warn" | "err" | "muted" | "pink";

export interface AppStatus {
  readonly key:
    | "live"
    | "sleeping"
    | "waking"
    | "updating"
    | "restarting"
    | "failed"
    | "stopped"
    | "creating"
    | "paused"
    | "budget"
    | "archived";
  readonly label: string;
  readonly tone: StatusTone;
}

/**
 * What an active app is doing, from its `container_state` (the Control Plane's container states; "" for apps that
 * don't run in a container). Worded like the app page's Runtime hint (`containerStateHint`).
 */
function activeStatus(containerState: AppSummary["container_state"]): AppStatus {
  switch (containerState) {
    case undefined:
    case "":
    case "running":
      return { key: "live", label: "Live", tone: "ok" };
    case "asleep":
      return { key: "sleeping", label: "Asleep", tone: "muted" };
    case "waking":
      return { key: "waking", label: "Waking up", tone: "warn" };
    case "restarting":
      return { key: "restarting", label: "Restarting", tone: "warn" };
    case "failed":
      return { key: "failed", label: "Not running", tone: "err" };
    case "stopped":
      return { key: "stopped", label: "Stopped", tone: "muted" };
    default:
      // "updating", and any state this dashboard doesn't know yet (the IAP serves those as "updating" too).
      return { key: "updating", label: "Updating", tone: "warn" };
  }
}

/**
 * The plain-language status of an app (no AWS jargon). A container app that is asleep, waking up or restarting is
 * still `state: "active"`; only its `container_state` says what it is doing. Only a container app's: an app that moved
 * to another tier keeps its last `container_state`, which no longer describes it.
 */
export function appStatus(app: Pick<AppSummary, "state" | "container_state" | "runtime_tier">): AppStatus {
  switch (app.state) {
    case "active":
      return activeStatus(app.runtime_tier === "container" ? app.container_state : "");
    case "sleeping":
      return { key: "sleeping", label: "Asleep", tone: "muted" };
    case "creating":
      return { key: "creating", label: "Creating", tone: "warn" };
    case "quarantined":
      return { key: "paused", label: "Paused", tone: "err" };
    case "budget_paused":
      return { key: "budget", label: "Budget paused", tone: "err" };
    default:
      return { key: "archived", label: "Archived", tone: "muted" };
  }
}

/**
 * The store reconciles apps by `id`, and reconcile's key also matches nested arrays: each grant gets one (its
 * principal), so a person removed elsewhere drops their own row instead of relabelling another person's.
 */
export function withGrantKeys<T extends Pick<AppSummary, "grants">>(apps: readonly T[]): T[] {
  return apps.map((a) => ({ ...a, grants: a.grants.map((g) => ({ ...g, id: `${g.principal_type}:${g.principal_id}` })) }));
}

/** Who can open the app, the way the share dialog says it: "Only you", "3 people", "Anyone at acme.com", "Public". */
export function accessLabel(app: Pick<AppSummary, "visibility" | "grants" | "org_domain">): string {
  if (app.visibility === "public") return "Anyone with the link";
  if (app.visibility === "org") return `Anyone at ${app.org_domain}`;
  const people = app.grants.length;
  return people <= 1 ? "Only you" : `${people} people`;
}

export function runtimeLabel(app: Pick<AppSummary, "runtime_tier" | "db_engine">): string {
  const tier = app.runtime_tier ?? "static";
  return app.db_engine && app.db_engine !== "none" ? `${tier} · ${app.db_engine}` : tier;
}

/** What a container app's task is doing, in plain words (the app page's Runtime hint). */
export function containerStateHint(state: string | null | undefined): string | undefined {
  switch (state) {
    case "running":
      return "Running";
    case "asleep":
      return "Asleep — wakes on the next visit, in about a minute";
    case "waking":
      return "Waking up — ready in about a minute";
    case "updating":
      return "Starting its new version";
    case "restarting":
      return "Restarting";
    case "failed":
      return "Not running";
    case "stopped":
      return "Stopped";
    default:
      return undefined;
  }
}

export function canManage(app: Pick<AppSummary, "role">): boolean {
  return app.role === "owner" || app.role === "editor";
}

export type StatusFilter = "all" | "live" | "sleeping" | "paused";

export function filterApps(
  apps: readonly AppSummary[],
  query: string,
  status: StatusFilter,
): readonly AppSummary[] {
  const q = query.trim().toLowerCase();
  return apps.filter((a) => {
    if (q && !a.slug.toLowerCase().includes(q) && !a.hostname.toLowerCase().includes(q) && !a.owner_email.toLowerCase().includes(q)) {
      return false;
    }
    if (status === "all") return true;
    const key = appStatus(a).key;
    if (status === "paused") return key === "paused" || key === "budget";
    if (status === "sleeping") return key === "sleeping" || key === "waking";
    return key === status;
  });
}

/** A valid app slug from free text (lowercase, digits and dashes, 3–40 chars), or "" when nothing usable is left. */
export function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/\.(zip|html?)$/i, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

/** The slug a GitHub repo URL suggests ("https://github.com/acme/kpi-board.git" → "kpi-board"). */
export function slugFromRepoUrl(url: string): string {
  const last = url.trim().replace(/\/+$/, "").split("/").pop() ?? "";
  return slugify(last.replace(/\.git$/, ""));
}

export function isGithubRepoUrl(url: string): boolean {
  return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(url.trim().replace(/\.git$/, ""));
}

export type AppTab = "overview" | "releases" | "logs" | "config" | "data" | "jobs" | "settings";
export const APP_TABS: readonly AppTab[] = ["overview", "releases", "logs", "config", "data", "jobs", "settings"];

export function parseAppTab(value: string | undefined | null): AppTab {
  return APP_TABS.includes(value as AppTab) ? (value as AppTab) : "overview";
}

/**
 * Where a signed-in visit to `/` should land. Links the Control Plane sends keep working: `/?approve=<id>` (approval
 * emails) opens Approvals with that request highlighted, `/?app=<id>` (an app's secrets link) opens its config.
 */
export function landingRedirect(search: string): string {
  const params = new URLSearchParams(search);
  const approve = params.get("approve");
  if (approve) return `/approvals?approve=${encodeURIComponent(approve)}`;
  const app = params.get("app");
  if (app) return `/apps/${encodeURIComponent(app)}?tab=config`;
  return "/apps";
}

export const DASHBOARD_PATHS = ["/apps", "/shared", "/approvals", "/connectors", "/environments", "/settings"] as const;

export function isDashboardPath(pathname: string): boolean {
  return DASHBOARD_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Where to continue after signing in, for a dashboard link opened while signed out (`null`: nowhere in particular).
 * The Control Plane's root links (`/?approve=…`, `/?app=…`) resolve to their dashboard pages first; anything else
 * must already be a dashboard path, so the stored path can never point off the dashboard.
 */
export function signedOutReturnPath(pathname: string, search: string): string | null {
  if (pathname === "/") {
    const params = new URLSearchParams(search);
    return params.get("approve") || params.get("app") ? landingRedirect(search) : null;
  }
  return isDashboardPath(pathname) ? `${pathname}${search}` : null;
}
