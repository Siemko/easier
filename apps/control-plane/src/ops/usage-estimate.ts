import { currentMonth, type UsageEstimate } from "../usage-estimate.ts";

export interface UsageEstimateArgs {
  /** YYYY-MM (UTC). */
  readonly month: string;
  readonly envId: string;
  readonly json: boolean;
  /** One line per app under each account. */
  readonly apps: boolean;
}

const USAGE =
  "Usage: bun scripts/ops/usage-estimate.ts --env <env id> [--month YYYY-MM] [--apps] [--json]\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane.";

export function parseUsageEstimateArgs(argv: readonly string[], now: number): UsageEstimateArgs | string {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const envId = value("--env");
  const month = value("--month") ?? currentMonth(now);
  if (!envId) return USAGE;
  if (!/^\d{4}-\d{2}$/.test(month)) return `--month must be YYYY-MM\n${USAGE}`;
  return { month, envId, json: argv.includes("--json"), apps: argv.includes("--apps") };
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const hours = (seconds: number) => `${(seconds / 3600).toFixed(1)} h`;
const row = (...cells: string[]) =>
  [24, 32, 14, 9, 10, 7, 7]
    .map((width, i) => (i < 2 ? cells[i]!.slice(0, width).padEnd(width) : cells[i]!.padStart(width)))
    .join("  ");

export function formatUsageEstimate(estimate: UsageEstimate, withApps: boolean): string {
  const lines = [
    `Usage estimate for ${estimate.envId}, ${estimate.month} (${estimate.from} to ${estimate.to}), by account (app owner).`,
    "ESTIMATED: container apps' running time from the audit log, priced as Fargate ARM + a public IPv4 address.",
    "",
    row("account (user id)", "email", "container run", "so far", "projected", "server", "static"),
  ];
  for (const a of estimate.accounts) {
    lines.push(
      row(
        a.ownerUserId,
        a.ownerEmail,
        hours(a.containerAwakeSeconds),
        usd(a.containerUsd),
        usd(a.containerProjectedUsd),
        String(a.serverlessApps),
        String(a.staticApps),
      ),
    );
    if (!withApps) continue;
    for (const app of a.apps) {
      const c = app.container;
      lines.push(
        `    ${app.slug} (${app.appId}, ${app.runtimeTier}, ${app.state})` +
          (c
            ? `: ${hours(c.awakeSeconds)} at ${c.vcpu} vCPU / ${c.memoryGb} GB, ${usd(c.usd)} so far, ` +
              `${usd(c.projectedUsd)} projected${c.consistent ? "" : " (MISMATCH: the audit log disagrees with the service's current state)"}`
            : ""),
      );
    }
  }
  const t = estimate.totals;
  lines.push(
    "",
    `Total container apps: ${hours(t.containerAwakeSeconds)}, ${usd(t.containerUsd)} so far, ${usd(t.containerProjectedUsd)} projected for the month.`,
    "Not measured:",
    ...estimate.notMeasured.map((n) => `  - ${n}`),
    "For actual costs per account, use Cost Explorer grouped by the easier:account tag (docs/operations/costs.md).",
  );
  return lines.join("\n");
}
