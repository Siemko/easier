import { taskSize } from "./container-runtime.ts";
import type { DbQueries } from "./db/adapter.ts";

/**
 * A monthly per-account (app owner) usage estimate from what the control plane records (docs/operations/costs.md).
 * Measured: container apps' running time, reconstructed from their audit events, priced as Fargate ARM tasks with a
 * public IPv4 address. Not measured: Lambda invocations, storage and the platform's shared costs; Cost Explorer with
 * the cost allocation tags is the source for those.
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

/** The audit events that start a container app's task (true) or end it (false). */
export const AWAKE_EVENTS: Readonly<Record<string, boolean | "state">> = {
  "app.deployed": true,
  "app.rolled_back": true,
  "app.woke": true,
  "app.restored": true,
  "app.maintenance_hold.off": true,
  "app.slept": false,
  "app.wake_failed": false,
  "app.maintenance_hold.on": false,
  "app.deleted": false,
  // Resume (active) starts the app again; quarantine and the other states stop it.
  "app.state.changed": "state",
};

export function awakeTransition(eventType: string, metadata: Readonly<Record<string, unknown>>): boolean | null {
  const kind = AWAKE_EVENTS[eventType];
  if (kind === undefined) return null;
  return kind === "state" ? metadata["state"] === "active" : kind;
}

/**
 * Time running within [start, end), from transitions in time order; before the first one the app is down. Repeated
 * transitions (e.g. a deploy while running) change nothing.
 */
export function awakeMs(
  transitions: readonly { readonly at: number; readonly up: boolean }[],
  window: { readonly start: number; readonly end: number },
): { readonly ms: number; readonly upAtEnd: boolean } {
  let up = false;
  let since = window.start;
  let ms = 0;
  for (const t of transitions) {
    if (t.at >= window.end) break;
    const at = Math.max(t.at, window.start);
    if (up && !t.up) ms += at - since;
    if (up !== t.up) since = at;
    up = t.up;
  }
  if (up) ms += window.end - since;
  return { ms, upAtEnd: up };
}

export interface AppUsage {
  readonly appId: string;
  readonly slug: string;
  readonly runtimeTier: string;
  readonly state: string;
  /** Container apps only. */
  readonly container: {
    readonly awakeSeconds: number;
    readonly vcpu: number;
    readonly memoryGb: number;
    readonly usd: number;
    /** Plus the rest of the month at the current state (running or not). */
    readonly projectedUsd: number;
    /** Whether the events' final state agrees with the service's desired count now (false: the estimate is off). */
    readonly consistent: boolean;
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
  };
  readonly notMeasured: readonly string[];
}

function hourlyUsd(vcpu: number, memoryGb: number): number {
  return vcpu * PRICES.fargateArmVcpuHour + memoryGb * PRICES.fargateArmGbHour + PRICES.publicIpv4Hour;
}

const round = (n: number, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;

/**
 * Every app of the environment that existed in the month (deleted ones included), grouped by owner. Container apps'
 * running time is priced at their live release's task size (an estimate when the size changed during the month).
 */
export async function estimateMonthlyUsage(
  db: DbQueries,
  options: { readonly month: string; readonly envId: string; readonly now: number },
): Promise<UsageEstimate> {
  const window = monthWindow(options.month, options.now);
  const endIso = new Date(window.end).toISOString();
  const apps = await db.all<Record<string, unknown>>(
    `SELECT a.id, a.slug, a.owner_user_id, a.owner_email, a.runtime_tier, a.state, a.created_at,
            r.manifest_json AS release_manifest, cs.app_id AS container_app_id, cs.desired_count
     FROM apps a
     LEFT JOIN releases r ON r.id = a.active_release_id
     LEFT JOIN container_services cs ON cs.app_id = a.id
     WHERE a.env_id = ? AND a.created_at < ?
     ORDER BY a.owner_email, a.slug`,
    options.envId,
    endIso,
  );
  const types = Object.keys(AWAKE_EVENTS);
  const events = await db.all<{ app_id: string; event_type: string; metadata_json: string; created_at: string }>(
    `SELECT e.app_id, e.event_type, e.metadata_json, e.created_at
     FROM audit_events e JOIN container_services cs ON cs.app_id = e.app_id
     WHERE e.event_type IN (${types.map(() => "?").join(", ")}) AND e.created_at < ?
     ORDER BY e.created_at, e.id`,
    ...types,
    endIso,
  );
  const transitions = new Map<string, { at: number; up: boolean }[]>();
  for (const e of events) {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(e.metadata_json) as Record<string, unknown>;
    } catch {
      // An unreadable metadata only matters for app.state.changed: treated as not active.
    }
    const up = awakeTransition(e.event_type, metadata);
    if (up === null) continue;
    const list = transitions.get(e.app_id) ?? [];
    list.push({ at: Date.parse(e.created_at), up });
    transitions.set(e.app_id, list);
  }

  const isCurrent = window.end < window.monthEnd;
  const remainingHours = (window.monthEnd - window.end) / HOUR;
  const accounts = new Map<string, { email: string; apps: AppUsage[] }>();
  for (const a of apps) {
    const appId = String(a["id"]);
    let container: AppUsage["container"] = null;
    if (a["container_app_id"]) {
      const { ms, upAtEnd } = awakeMs(transitions.get(appId) ?? [], window);
      const size = taskSize((a["release_manifest"] as string | null) ?? null);
      const vcpu = size.cpu / 1024;
      const memoryGb = size.memoryMiB / 1024;
      const rate = hourlyUsd(vcpu, memoryGb);
      const usd = (ms / HOUR) * rate;
      const runningNow = Number(a["desired_count"] ?? 0) === 1 && a["state"] !== "deleted";
      container = {
        awakeSeconds: Math.round(ms / 1000),
        vcpu,
        memoryGb,
        usd: round(usd, 4),
        projectedUsd: round(usd + (isCurrent && runningNow ? remainingHours * rate : 0), 4),
        consistent: !isCurrent || upAtEnd === runningNow,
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
      containerAwakeSeconds: containers.reduce((s, c) => s + c.awakeSeconds, 0),
      containerUsd: round(containers.reduce((s, c) => s + c.usd, 0)),
      containerProjectedUsd: round(containers.reduce((s, c) => s + c.projectedUsd, 0)),
      serverlessApps: list.filter((x) => x.runtimeTier === "serverless").length,
      staticApps: list.filter((x) => x.runtimeTier === "static").length,
    };
  });
  out.sort((x, y) => y.containerProjectedUsd - x.containerProjectedUsd || x.ownerEmail.localeCompare(y.ownerEmail));
  return {
    month: window.month,
    from: new Date(window.start).toISOString(),
    to: endIso,
    envId: options.envId,
    prices: PRICES,
    accounts: out,
    totals: {
      containerAwakeSeconds: out.reduce((s, x) => s + x.containerAwakeSeconds, 0),
      containerUsd: round(out.reduce((s, x) => s + x.containerUsd, 0)),
      containerProjectedUsd: round(out.reduce((s, x) => s + x.containerProjectedUsd, 0)),
    },
    notMeasured: NOT_MEASURED,
  };
}
