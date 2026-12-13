#!/usr/bin/env bun
// The activation funnel from the control plane's records (docs/operations/funnel.md): the same report as
// GET /v1/ops/funnel, a preview of the weekly operator email, and an operator's (re)send of it.
// Read-only unless --send: no migrations, and the database refuses writes (a READ ONLY transaction on Postgres, a
// read-only file on SQLite). --send writes only the week's delivery record (scheduled_reports).
//
//   bun scripts/ops/funnel.ts                       # the last 8 complete weeks
//   bun scripts/ops/funnel.ts --weeks 12 --json
//   bun scripts/ops/funnel.ts --drilldown           # adds each cohort user's milestones (emails): operators only
//   bun scripts/ops/funnel.ts --email-preview       # the weekly email as it would be sent now, and its status
//   bun scripts/ops/funnel.ts --send [--force]      # sends last week's email now
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev); EASIER_OPERATOR_EMAILS.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { PostgresAdapter, SqliteAdapter, type DbAdapter } from "../../apps/control-plane/src/db/adapter.ts";
import { openReadOnly } from "../../apps/control-plane/src/db/read-only.ts";
import { computeFunnel, formatFunnel } from "../../apps/control-plane/src/funnel.ts";
import {
  describeWeekStatus,
  reportPeriod,
  sendWeeklyFunnelEmailNow,
  weeklyFunnelEmail,
  weekStatus,
} from "../../apps/control-plane/src/funnel-email.ts";
import { FUNNEL_USAGE, parseFunnelArgs } from "../../apps/control-plane/src/ops/funnel.ts";
import { operatorEmails } from "../../apps/control-plane/src/operators.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(FUNNEL_USAGE);
  process.exit(0);
}
const args = parseFunnelArgs(argv, Date.now());
if (typeof args === "string") {
  console.error(args);
  process.exit(2);
}
const databaseUrl = databaseUrlFromEnv();
const dbPath = join(resolve(process.env["EASIER_DEV_DIR"] ?? ".easier-dev"), "control-plane.db");
const operators = operatorEmails();
let code = 0;
try {
  if (args.send) {
    // Writes the week's delivery record: a plain connection (still no migrations).
    if (!databaseUrl && !existsSync(dbPath)) throw new Error(`no database at ${dbPath}`);
    const db: DbAdapter = databaseUrl ? new PostgresAdapter(databaseUrl) : new SqliteAdapter(dbPath);
    try {
      if (operators.size === 0) throw new Error("EASIER_OPERATOR_EMAILS is empty: nobody to send it to");
      const result = await sendWeeklyFunnelEmailNow(db, { now: Date.now(), operators, force: args.force });
      console.log(
        result.outcome === "refused"
          ? `not sent: ${describeWeekStatus(result.period, await weekStatus(db, result.period))}; --force sends it anyway`
          : `${result.outcome}: ${describeWeekStatus(result.period, await weekStatus(db, result.period))}`,
      );
      if (result.outcome !== "sent") code = 1;
    } finally {
      if (db instanceof PostgresAdapter) await db.close();
      else (db as SqliteAdapter).raw.close();
    }
  } else {
    const db = openReadOnly({ databaseUrl, dbPath });
    try {
      const report = await db.read((q) =>
        computeFunnel(q, {
          asOf: args.asOf,
          weeks: args.emailPreview ? 2 : args.weeks,
          operators,
          drilldown: args.drilldown && !args.emailPreview,
        }),
      );
      if (args.emailPreview) {
        const email = weeklyFunnelEmail(report, [...operators].sort());
        const period = reportPeriod(args.asOf);
        const status = describeWeekStatus(period, await db.read((q) => weekStatus(q, period)));
        if (args.json) console.log(JSON.stringify({ ...email, status }, null, 2));
        else {
          console.log(status);
          console.log(`To: ${email.to.join(", ") || "(nobody: EASIER_OPERATOR_EMAILS is empty, so it is off)"}`);
          console.log(`Subject: ${email.subject}\n\n${email.text}\n----- HTML -----${email.html}`);
        }
      } else {
        console.log(args.json ? JSON.stringify(report, null, 2) : formatFunnel(report));
      }
    } finally {
      await db.close();
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  code = 1;
}
process.exit(code);
