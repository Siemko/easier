import { taskSize } from "./container-runtime.ts";
import type { DbQueries } from "./db/adapter.ts";

/**
 * A monthly per-account (app owner) usage estimate from what the control plane records (docs/operations/costs.md).
 * Measured: container apps' running time, replayed from their audit events, priced as Fargate ARM tasks with a public
 * IPv4 address. Not measured: Lambda invocations, storage and the platform's shared costs; Cost Explorer with the
 * cost allocation tags is the source for those. Everything here reads; nothing writes.
 */

/** eu-west-1 on-demand prices (USD), as billed for the environment's usage types in December 2026. */
export const PRICES = {
  /** EU-Fargate-ARM-vCPU-Hours:perCPU */
  fargateArmVcpuHour: 0.03238,
  /** EU-Fargate-ARM-GB-Hours */
  fargateArmGbHour: 0.00356,
  /** EU-PublicIPv4:InUseAddress (every app task gets one) */
  publicIpv4Hour: 0.005,
} as const;

export const NOT_MEASURED = [
  "Lambda (server apps): invocations and duration aren't recorded by the control plane",
  "storage: EFS bills per file system, S3 per bucket; per-app bytes aren't recorded",
  "shared platform costs (load balancers, Aurora, the IAP and control-plane tasks, NAT/VPC, Route 53)",
] as const;

const HOUR = 3_600_000;

export interface MonthWindow {
  /** YYYY-MM (UTC). */
  readonly month: string;
  readonly start: number;
  /** min(the month's end, now). */
  readonly end: number;
  readonly monthEnd: number;
}

export function monthWindow(month: string, now: number): MonthWindow {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new Error(`month must be YYYY-MM, got ${month}`);
  const start = Date.UTC(Number(m[1]), Number(m[2]) - 1, 1);
  const monthEnd = Date.UTC(Number(m[1]), Number(m[2]), 1);
  if (start > now) throw new Error(`${month} hasn't started yet`);
  return { month, start, end: Math.min(monthEnd, now), monthEnd };
}

export function currentMonth(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** The audit events the replay reads. */
export const LIFECYCLE_EVENTS = [
  "app.deployed",
  "app.rolled_back",
  "app.restored",
  "app.woke",
  "app.slept",
  "app.wake_failed",
  "app.maintenance_hold.on",
  "app.maintenance_hold.off",
  "app.state.changed",
  "app.deleted",
] as const;

export interface LifecycleEvent {
  readonly at: number;
  readonly type: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  /** For app.deployed / app.rolled_back: the tier that went live. */
  readonly tier?: string | null;
  /** The tier wasn't in the event: looked up from its release or, failing that, the app's current tier. */
  readonly tierInferred?: boolean;
  /** Tie-breaker within a millisecond, after the precedence (the audit row id). */
  readonly id?: string;
}

/**
 * Within one millisecond, events apply in this order: starts, then stops, then a deletion. Opposite transitions at the
 * same instant are counted as unexplained either way.
 */
function precedence(e: LifecycleEvent): number {
  if (e.type === "app.deleted") return 2;
  return startsTask(e) ? 0 : 1;
}

/** Whether the event, on its own, means a task starts (the replay still checks it against the state). */
function startsTask(e: LifecycleEvent): boolean {
  switch (e.type) {
    case "app.deployed":
    case "app.rolled_back":
      return e.tier === "container";
    case "app.restored":
    case "app.woke":
    case "app.maintenance_hold.off":
      return true;
    case "app.state.changed":
      return e.metadata["state"] === "active";
    default:
      return false;
  }
}

export function orderEvents(events: readonly LifecycleEvent[]): LifecycleEvent[] {
  return [...events].sort(
    (a, b) => a.at - b.at || precedence(a) - precedence(b) || (a.id ?? "").localeCompare(b.id ?? ""),
  );
}

export interface Replay {
  /** Running time within the window. */
  readonly ms: number;
  /** Of it, intervals that began with an inferred start (a tier looked up, a hold lifted without a start event). */
  readonly inferredMs: number;
  readonly upAtEnd: boolean;
  /** Events within the window that contradict the replayed state (e.g. a wake while running), and same-instant ties. */
  readonly unexplained: number;
  /** Events within the window whose effect was inferred. */
  readonly inferred: number;
}

/**
 * Replays a container app's lifecycle (events in any order; see orderEvents) and measures its task's running time in
 * [start, end). Before the first event nothing runs.
 *
 * - A deploy or rollback starts the task when the release that went live is a container release, and stops it
 *   otherwise (the app moved to static or Lambda).
 * - app.woke and app.restored (recorded once the task serves) start it; app.slept, app.wake_failed, a maintenance hold
 *   and app.deleted stop it; lifting the hold starts it again (inferred: no event confirms the start).
 * - app.state.changed: anything but `active` (a quarantine) stops it; `active` restarts it only after a quarantine
 *   (resuming an app that wasn't quarantined, e.g. a sleeping one, doesn't wake it).
 * - After app.deleted, only `active` (a deleted PR preview restored by the PR's reopening) brings the app back,
 *   stopped: its next deploy or start begins a new interval. Anything else after a deletion is unexplained.
 */
export function replayContainer(
  events: readonly LifecycleEvent[],
  window: { readonly start: number; readonly end: number },
  fallbackTier: string,
): Replay {
  let up = false;
  let since = window.start;
  let intervalInferred = false;
  let tier: string | null = null;
  let quarantined = false;
  let deleted = false;
  let ms = 0;
  let inferredMs = 0;
  let unexplained = 0;
  let inferred = 0;
  const ordered = orderEvents(events).filter((e) => e.at < window.end);

  for (let i = 0; i < ordered.length; i++) {
    const e = ordered[i]!;
    const inWindow = e.at >= window.start;
    const at = Math.max(e.at, window.start);
    const count = (what: "unexplained" | "inferred") => {
      if (!inWindow) return;
      if (what === "unexplained") unexplained++;
      else inferred++;
    };
    const set = (next: boolean, inferredStart = false) => {
      if (up && !next) {
        ms += at - since;
        if (intervalInferred) inferredMs += at - since;
      }
      if (!up && next) {
        since = at;
        intervalInferred = inferredStart;
      }
      up = next;
    };
    // Opposite transitions at the same instant: the order is only the precedence's.
    if (i > 0 && ordered[i - 1]!.at === e.at && startsTask(ordered[i - 1]!) !== startsTask(e)) count("unexplained");
    if (deleted) {
      // Only a reactivation revives a deleted app (a PR's reopening restores its preview: pr-previews.ts `claim`
      // writes app.state.changed `active`). It starts nothing; the deploy that follows does.
      if (e.type === "app.state.changed" && e.metadata["state"] === "active") {
        deleted = false;
        quarantined = false;
      } else {
        count("unexplained");
      }
      continue;
    }
    switch (e.type) {
      case "app.deployed":
      case "app.rolled_back":
        tier = e.tier ?? fallbackTier;
        if (e.tierInferred || !e.tier) count("inferred");
        if (tier === "container") quarantined = false;
        set(tier === "container", Boolean(e.tierInferred || !e.tier));
        break;
      case "app.restored":
        set(true);
        break;
      case "app.woke":
        if (up || quarantined) count("unexplained");
        set(true);
        break;
      case "app.slept":
        if (!up) count("unexplained");
        set(false);
        break;
      case "app.wake_failed":
        if (up) count("unexplained");
        set(false);
        break;
      case "app.maintenance_hold.on":
        set(false);
        break;
      case "app.maintenance_hold.off":
        if ((tier ?? fallbackTier) === "container" && !quarantined) {
          count("inferred");
          set(true, true);
        }
        break;
      case "app.state.changed":
        if (e.metadata["state"] === "active") {
          if (quarantined && (tier ?? fallbackTier) === "container") set(true);
          quarantined = false;
        } else {
          quarantined = true;
          set(false);
        }
        break;
      case "app.deleted":
        deleted = true;
        set(false);
        break;
    }
  }
  if (up) {
    ms += window.end - since;
    if (intervalInferred) inferredMs += window.end - since;
  }
  return { ms, inferredMs, upAtEnd: up, unexplained, inferred };
}

export interface AppUsage {
  readonly appId: string;
  readonly slug: string;
  readonly runtimeTier: string;
  readonly state: string;
  /** Apps with container history only. */
  readonly container: {
    readonly awakeSeconds: number;
    /** Of it, reconstructed from inferred events. */
    readonly inferredSeconds: number;
    readonly vcpu: number;
    readonly memoryGb: number;
    readonly usd: number;
    /** Plus the rest of the month at the current state (running or not). */
    readonly projectedUsd: number;
    /** Whether the replay's final state agrees with the service's desired count now (current month only). */
    readonly consistent: boolean;
    readonly unexplained: number;
    readonly inferred: number;
  } | null;
}

export interface AccountUsage {
  readonly ownerUserId: string;
  readonly ownerEmail: string;
  readonly apps: readonly AppUsage[];
  readonly containerAwakeSeconds: number;
  readonly containerUsd: number;
  readonly containerProjectedUsd: number;
  readonly serverlessApps: number;
  readonly staticApps: number;
}

export interface UsageEstimate {
  readonly month: string;
  readonly from: string;
  readonly to: string;
  readonly envId: string;
  readonly prices: typeof PRICES;
  readonly accounts: readonly AccountUsage[];
  readonly totals: {
    readonly containerAwakeSeconds: number;
    readonly containerUsd: number;
    readonly containerProjectedUsd: number;
    /** How much of the estimate is uncertain. */
    readonly inferredSeconds: number;
    readonly unexplainedEvents: number;
    readonly inferredEvents: number;
    /** Apps whose final state disagrees with their service now. */
    readonly mismatches: number;
  };
  readonly notMeasured: readonly string[];
}

function hourlyUsd(vcpu: number, memoryGb: number): number {
  return vcpu * PRICES.fargateArmVcpuHour + memoryGb * PRICES.fargateArmGbHour + PRICES.publicIpv4Hour;
}

const round = (n: number, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;
const sum = <T>(items: readonly T[], f: (x: T) => number) => items.reduce((s, x) => s + f(x), 0);

/**
 * Every app of the environment that existed in the month (deleted ones included), grouped by owner. Container apps'
 * running time is priced at their live release's task size (an estimate when the size changed during the month).
 * Read-only: pass a read-only connection (db/read-only.ts).
 */
export async function estimateMonthlyUsage(
  db: DbQueries,
  options: { readonly month: string; readonly envId: string; readonly now: number },
): Promise<UsageEstimate> {
  const window = monthWindow(options.month, options.now);
  const endIso = new Date(window.end).toISOString();
  const apps = await db.all<Record<string, unknown>>(
    `SELECT a.id, a.slug, a.owner_user_id, a.owner_email, a.runtime_tier, a.state,
            r.manifest_json AS release_manifest, cs.app_id AS container_app_id, cs.desired_count
     FROM apps a
     LEFT JOIN releases r ON r.id = a.active_release_id
     LEFT JOIN container_services cs ON cs.app_id = a.id
     WHERE a.env_id = ? AND a.created_at < ?
     ORDER BY a.owner_email, a.slug`,
    options.envId,
    endIso,
  );
  const events = await db.all<{ id: string; app_id: string; event_type: string; metadata_json: string; created_at: string }>(
    `SELECT e.id, e.app_id, e.event_type, e.metadata_json, e.created_at
     FROM audit_events e JOIN container_services cs ON cs.app_id = e.app_id
     WHERE e.event_type IN (${LIFECYCLE_EVENTS.map(() => "?").join(", ")}) AND e.created_at < ?`,
    ...LIFECYCLE_EVENTS,
    endIso,
  );
  const parsed = events.map((e) => {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(e.metadata_json) as Record<string, unknown>;
    } catch {
      // Unreadable metadata: a deploy's tier is then looked up; a state change counts as not `active`.
    }
    return { ...e, metadata };
  });
  // Activations recorded before their tier was: the tier of the release they name.
  const missing = [
    ...new Set(
      parsed
        .filter((e) => (e.event_type === "app.deployed" || e.event_type === "app.rolled_back") && !e.metadata["runtime_tier"])
        .map((e) => String(e.metadata["release_id"] ?? ""))
        .filter(Boolean),
    ),
  ];
  const releaseTiers = new Map<string, string | null>();
  for (let i = 0; i < missing.length; i += 500) {
    const ids = missing.slice(i, i + 500);
    const rows = await db.all<{ id: string; runtime_tier: string | null }>(
      `SELECT id, runtime_tier FROM releases WHERE id IN (${ids.map(() => "?").join(", ")})`,
      ...ids,
    );
    for (const r of rows) releaseTiers.set(r.id, r.runtime_tier);
  }
  const byApp = new Map<string, LifecycleEvent[]>();
  for (const e of parsed) {
    const recorded = e.metadata["runtime_tier"];
    const activation = e.event_type === "app.deployed" || e.event_type === "app.rolled_back";
    const tier = !activation
      ? undefined
      : typeof recorded === "string"
        ? recorded
        : (releaseTiers.get(String(e.metadata["release_id"] ?? "")) ?? null);
    const list = byApp.get(e.app_id) ?? [];
    list.push({
      at: Date.parse(e.created_at),
      type: e.event_type,
      metadata: e.metadata,
      id: e.id,
      ...(activation ? { tier, tierInferred: typeof recorded !== "string" } : {}),
    });
    byApp.set(e.app_id, list);
  }

  const isCurrent = window.end < window.monthEnd;
  const remainingHours = (window.monthEnd - window.end) / HOUR;
  const accounts = new Map<string, { email: string; apps: AppUsage[] }>();
  for (const a of apps) {
    const appId = String(a["id"]);
    let container: AppUsage["container"] = null;
    if (a["container_app_id"]) {
      const replay = replayContainer(byApp.get(appId) ?? [], window, String(a["runtime_tier"]));
      const size = taskSize((a["release_manifest"] as string | null) ?? null);
      const vcpu = size.cpu / 1024;
      const memoryGb = size.memoryMiB / 1024;
      const rate = hourlyUsd(vcpu, memoryGb);
      const usd = (replay.ms / HOUR) * rate;
      const runningNow =
        Number(a["desired_count"] ?? 0) === 1 && a["state"] !== "deleted" && a["runtime_tier"] === "container";
      container = {
        awakeSeconds: Math.round(replay.ms / 1000),
        inferredSeconds: Math.round(replay.inferredMs / 1000),
        vcpu,
        memoryGb,
        usd: round(usd, 4),
        projectedUsd: round(usd + (isCurrent && runningNow ? remainingHours * rate : 0), 4),
        consistent: !isCurrent || replay.upAtEnd === runningNow,
        unexplained: replay.unexplained,
        inferred: replay.inferred,
      };
    }
    const owner = String(a["owner_user_id"]);
    const entry = accounts.get(owner) ?? { email: String(a["owner_email"]), apps: [] };
    entry.apps.push({
      appId,
      slug: String(a["slug"]),
      runtimeTier: String(a["runtime_tier"]),
      state: String(a["state"]),
      container,
    });
    accounts.set(owner, entry);
  }

  const out: AccountUsage[] = [...accounts].map(([ownerUserId, { email, apps: list }]) => {
    const containers = list.flatMap((x) => (x.container ? [x.container] : []));
    return {
      ownerUserId,
      ownerEmail: email,
      apps: list,
      containerAwakeSeconds: sum(containers, (c) => c.awakeSeconds),
      containerUsd: round(sum(containers, (c) => c.usd)),
      containerProjectedUsd: round(sum(containers, (c) => c.projectedUsd)),
      serverlessApps: list.filter((x) => x.runtimeTier === "serverless").length,
      staticApps: list.filter((x) => x.runtimeTier === "static").length,
    };
  });
  out.sort((x, y) => y.containerProjectedUsd - x.containerProjectedUsd || x.ownerEmail.localeCompare(y.ownerEmail));
  const all = out.flatMap((x) => x.apps.flatMap((app) => (app.container ? [app.container] : [])));
  return {
    month: window.month,
    from: new Date(window.start).toISOString(),
    to: endIso,
    envId: options.envId,
    prices: PRICES,
    accounts: out,
    totals: {
      containerAwakeSeconds: sum(out, (x) => x.containerAwakeSeconds),
      containerUsd: round(sum(out, (x) => x.containerUsd)),
      containerProjectedUsd: round(sum(out, (x) => x.containerProjectedUsd)),
      inferredSeconds: sum(all, (c) => c.inferredSeconds),
      unexplainedEvents: sum(all, (c) => c.unexplained),
      inferredEvents: sum(all, (c) => c.inferred),
      mismatches: all.filter((c) => !c.consistent).length,
    },
    notMeasured: NOT_MEASURED,
  };
}
