/** The activation funnel as `GET /v1/ops/funnel` returns it (docs/operations/funnel.md), and how the page shows it. */

export interface DurationStats {
  readonly n: number;
  readonly p50Ms: number | null;
  readonly p90Ms: number | null;
}

export interface FunnelTally {
  readonly signups: number;
  readonly deployed: number;
  readonly shared: number;
  readonly viewerVisited: number;
  readonly day7: { readonly eligible: number; readonly active: number };
  readonly sharedUrl: { readonly fromSignup: DurationStats; readonly fromDeployStart: DurationStats };
}

export type FunnelChannel = "dashboard" | "cli" | "agent" | "git" | "unknown" | "none";

export interface FunnelWeekRow extends FunnelTally {
  readonly week: string;
  readonly byChannel: Partial<Record<FunnelChannel, FunnelTally>>;
}

export interface Conversion {
  readonly n: number;
  readonly of: number;
}

export interface FunnelCohortRow extends FunnelWeekRow {
  readonly day7Pending: number;
  readonly conversions: { readonly deployToShare: Conversion; readonly shareToView: Conversion };
}

export interface FunnelReport {
  readonly asOf: string;
  readonly from: string;
  readonly to: string;
  readonly excludedAccounts: number;
  readonly weekly: readonly FunnelWeekRow[];
  readonly cohorts: readonly FunnelCohortRow[];
  readonly totals: FunnelCohortRow;
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "–";
  const s = ms / 1000;
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 90 * 60) return `${(s / 60).toFixed(1)} min`;
  if (s < 36 * 3600) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86400).toFixed(1)} d`;
}

export const p50p90 = (s: DurationStats): string =>
  s.n === 0 ? "–" : `${formatDuration(s.p50Ms)} / ${formatDuration(s.p90Ms)}`;

const percent = (n: number, of: number) => `${Math.round((100 * n) / of)}%`;

/** "2 (50%)" of a cohort's sign-ups; just the count when there's nothing to divide by. */
export const countWithPercent = (n: number, of: number): string => (of === 0 ? String(n) : `${n} (${percent(n, of)})`);

export const conversion = (c: Conversion): string => (c.of === 0 ? "–" : `${c.n}/${c.of} (${percent(c.n, c.of)})`);

export const day7 = (t: FunnelTally): string =>
  t.day7.eligible === 0 ? "–" : `${t.day7.active}/${t.day7.eligible} (${percent(t.day7.active, t.day7.eligible)})`;

export const CHANNEL_LABELS: Readonly<Record<FunnelChannel, string>> = {
  dashboard: "Dashboard",
  cli: "CLI",
  agent: "Agent (MCP)",
  git: "GitHub",
  unknown: "Unrecorded",
  none: "Not deployed yet",
};

/** The totals' channels in a fixed order, then all of them together. */
export function channelRows(totals: FunnelTally & { readonly byChannel: FunnelWeekRow["byChannel"] }): [string, FunnelTally][] {
  const rows: [string, FunnelTally][] = [];
  for (const channel of Object.keys(CHANNEL_LABELS) as FunnelChannel[]) {
    const t = totals.byChannel[channel];
    if (t) rows.push([CHANNEL_LABELS[channel], t]);
  }
  rows.push(["All", totals]);
  return rows;
}
