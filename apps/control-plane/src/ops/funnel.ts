import { MAX_WEEKS } from "../funnel.ts";

export interface FunnelArgs {
  readonly weeks: number;
  readonly asOf: number;
  readonly json: boolean;
  /** Each cohort user's milestones, with their email (operators only). */
  readonly drilldown: boolean;
  /** Print the weekly email as it would be sent at `asOf`, instead of the report; nothing is sent. */
  readonly emailPreview: boolean;
}

const USAGE =
  "Usage: bun scripts/ops/funnel.ts [--weeks N] [--as-of <ISO time>] [--json] [--drilldown] [--email-preview]\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane;\n" +
  "EASIER_OPERATOR_EMAILS (left out of the funnel, and the email's recipients).";

export function parseFunnelArgs(argv: readonly string[], now: number): FunnelArgs | string {
  const known = new Set(["--weeks", "--as-of", "--json", "--drilldown", "--email-preview"]);
  const unknown = argv.find((a) => a.startsWith("--") && !known.has(a));
  if (unknown) return `unknown option ${unknown}\n${USAGE}`;
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    return i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1]! : "";
  };
  const rawWeeks = value("--weeks") ?? "8";
  const weeks = Number(rawWeeks);
  if (!/^\d+$/.test(rawWeeks) || weeks < 1 || weeks > MAX_WEEKS) return `--weeks must be 1 to ${MAX_WEEKS}\n${USAGE}`;
  const rawAsOf = value("--as-of");
  const asOf = rawAsOf === undefined ? now : Date.parse(rawAsOf);
  if (!Number.isFinite(asOf)) return `--as-of must be an ISO time (e.g. 2026-12-14T08:00:00Z)\n${USAGE}`;
  return {
    weeks,
    asOf,
    json: argv.includes("--json"),
    drilldown: argv.includes("--drilldown"),
    emailPreview: argv.includes("--email-preview"),
  };
}
