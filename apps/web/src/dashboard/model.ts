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
    | "empty"
    | "paused"
    | "budget"
    | "archived";
  readonly label: string;
  readonly tone: StatusTone;
  /** What the state means for the people who open the app, in a few plain words ("" when "Live" says it all). */
  readonly hint: string;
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
      return { key: "live", label: "Live", tone: "ok", hint: "" };
    case "asleep":
      return { key: "sleeping", label: "Asleep", tone: "muted", hint: "Wakes in about a minute when someone opens it" };
    case "waking":
      return { key: "waking", label: "Waking up", tone: "warn", hint: "Ready in about a minute" };
    case "restarting":
      return { key: "restarting", label: "Restarting", tone: "warn", hint: "Back in a moment" };
    case "failed":
      return { key: "failed", label: "Not running", tone: "err", hint: "It stopped with an error; its logs say why" };
    case "stopped":
      return { key: "stopped", label: "Stopped", tone: "muted", hint: "Not running right now" };
    default:
      // "updating", and any state this dashboard doesn't know yet (the IAP serves those as "updating" too).
      return { key: "updating", label: "Updating", tone: "warn", hint: "Starting its new version" };
  }
}

/**
 * The plain-language status of an app (no AWS jargon). A container app that is asleep, waking up or restarting is
 * still `state: "active"`; only its `container_state` says what it is doing. Only a container app's: an app that moved
 * to another tier keeps its last `container_state`, which no longer describes it.
 */
export function appStatus(
  app: Pick<AppSummary, "state" | "container_state" | "runtime_tier" | "operator_quarantined"> &
    Partial<Pick<AppSummary, "active_release_id">>,
): AppStatus {
  switch (app.state) {
    case "active":
      // Created, but nothing went live yet (a first deploy that failed, or an app made empty from the CLI or the API).
      if (app.active_release_id === "") {
        return { key: "empty", label: "Not deployed", tone: "muted", hint: "Deploy files to put it online" };
      }
      return activeStatus(app.runtime_tier === "container" ? app.container_state : "");
    case "sleeping":
      return { key: "sleeping", label: "Asleep", tone: "muted", hint: "Wakes in about a minute when someone opens it" };
    case "creating":
      return { key: "creating", label: "Creating", tone: "warn", hint: "Getting its address ready" };
    case "quarantined":
      return {
        key: "paused",
        label: "Paused",
        tone: "err",
        hint: app.operator_quarantined ? "Paused by the Easier team; nobody can open it" : "Nobody can open it until you resume it",
      };
    case "budget_paused":
      return { key: "budget", label: "Budget paused", tone: "err", hint: "It used up its plan's budget; nobody can open it" };
    default:
      return { key: "archived", label: "Archived", tone: "muted", hint: "No longer online" };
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

/**
 * Who can open the app in one sentence, for its Overview: each person (you as "You", roles other than User named),
 * then the general access. "You (owner), anna@acme.com (editor), bob@acme.com and anyone at acme.com".
 */
export function peopleSummary(app: Pick<AppSummary, "visibility" | "grants" | "org_domain">, me: string): string {
  const isMe = (g: AppSummary["grants"][number]) => g.principal_id.toLowerCase() === me.toLowerCase();
  const general =
    app.visibility === "org" ? `anyone at ${app.org_domain}` : app.visibility === "public" ? "anyone with the link" : "";
  if (!general && app.grants.length === 1 && isMe(app.grants[0]!)) return "Only you";
  const parts = app.grants.map((g) => {
    const who = isMe(g) ? "You" : g.principal_id;
    return g.role === "user" ? who : `${who} (${g.role})`;
  });
  // Only the general access starts with a word to capitalize; an email never is.
  if (general) parts.push(parts.length === 0 ? general[0]!.toUpperCase() + general.slice(1) : general);
  if (parts.length === 0) return "Nobody yet";
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** What happens when someone opens the app, for the share dialog's "Check what someone sees". */
export interface ViewerPreview {
  readonly outcome: "blocked" | "owner" | "opens" | "signs_in" | "needs_access";
  /** One line, e.g. "sarah@acme.com can open it". */
  readonly title: string;
  /** What they see, step by step, in plain words. */
  readonly detail: string;
}

/**
 * What a person with this email sees when they open the app's link, worked out from what the share dialog already
 * shows (the app's general access and its people), the same way the IAP decides (`EvaluateRole`): a grant for their
 * email, then everyone at the organization, then anyone with the link. A paused app (quarantined or budget-paused) is
 * refused before any of that (the IAP checks those states first), whoever asks. Nothing is opened or impersonated.
 * Null while the email isn't one.
 */
export function viewerPreview(
  app: Pick<AppSummary, "state" | "operator_quarantined" | "visibility" | "grants" | "org_domain" | "owner_email">,
  rawEmail: string,
): ViewerPreview | null {
  const email = rawEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  switch (app.state) {
    case "quarantined":
    case "budget_paused":
      return { outcome: "blocked", title: "Nobody can open it while it's paused", detail: `${appStatus(app).hint}.` };
    // A deleted app's route is gone from the IAP. An archived one isn't refused by state: it's decided like any other.
    case "deleted":
      return { outcome: "blocked", title: "Nobody can open it: it's been deleted", detail: "Its address no longer opens anything." };
  }
  if (email === app.owner_email.toLowerCase()) {
    return { outcome: "owner", title: "That's the owner", detail: "The owner can always open the app and change who else can." };
  }
  if (app.visibility === "public") {
    return { outcome: "opens", title: `${email} can open it`, detail: "Anyone can open it right away, without signing in." };
  }
  // People are added by email (`invite_email` grants); a `user` grant names an account id, not an email.
  const grant = app.grants.find((g) => g.principal_type === "invite_email" && g.principal_id.toLowerCase() === email);
  if (grant) {
    const role = grant.role === "editor" ? "an editor" : grant.role === "owner" ? "an owner" : "a user";
    return {
      outcome: "signs_in",
      title: `${email} can open it`,
      detail: `They sign in with ${email}, then the app opens. They were added as ${role}.`,
    };
  }
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (app.visibility === "org" && app.org_domain && domain === app.org_domain.toLowerCase()) {
    return {
      outcome: "signs_in",
      title: `${email} can open it`,
      detail: `They sign in with their ${app.org_domain} email, then the app opens. Everyone at ${app.org_domain} can.`,
    };
  }
  return {
    outcome: "needs_access",
    title: `${email} can't open it yet`,
    detail:
      "After signing in they see a “You need access” page with a Request access button, which asks you. Add them above to let them straight in.",
  };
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

/** A repository the person can link (`GET /v1/github`). */
export interface GithubRepository {
  readonly id: number;
  readonly full_name: string;
  readonly private: boolean;
  readonly default_branch: string;
}

/** `GET /v1/github`: whether GitHub deploys are on here, the person's connection and the repositories they can link. */
export interface GithubState {
  readonly enabled: boolean;
  readonly install_url?: string;
  readonly connect_url?: string;
  /** Whether a repository with a `build` script is built on Easier (in an isolated build); else it is refused. */
  readonly static_builds?: boolean;
  readonly connection: { readonly login: string; readonly connected_at: string } | null;
  readonly repositories: readonly GithubRepository[];
}

/** The slug a connected repository suggests ("acme/kpi-board" → "kpi-board"). */
export function slugFromRepository(fullName: string): string {
  return slugify(fullName.split("/").pop() ?? "");
}

/**
 * The repositories matching a search, for the New app dialog's list: every word of `query` must appear in
 * "owner/name" (case-insensitive). At most `limit` are returned; `total` counts all the matches.
 */
export function filterRepositories<T extends { readonly full_name: string }>(
  repos: readonly T[],
  query: string,
  limit = 50,
  /** The chosen repository: always shown (first when the search or the cap would hide it), so the choice stays visible. */
  pinned: T | null = null,
): { readonly shown: readonly T[]; readonly total: number } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = words.length ? repos.filter((r) => words.every((w) => r.full_name.toLowerCase().includes(w))) : repos;
  const shown = matches.slice(0, limit);
  if (pinned && !shown.some((r) => r.full_name === pinned.full_name)) shown.unshift(pinned);
  return { shown, total: matches.length };
}

/**
 * Whether `name` is a branch name the control plane accepts when linking an app (`PUT /v1/apps/:id/github`): the same
 * rules as its `isValidBranchName` (apps/control-plane/src/routes/github.ts), so a typo is caught before an app is created.
 */
export function isValidBranchName(name: string): boolean {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(name)) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.includes("//") || name.includes("..")) return false;
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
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

export const DASHBOARD_PATHS = ["/apps", "/shared", "/templates", "/approvals", "/connectors", "/environments", "/settings", "/ops"] as const;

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

/** One limit of the account's plan, from `GET /v1/me/usage`. */
export interface UsageLimit {
  readonly name: string;
  readonly label: string;
  readonly unit: "count" | "bytes" | "minutes";
  readonly used: number;
  readonly max: number;
  readonly window: "rolling_24h" | "calendar_month" | null;
  readonly resets_at: string | null;
  readonly note?: string;
}

/** The account's subscription (`GET /v1/me/usage` `billing`): present while billing is on, or once it had one. */
export interface BillingSummary {
  /** Checkout and the billing portal are available. */
  readonly enabled: boolean;
  readonly status: "" | "active" | "past_due" | "ended";
  readonly period_end: string | null;
  readonly cancel_at_period_end: boolean;
  /** Until when Pro limits stay after a failed payment or the subscription's end. */
  readonly grace_until: string | null;
  readonly interval: "" | "month" | "year";
  /**
   * A Polar customer of ours (a subscription recorded in any state, e.g. an incomplete one whose payment needs fixing):
   * the billing portal is available.
   */
  readonly customer?: boolean;
  /** What checkout offers ("year" only when a yearly price is set up). */
  readonly intervals: readonly ("month" | "year")[];
  /** Pro's limits, from the API's plan data (present while billing is on). */
  readonly pro?: { readonly name: string; readonly limits: Readonly<Record<string, number>> };
}

export interface UsageReport {
  readonly plan: { readonly id: string; readonly name: string };
  readonly limits: readonly UsageLimit[];
  readonly upgrade_url?: string;
  /** "pro": the account can upgrade itself (billing on; on Free, or on Pro whose subscription ended). */
  readonly upgrade_plan?: "pro";
  readonly billing?: BillingSummary;
}

/**
 * Pro's prices, for display only (the API doesn't provide them; Polar's products charge them): the one place to change
 * when the Polar products' prices change. The yearly one is shown only when a yearly product is configured.
 */
export const PRO_PRICES = { month: "$12", year: "$120" } as const;

/** The tax line wherever a price is shown (Polar, the merchant of record, adds VAT depending on the buyer's country). */
export const VAT_NOTE = "VAT may be added at checkout depending on your country.";

/** Whether the person can start a checkout: billing on and Free, or Pro whose subscription ended (its grace period). */
export function canUpgrade(report: Pick<UsageReport, "plan" | "billing">): boolean {
  const b = report.billing;
  if (!b?.enabled) return false;
  return report.plan.id === "free" || (report.plan.id === "pro" && b.status === "ended");
}

/**
 * Whether Settings offers "Manage billing" (the billing portal): billing on and the person is a Polar customer of ours,
 * whatever their subscription's state (a failed payment has its own "Update payment method" instead).
 */
export function canManageBilling(report: Pick<UsageReport, "billing">): boolean {
  const b = report.billing;
  return !!b?.enabled && (!!b.customer || !!b.status) && b.status !== "past_due";
}

const count = (n: number, one: string, many = `${one}s`) =>
  n === 1 ? `one ${one}` : `${n.toLocaleString("en-US")} ${many}`;

/** Pro's limits in a sentence, from the API's plan data: "100 apps, 200 deploys a day, … and one always-on app." */
export function proLimitsText(limits: Readonly<Record<string, number>>): string {
  const parts: string[] = [];
  const has = (k: string) => typeof limits[k] === "number";
  if (has("active_apps")) parts.push(count(limits["active_apps"]!, "app"));
  if (has("deploys_per_day")) parts.push(`${count(limits["deploys_per_day"]!, "deploy")} a day`);
  if (has("build_minutes_per_month")) parts.push(count(limits["build_minutes_per_month"]!, "build minute"));
  if (has("storage_bytes")) parts.push(amount("bytes", limits["storage_bytes"]!));
  if (has("public_apps")) parts.push(count(limits["public_apps"]!, "public app"));
  if (has("always_on_apps") && limits["always_on_apps"]! > 0) parts.push(count(limits["always_on_apps"]!, "always-on app"));
  if (parts.length === 0) return "";
  return parts.length === 1 ? `${parts[0]}.` : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}.`;
}

const longDate = (iso: string, locale?: string) => new Date(iso).toLocaleDateString(locale, { dateStyle: "long" });

/**
 * The subscription in plain words, after "You're on the Pro plan" (null: nothing to add): when it renews or ends, a
 * failed payment's grace period, or an ended subscription.
 */
export function billingStatusText(report: Pick<UsageReport, "plan" | "billing">, locale?: string): string | null {
  const b = report.billing;
  if (!b || !b.status) return null;
  const per = b.interval === "year" ? "Billed yearly" : b.interval === "month" ? "Billed monthly" : "";
  switch (b.status) {
    case "active":
      if (!b.period_end) return per ? `${per}.` : null;
      return b.cancel_at_period_end
        ? `Canceled: Pro ends on ${longDate(b.period_end, locale)}.`
        : `${per ? `${per}; renews` : "Renews"} on ${longDate(b.period_end, locale)}.`;
    case "past_due":
      return b.grace_until
        ? `A payment failed. Pro limits stay until ${longDate(b.grace_until, locale)}; update your payment method to keep Pro.`
        : "A payment failed; update your payment method to keep Pro.";
    case "ended":
      if (b.grace_until) return `Your subscription ended. Pro limits stay until ${longDate(b.grace_until, locale)}.`;
      return report.plan.id === "free" ? "Your Pro subscription ended." : null;
  }
}

/**
 * The subscription's state as a short badge next to the plan's name (null: nothing to show, e.g. Free without a
 * subscription, or an operator's plan).
 */
export function planStatusBadge(
  report: Pick<UsageReport, "billing">,
): { readonly label: string; readonly tone: "ok" | "warn" | "err" | "muted" } | null {
  switch (report.billing?.status) {
    case "active":
      return report.billing.cancel_at_period_end ? { label: "Canceled", tone: "warn" } : { label: "Active", tone: "ok" };
    case "past_due":
      return { label: "Payment failed", tone: "err" };
    case "ended":
      return { label: "Ended", tone: "muted" };
    default:
      return null;
  }
}

/**
 * Settings → Usage shows the limits in these groups, in this order. A limit the API adds later and that isn't listed
 * here still shows, under "Other".
 */
export const USAGE_GROUPS: readonly { readonly title: string; readonly names: readonly string[] }[] = [
  { title: "Apps", names: ["active_apps", "public_apps", "previews"] },
  { title: "Deploys and storage", names: ["deploys_per_day", "build_minutes_per_month", "storage_bytes"] },
  { title: "Running", names: ["awake_containers", "always_on_apps", "scheduled_crons"] },
];

/** The limits in their `USAGE_GROUPS`, empty groups left out, anything unlisted last under "Other". */
export function groupUsage<L extends Pick<UsageLimit, "name">>(
  limits: readonly L[],
): { readonly title: string; readonly limits: readonly L[] }[] {
  const known = new Set(USAGE_GROUPS.flatMap((g) => g.names));
  const groups = USAGE_GROUPS.map((g) => ({
    title: g.title,
    limits: g.names.flatMap((name) => limits.filter((l) => l.name === name)),
  }));
  groups.push({ title: "Other", limits: limits.filter((l) => !known.has(l.name)) });
  return groups.filter((g) => g.limits.length > 0);
}

/** A limit the plan doesn't include and that nothing uses (always-on apps on Free): neither reached nor advised. */
export function notIncluded(limit: Pick<UsageLimit, "used" | "max"> & { readonly name?: string }): boolean {
  return limit.name === "always_on_apps" && limit.max === 0 && limit.used === 0;
}

function amount(unit: UsageLimit["unit"], value: number): string {
  if (unit === "minutes") return `${value} min`;
  if (unit !== "bytes") return String(value);
  if (value >= 1024 ** 3) return `${Number((value / 1024 ** 3).toFixed(2))} GB`;
  if (value >= 1024 ** 2) return `${Number((value / 1024 ** 2).toFixed(1))} MB`;
  return `${Math.ceil(value / 1024)} KB`;
}

/** "3 of 10", "12 min of 120 min", "1.5 MB of 1 GB". */
export function usageAmount(limit: Pick<UsageLimit, "unit" | "used" | "max">): string {
  return `${amount(limit.unit, limit.used)} of ${amount(limit.unit, limit.max)}`;
}

/**
 * The used and allowed amounts on their own, for a usage tile ("2,410" of "3,000 min", "1.2 GB" of "20 GB"): counts
 * and minutes with thousands separators, the unit only on the allowed amount when both share it.
 */
export function usageParts(limit: Pick<UsageLimit, "unit" | "used" | "max">): { readonly used: string; readonly max: string } {
  if (limit.unit === "bytes") return { used: amount("bytes", limit.used), max: amount("bytes", limit.max) };
  const n = (v: number) => v.toLocaleString("en-US");
  return limit.unit === "minutes"
    ? { used: n(limit.used), max: `${n(limit.max)} min` }
    : { used: n(limit.used), max: n(limit.max) };
}

/** Ok below 80%, warn from 80%, err once the limit is reached. */
export function usageTone(limit: Pick<UsageLimit, "used" | "max"> & { readonly name?: string }): "ok" | "warn" | "err" {
  if (notIncluded(limit)) return "ok";
  if (limit.used >= limit.max) return "err";
  return limit.used >= limit.max * 0.8 ? "warn" : "ok";
}

/** What to do once a limit is reached, in plain words (null while it isn't). */
export function usageAdvice(limit: UsageLimit, locale?: string): string | null {
  if (limit.used < limit.max || notIncluded(limit)) return null;
  const at = limit.resets_at ? new Date(limit.resets_at) : null;
  switch (limit.name) {
    case "active_apps":
      return "Delete an app you no longer need to create another.";
    case "deploys_per_day":
      return at
        ? `You can deploy again at ${at.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}.`
        : "You can deploy again within 24 hours.";
    case "build_minutes_per_month":
      return `Server apps can't be built until ${at ? at.toLocaleDateString(locale, { dateStyle: "medium" }) : "next month"}; static deploys still work.`;
    case "storage_bytes":
      return "Delete apps you no longer need to free space.";
    case "public_apps":
      return "Make an app private, or share it with your organization or specific people instead.";
    case "awake_containers":
      return "Let an app sleep, or pause one, before waking another.";
    case "previews":
      return "Close or merge a pull request (its preview goes with it) to get a new preview.";
    case "always_on_apps":
      return "Turn always on off for an app before keeping another awake.";
    case "scheduled_crons":
      return "Remove a cron from an app's easier.toml (and deploy it) before adding more.";
    default:
      return "Limit reached.";
  }
}

/** One run of a cron, scheduled or "Run now" (`GET /v1/apps/:id/status`, `crons[].recent_runs`). */
export interface CronRun {
  readonly trigger: "schedule" | "manual";
  readonly status: "running" | "succeeded" | "failed" | "missed";
  readonly scheduled_at: string | null;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly http_status: number | null;
  readonly duration_ms: number;
  readonly detail: string | null;
  readonly actor_email: string | null;
}

/** A cron's schedule in EventBridge, when crons run on schedule here (`crons[].schedule`). */
export interface CronScheduleState {
  readonly state: "pending" | "active" | "error" | "not_scheduled";
  readonly expression?: string;
  readonly timezone?: string;
  readonly error?: string | null;
  readonly reason?: string;
  /** Not scheduled because the owner's plan doesn't allow it (too frequent, or too many crons). */
  readonly over_plan?: boolean;
}

/** How a run went, in a word, and its tone. */
export function cronRunStatus(run: Pick<CronRun, "status">): { readonly tone: "ok" | "warn" | "err" | "muted"; readonly label: string } {
  switch (run.status) {
    case "succeeded":
      return { tone: "ok", label: "Succeeded" };
    case "failed":
      return { tone: "err", label: "Failed" };
    case "missed":
      return { tone: "warn", label: "Missed" };
    default:
      return { tone: "muted", label: "Running" };
  }
}

/** "Scheduled · HTTP 200 · 120 ms", "Run now by alice@acme.com · HTTP 500 · 2.1 s", "Scheduled". */
export function cronRunSummary(run: CronRun): string {
  const parts = [run.trigger === "manual" ? `Run now${run.actor_email ? ` by ${run.actor_email}` : ""}` : "Scheduled"];
  if (run.http_status) parts.push(`HTTP ${run.http_status}`);
  if (run.status !== "running" && run.status !== "missed" && run.duration_ms > 0) {
    parts.push(run.duration_ms < 1000 ? `${run.duration_ms} ms` : `${(run.duration_ms / 1000).toFixed(1)} s`);
  }
  return parts.join(" · ");
}

/** When a run was for: its scheduled time, else when it started. */
export function cronRunTime(run: Pick<CronRun, "scheduled_at" | "started_at">): string | null {
  return run.scheduled_at ?? run.started_at;
}

/** The schedule's badge: whether the cron runs on its own, and why not. */
export function cronScheduleBadge(schedule: CronScheduleState): {
  readonly tone: "ok" | "warn" | "err" | "muted";
  readonly label: string;
  readonly detail: string | null;
} {
  switch (schedule.state) {
    case "active":
      return { tone: "ok", label: "Scheduled", detail: null };
    case "pending":
      return { tone: "muted", label: "Scheduling…", detail: null };
    case "error":
      return { tone: "err", label: "Not scheduled", detail: schedule.error ? `Scheduling failed (retried): ${schedule.error}` : null };
    default:
      return {
        tone: schedule.over_plan ? "warn" : "muted",
        label: schedule.over_plan ? "Not scheduled: over plan" : "Not scheduled",
        detail: schedule.reason ?? null,
      };
  }
}
