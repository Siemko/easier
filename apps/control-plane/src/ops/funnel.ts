import { MAX_WEEKS } from "../funnel.ts";

export interface FunnelArgs {
  readonly weeks: number;
  readonly asOf: number;
  readonly json: boolean;
  /** Each cohort user's milestones, with their email (operators only). */
  readonly drilldown: boolean;
  /** Print the weekly email as it would be sent at `asOf`, and its week's delivery status, instead of the report. */
  readonly emailPreview: boolean;
  /** Send last week's email to the operators now (the only option that writes: the week's delivery record). */
  readonly send: boolean;
  /** With `send`: even when the week is recorded as sent, being sent or uncertain. */
  readonly force: boolean;
}

export const FUNNEL_USAGE =
  "Usage: bun scripts/ops/funnel.ts [--weeks N] [--as-of <ISO time>] [--json] [--drilldown]\n" +
  "       bun scripts/ops/funnel.ts --email-preview [--as-of <ISO time>] [--json]\n" +
  "       bun scripts/ops/funnel.ts --send [--force]\n" +
  "  --weeks N         complete weeks to report (1 to 52, default 8)\n" +
  "  --as-of <time>    report as of this time (default now)\n" +
  "  --json            JSON instead of tables\n" +
  "  --drilldown       each cohort user's milestones, with emails (operators only)\n" +
  "  --email-preview   the weekly email as it would be sent, and its week's delivery status; nothing is sent\n" +
  "  --send            send last week's email to the operators now; refused if the week is sent, being sent or\n" +
  "                    uncertain, unless --force (check the operators didn't get it first)\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane;\n" +
  "EASIER_OPERATOR_EMAILS (left out of the funnel, and the email's recipients).";

export function parseFunnelArgs(argv: readonly string[], now: number): FunnelArgs | string {
  const known = new Set(["--weeks", "--as-of", "--json", "--drilldown", "--email-preview", "--send", "--force"]);
  const unknown = argv.find((a) => a.startsWith("--") && !known.has(a));
  if (unknown) return `unknown option ${unknown}\n${FUNNEL_USAGE}`;
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    return i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1]! : "";
  };
  const rawWeeks = value("--weeks") ?? "8";
  const weeks = Number(rawWeeks);
  if (!/^\d+$/.test(rawWeeks) || weeks < 1 || weeks > MAX_WEEKS) return `--weeks must be 1 to ${MAX_WEEKS}\n${FUNNEL_USAGE}`;
  const rawAsOf = value("--as-of");
  const asOf = rawAsOf === undefined ? now : Date.parse(rawAsOf);
  if (!Number.isFinite(asOf)) return `--as-of must be an ISO time (e.g. 2026-12-14T08:00:00Z)\n${FUNNEL_USAGE}`;
  const [send, force, emailPreview] = ["--send", "--force", "--email-preview"].map((f) => argv.includes(f));
  if (force && !send) return `--force only goes with --send\n${FUNNEL_USAGE}`;
  if (send && emailPreview) return `either --send or --email-preview\n${FUNNEL_USAGE}`;
  return {
    weeks,
    asOf,
    json: argv.includes("--json"),
    drilldown: argv.includes("--drilldown"),
    emailPreview: emailPreview!,
    send: send!,
    force: force!,
  };
}
