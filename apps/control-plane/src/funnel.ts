import type { DbQueries } from "./db/adapter.ts";
import { SMOKE_EMAIL } from "./smoke-account.ts";
import { VIEWER_FIRST_VISIT } from "./store/activation.ts";
import { DAY7_WINDOW } from "./store/users.ts";

/**
 * The activation funnel (docs/operations/funnel.md): sign-up → first deploy → first share → first viewer visit →
 * active on day 7, and the time to the first shared URL, per week and per sign-up cohort, split by the channel of each
 * user's first deploy. Computed from what the control plane already records (users, releases, the audit log); it only
 * reads. The report is aggregate (counts and durations); the per-user drill-down is for operators only.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const WEEK_MS = 7 * DAY_MS;
export const MAX_WEEKS = 52;

/** The channel of a user's first deploy; `none` until they deploy. */
export type FunnelChannel = "dashboard" | "cli" | "agent" | "git" | "unknown" | "none";
export const FUNNEL_CHANNELS: readonly FunnelChannel[] = ["dashboard", "cli", "agent", "git", "unknown", "none"];

/** Monday 00:00 UTC of the week containing `at`. */
export function weekStart(at: number): number {
  const d = new Date(at);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return midnight - ((d.getUTCDay() + 6) % 7) * DAY_MS;
}

export interface DurationStats {
  readonly n: number;
  /** Nearest-rank percentiles, in milliseconds (null when n is 0). */
  readonly p50Ms: number | null;
  readonly p90Ms: number | null;
}

/** Nearest-rank percentile: the smallest value with at least p% of the values at or below it. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export function durationStats(values: readonly number[]): DurationStats {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, p50Ms: percentile(sorted, 50), p90Ms: percentile(sorted, 90) };
}

export type Day7 = "active" | "inactive" | "pending";

/** One user's milestones (epoch ms; null: not reached by `asOf`). */
export interface UserFacts {
  readonly userId: string;
  readonly email: string;
  readonly signedUpAt: number;
  readonly channel: FunnelChannel;
  readonly firstDeployAt: number | null;
  readonly firstShareAt: number | null;
  /** The first moment one of their apps was both live and shared. */
  readonly firstSharedUrlAt: number | null;
  /** When the deploy that put that app live started (its release was created). */
  readonly sharedUrlDeployStartAt: number | null;
  readonly firstViewerVisitAt: number | null;
  readonly day7: Day7;
}

export interface Tally {
  readonly signups: number;
  readonly deployed: number;
  readonly shared: number;
  readonly viewerVisited: number;
  /** eligible: users whose day-7 window has closed (weekly rows: closed in that week). */
  readonly day7: { readonly eligible: number; readonly active: number };
  readonly sharedUrl: { readonly fromSignup: DurationStats; readonly fromDeployStart: DurationStats };
}

export interface WeekRow extends Tally {
  /** Monday (UTC), YYYY-MM-DD. */
  readonly week: string;
  readonly byChannel: Partial<Record<FunnelChannel, Tally>>;
}

export interface CohortRow extends WeekRow {
  /** Users whose day-7 window hasn't closed yet. */
  readonly day7Pending: number;
}

export interface DrilldownRow {
  readonly email: string;
  readonly cohort: string;
  readonly channel: FunnelChannel;
  readonly signedUpAt: string;
  readonly firstDeployAt: string | null;
  readonly firstShareAt: string | null;
  readonly firstSharedUrlAt: string | null;
  readonly firstViewerVisitAt: string | null;
  readonly day7: Day7;
}

export interface FunnelReport {
  readonly asOf: string;
  /** The complete weeks reported, oldest first (Monday 00:00 UTC to the next Monday). */
  readonly from: string;
  readonly to: string;
  /** Accounts left out: the smoke account, service accounts and operators (a count only). */
  readonly excludedAccounts: number;
  /** Each user's milestone counted in the week it happened. */
  readonly weekly: readonly WeekRow[];
  /** Users by the week they signed up, and how far each cohort got by `asOf`. */
  readonly cohorts: readonly CohortRow[];
  /** All the cohorts above together, and by channel. */
  readonly totals: CohortRow;
  /** Every cohort user's milestones: operators only, on request. */
  readonly drilldown?: readonly DrilldownRow[];
}

export interface FunnelOptions {
  readonly asOf: number;
  /** Complete weeks before the one containing `asOf` (1–52). */
  readonly weeks: number;
  /** Operator emails (lowercase), left out of the funnel. */
  readonly operators: ReadonlySet<string>;
  readonly drilldown?: boolean;
}

const ms = (iso: unknown): number | null => {
  if (iso === null || iso === undefined || iso === "") return null;
  const t = Date.parse(String(iso));
  return Number.isFinite(t) ? t : null;
};
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const earliest = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));

function releaseChannel(channel: string, actorType: string): FunnelChannel {
  if (channel === "dashboard" || channel === "cli" || channel === "agent") return channel;
  if (actorType === "agent") return "agent";
  if (actorType === "git") return "git";
  return "unknown";
}

/** A sharing change that widens access: a grant to someone else, or the visibility set to org or public. */
function widens(metadataJson: string, ownerEmail: string): boolean {
  let meta: { visibility?: unknown; grant?: { email?: unknown } | null };
  try {
    meta = JSON.parse(metadataJson) ?? {};
  } catch {
    return false;
  }
  if (meta.visibility === "org" || meta.visibility === "public") return true;
  const grantee = typeof meta.grant?.email === "string" ? meta.grant.email.trim().toLowerCase() : "";
  return grantee !== "" && grantee !== ownerEmail.toLowerCase();
}

interface AppFacts {
  ownerUserId: string;
  ownerEmail: string;
  firstActivationAt: number | null;
  firstReleaseStartAt: number | null;
  firstChannel: FunnelChannel;
  firstShareAt: number | null;
  firstViewerVisitAt: number | null;
}

/** Every non-excluded user's milestones as of `asOf`, plus how many accounts were excluded. */
export async function loadUserFacts(
  q: DbQueries,
  options: { readonly asOf: number; readonly operators: ReadonlySet<string>; readonly activitySince: number },
): Promise<{ readonly users: UserFacts[]; readonly excludedAccounts: number }> {
  const { asOf } = options;
  const before = (t: number | null) => t !== null && t < asOf;
  const excludedEmails = new Set([SMOKE_EMAIL, ...options.operators]);
  for (const row of await q.all<{ email: string }>("SELECT email FROM service_accounts")) {
    excludedEmails.add(String(row.email).toLowerCase());
  }

  const apps = new Map<string, AppFacts>();
  for (const row of await q.all<Record<string, unknown>>("SELECT id, owner_user_id, owner_email FROM apps")) {
    apps.set(String(row["id"]), {
      ownerUserId: String(row["owner_user_id"]),
      ownerEmail: String(row["owner_email"] ?? ""),
      firstActivationAt: null,
      firstReleaseStartAt: null,
      firstChannel: "unknown",
      firstShareAt: null,
      firstViewerVisitAt: null,
    });
  }

  // Each app's first activation: the release that first went live, when its deploy started, and how it came in.
  const releases = await q.all<Record<string, unknown>>(
    "SELECT app_id, created_at, activated_at, actor_type, channel FROM releases WHERE activated_at IS NOT NULL",
  );
  for (const r of releases) {
    const app = apps.get(String(r["app_id"]));
    const activatedAt = ms(r["activated_at"]);
    if (!app || !before(activatedAt)) continue;
    const startedAt = ms(r["created_at"]) ?? activatedAt!;
    if (
      app.firstActivationAt === null ||
      activatedAt! < app.firstActivationAt ||
      (activatedAt === app.firstActivationAt && startedAt < app.firstReleaseStartAt!)
    ) {
      app.firstActivationAt = activatedAt;
      app.firstReleaseStartAt = startedAt;
      app.firstChannel = releaseChannel(String(r["channel"] ?? ""), String(r["actor_type"] ?? ""));
    }
  }

  const shares = await q.all<Record<string, unknown>>(
    "SELECT app_id, metadata_json, created_at FROM audit_events WHERE event_type = 'app.share.updated'",
  );
  for (const s of shares) {
    const app = apps.get(String(s["app_id"]));
    const at = ms(s["created_at"]);
    if (!app || !before(at) || !widens(String(s["metadata_json"] ?? "{}"), app.ownerEmail)) continue;
    app.firstShareAt = earliest(app.firstShareAt, at);
  }

  const visits = await q.all<Record<string, unknown>>(
    "SELECT app_id, MIN(created_at) AS at FROM audit_events WHERE event_type = ? GROUP BY app_id",
    VIEWER_FIRST_VISIT,
  );
  for (const v of visits) {
    const app = apps.get(String(v["app_id"]));
    const at = ms(v["at"]);
    if (app && before(at)) app.firstViewerVisitAt = at;
  }

  // Day-7 activity of users whose window may fall in the report: their own deploys and audited actions (requests are
  // in users.active_d7_at).
  const sinceIso = new Date(options.activitySince).toISOString();
  const activity = new Map<string, number[]>();
  const noteActivity = (key: string, at: number | null) => {
    if (!before(at)) return;
    const list = activity.get(key) ?? [];
    list.push(at!);
    activity.set(key, list);
  };
  for (const r of await q.all<Record<string, unknown>>(
    "SELECT created_by, created_at FROM releases WHERE created_at >= ?",
    sinceIso,
  )) {
    noteActivity(`id:${String(r["created_by"])}`, ms(r["created_at"]));
  }
  for (const e of await q.all<Record<string, unknown>>(
    "SELECT actor_email, created_at FROM audit_events WHERE actor_type IN ('human', 'agent') AND created_at >= ?",
    sinceIso,
  )) {
    noteActivity(`email:${String(e["actor_email"]).toLowerCase()}`, ms(e["created_at"]));
  }

  const appsByOwner = new Map<string, AppFacts[]>();
  for (const app of apps.values()) {
    const list = appsByOwner.get(app.ownerUserId) ?? [];
    list.push(app);
    appsByOwner.set(app.ownerUserId, list);
  }

  const users: UserFacts[] = [];
  let excludedAccounts = 0;
  for (const row of await q.all<Record<string, unknown>>("SELECT id, email, created_at, active_d7_at FROM users")) {
    const userId = String(row["id"]);
    const email = String(row["email"]).toLowerCase();
    const signedUpAt = ms(row["created_at"]);
    if (signedUpAt === null || signedUpAt >= asOf) continue;
    if (excludedEmails.has(email)) {
      excludedAccounts++;
      continue;
    }
    let firstDeployAt: number | null = null;
    let channel: FunnelChannel = "none";
    let firstShareAt: number | null = null;
    let firstViewerVisitAt: number | null = null;
    let firstSharedUrlAt: number | null = null;
    let sharedUrlDeployStartAt: number | null = null;
    for (const app of appsByOwner.get(userId) ?? []) {
      if (app.firstActivationAt !== null && (firstDeployAt === null || app.firstActivationAt < firstDeployAt)) {
        firstDeployAt = app.firstActivationAt;
        channel = app.firstChannel;
      }
      firstShareAt = earliest(firstShareAt, app.firstShareAt);
      firstViewerVisitAt = earliest(firstViewerVisitAt, app.firstViewerVisitAt);
      if (app.firstActivationAt !== null && app.firstShareAt !== null) {
        const sharedUrlAt = Math.max(app.firstActivationAt, app.firstShareAt);
        if (firstSharedUrlAt === null || sharedUrlAt < firstSharedUrlAt) {
          firstSharedUrlAt = sharedUrlAt;
          sharedUrlDeployStartAt = app.firstReleaseStartAt;
        }
      }
    }
    const windowStart = signedUpAt + DAY7_WINDOW.startMs;
    const windowEnd = signedUpAt + DAY7_WINDOW.endMs;
    const inWindow = (t: number) => t >= windowStart && t < windowEnd;
    const activeD7At = Number(row["active_d7_at"] ?? 0);
    const active =
      (activeD7At > 0 && inWindow(activeD7At) && activeD7At < asOf) ||
      (activity.get(`id:${userId}`) ?? []).some(inWindow) ||
      (activity.get(`email:${email}`) ?? []).some(inWindow);
    users.push({
      userId,
      email,
      signedUpAt,
      channel,
      firstDeployAt,
      firstShareAt,
      firstSharedUrlAt,
      sharedUrlDeployStartAt,
      firstViewerVisitAt,
      day7: windowEnd > asOf ? "pending" : active ? "active" : "inactive",
    });
  }
  return { users, excludedAccounts };
}

function sharedUrlStats(users: readonly UserFacts[]): Tally["sharedUrl"] {
  const withUrl = users.filter((u) => u.firstSharedUrlAt !== null);
  return {
    fromSignup: durationStats(withUrl.map((u) => u.firstSharedUrlAt! - u.signedUpAt)),
    fromDeployStart: durationStats(
      withUrl.filter((u) => u.sharedUrlDeployStartAt !== null).map((u) => u.firstSharedUrlAt! - u.sharedUrlDeployStartAt!),
    ),
  };
}

/** Milestones that happened in [start, end): each user counted in the week of their first. */
function tallyWeek(users: readonly UserFacts[], start: number, end: number): Tally {
  const inWeek = (t: number | null) => t !== null && t >= start && t < end;
  const count = (pick: (u: UserFacts) => number | null) => users.filter((u) => inWeek(pick(u))).length;
  const closed = users.filter((u) => u.day7 !== "pending" && inWeek(u.signedUpAt + DAY7_WINDOW.endMs));
  return {
    signups: count((u) => u.signedUpAt),
    deployed: count((u) => u.firstDeployAt),
    shared: count((u) => u.firstShareAt),
    viewerVisited: count((u) => u.firstViewerVisitAt),
    day7: { eligible: closed.length, active: closed.filter((u) => u.day7 === "active").length },
    sharedUrl: sharedUrlStats(users.filter((u) => inWeek(u.firstSharedUrlAt))),
  };
}

/** How far a cohort got. */
function tallyCohort(members: readonly UserFacts[]): Tally {
  const reached = (pick: (u: UserFacts) => number | null) => members.filter((u) => pick(u) !== null).length;
  const eligible = members.filter((u) => u.day7 !== "pending");
  return {
    signups: members.length,
    deployed: reached((u) => u.firstDeployAt),
    shared: reached((u) => u.firstShareAt),
    viewerVisited: reached((u) => u.firstViewerVisitAt),
    day7: { eligible: eligible.length, active: eligible.filter((u) => u.day7 === "active").length },
    sharedUrl: sharedUrlStats(members),
  };
}

const isEmpty = (t: Tally) =>
  t.signups + t.deployed + t.shared + t.viewerVisited + t.day7.eligible + t.sharedUrl.fromSignup.n === 0;

function byChannel(users: readonly UserFacts[], tally: (users: readonly UserFacts[]) => Tally) {
  const out: Partial<Record<FunnelChannel, Tally>> = {};
  for (const channel of FUNNEL_CHANNELS) {
    const t = tally(users.filter((u) => u.channel === channel));
    if (!isEmpty(t)) out[channel] = t;
  }
  return out;
}

export function clampWeeks(weeks: number): number {
  return Math.min(MAX_WEEKS, Math.max(1, Math.floor(weeks)));
}

/** The funnel over the `weeks` complete weeks (Monday to Monday, UTC) before the week containing `asOf`. */
export async function computeFunnel(q: DbQueries, options: FunnelOptions): Promise<FunnelReport> {
  const weeks = clampWeeks(options.weeks);
  const to = weekStart(options.asOf);
  const from = to - weeks * WEEK_MS;
  // Users whose day-7 window can close in the first week signed up two weeks before it; their window opens a week
  // before it.
  const { users, excludedAccounts } = await loadUserFacts(q, {
    asOf: options.asOf,
    operators: options.operators,
    activitySince: from - WEEK_MS,
  });

  const weekly: WeekRow[] = [];
  const cohorts: CohortRow[] = [];
  const drilldown: DrilldownRow[] = [];
  for (let start = from; start < to; start += WEEK_MS) {
    const end = start + WEEK_MS;
    weekly.push({
      week: day(start),
      ...tallyWeek(users, start, end),
      byChannel: byChannel(users, (us) => tallyWeek(us, start, end)),
    });
    const members = users.filter((u) => u.signedUpAt >= start && u.signedUpAt < end);
    cohorts.push({
      week: day(start),
      ...tallyCohort(members),
      day7Pending: members.filter((u) => u.day7 === "pending").length,
      byChannel: byChannel(members, tallyCohort),
    });
    if (options.drilldown) {
      for (const u of [...members].sort((a, b) => a.signedUpAt - b.signedUpAt)) {
        drilldown.push({
          email: u.email,
          cohort: day(start),
          channel: u.channel,
          signedUpAt: iso(u.signedUpAt)!,
          firstDeployAt: iso(u.firstDeployAt),
          firstShareAt: iso(u.firstShareAt),
          firstSharedUrlAt: iso(u.firstSharedUrlAt),
          firstViewerVisitAt: iso(u.firstViewerVisitAt),
          day7: u.day7,
        });
      }
    }
  }
  const members = users.filter((u) => u.signedUpAt >= from && u.signedUpAt < to);
  const totals: CohortRow = {
    week: day(from),
    ...tallyCohort(members),
    day7Pending: members.filter((u) => u.day7 === "pending").length,
    byChannel: byChannel(members, tallyCohort),
  };
  return {
    asOf: new Date(options.asOf).toISOString(),
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    excludedAccounts,
    weekly,
    cohorts,
    totals,
    ...(options.drilldown ? { drilldown } : {}),
  };
}

// ---- formatting ----

export function formatDuration(msValue: number | null): string {
  if (msValue === null) return "–";
  const s = msValue / 1000;
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 90 * 60) return `${(s / 60).toFixed(1)} min`;
  if (s < 36 * 3600) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86400).toFixed(1)} d`;
}

const pct = (n: number, of: number) => (of === 0 ? "–" : `${Math.round((100 * n) / of)}%`);
const withPct = (n: number, of: number) => `${n} (${pct(n, of)})`;
const p50p90 = (s: DurationStats) => (s.n === 0 ? "–" : `${formatDuration(s.p50Ms)} / ${formatDuration(s.p90Ms)}`);
const day7Cell = (t: Tally) => (t.day7.eligible === 0 ? "–" : `${t.day7.active}/${t.day7.eligible} (${pct(t.day7.active, t.day7.eligible)})`);

function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: readonly string[]) =>
    cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  ").trimEnd();
  return [line(header), ...rows.map(line)];
}

export function formatFunnel(report: FunnelReport): string {
  const lines = [
    `Activation funnel as of ${report.asOf}: ${report.weekly.length} complete week(s) from ${report.from.slice(0, 10)} ` +
      `to ${report.to.slice(0, 10)} (Monday to Monday, UTC). Excluded: ${report.excludedAccounts} account(s) ` +
      "(smoke, service accounts, operators). Definitions: docs/operations/funnel.md",
    "",
    "Week by week: each user's first, counted in the week it happened",
    ...table(
      ["week", "sign-ups", "1st deploy", "1st share", "1st viewer", "day-7 active", "shared URLs", "sign-up→URL p50/p90", "deploy→URL p50/p90"],
      report.weekly.map((w) => [
        w.week,
        String(w.signups),
        String(w.deployed),
        String(w.shared),
        String(w.viewerVisited),
        day7Cell(w),
        String(w.sharedUrl.fromSignup.n),
        p50p90(w.sharedUrl.fromSignup),
        p50p90(w.sharedUrl.fromDeployStart),
      ]),
    ),
    "",
    `By sign-up cohort: how far each week's sign-ups got by ${report.asOf.slice(0, 10)}`,
    ...table(
      ["cohort", "sign-ups", "deployed", "shared", "viewer visit", "day-7 active", "pending", "sign-up→URL p50/p90", "deploy→URL p50/p90"],
      report.cohorts.map((c) => [
        c.week,
        String(c.signups),
        withPct(c.deployed, c.signups),
        withPct(c.shared, c.signups),
        withPct(c.viewerVisited, c.signups),
        day7Cell(c),
        String(c.day7Pending),
        p50p90(c.sharedUrl.fromSignup),
        p50p90(c.sharedUrl.fromDeployStart),
      ]),
    ),
    "",
    "By channel of the first deploy, all cohorts above ('none': not deployed yet)",
    ...table(
      ["channel", "users", "deployed", "shared", "viewer visit", "day-7 active", "sign-up→URL p50/p90", "deploy→URL p50/p90"],
      [...FUNNEL_CHANNELS.flatMap((ch) => (report.totals.byChannel[ch] ? [[ch, report.totals.byChannel[ch]] as const] : [])), ["all", report.totals] as const].map(([channel, t]) => [
        channel,
        String(t.signups),
        withPct(t.deployed, t.signups),
        withPct(t.shared, t.signups),
        withPct(t.viewerVisited, t.signups),
        day7Cell(t),
        p50p90(t.sharedUrl.fromSignup),
        p50p90(t.sharedUrl.fromDeployStart),
      ]),
    ),
  ];
  if (report.drilldown) {
    lines.push("", "Drill-down (operators only)");
    lines.push(
      ...table(
        ["email", "cohort", "channel", "signed up", "1st deploy", "1st share", "shared URL", "1st viewer", "day 7"],
        report.drilldown.map((d) => [
          d.email,
          d.cohort,
          d.channel,
          d.signedUpAt.slice(0, 16),
          d.firstDeployAt?.slice(0, 16) ?? "–",
          d.firstShareAt?.slice(0, 16) ?? "–",
          d.firstSharedUrlAt?.slice(0, 16) ?? "–",
          d.firstViewerVisitAt?.slice(0, 16) ?? "–",
          d.day7,
        ]),
      ),
    );
  }
  return lines.join("\n");
}
