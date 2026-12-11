/** Pure view-model helpers for the dashboard (no DOM, no API), unit-tested in model.test.ts. */
import type { AppSummary } from "../apps.ts";

export type StatusTone = "ok" | "warn" | "err" | "muted" | "pink";

export interface AppStatus {
  readonly key: "live" | "sleeping" | "creating" | "paused" | "budget" | "archived";
  readonly label: string;
  readonly tone: StatusTone;
}

/** The plain-language status of an app (no AWS jargon). */
export function appStatus(app: Pick<AppSummary, "state">): AppStatus {
  switch (app.state) {
    case "active":
      return { key: "live", label: "Live", tone: "ok" };
    case "sleeping":
      return { key: "sleeping", label: "Sleeping", tone: "muted" };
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
