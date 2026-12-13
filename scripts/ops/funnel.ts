#!/usr/bin/env bun
// The activation funnel from the control plane's records (docs/operations/funnel.md): the same report as
// GET /v1/ops/funnel, and a preview of the weekly operator email (nothing is sent). Read-only: no migrations, and the
// database refuses writes (a READ ONLY transaction on Postgres, a read-only file on SQLite).
//
//   bun scripts/ops/funnel.ts                       # the last 8 complete weeks
//   bun scripts/ops/funnel.ts --weeks 12 --json
//   bun scripts/ops/funnel.ts --drilldown           # adds each cohort user's milestones (emails): operators only
//   bun scripts/ops/funnel.ts --email-preview       # the weekly email as it would be sent now
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev); EASIER_OPERATOR_EMAILS.
import { join, resolve } from "node:path";
import { openReadOnly } from "../../apps/control-plane/src/db/read-only.ts";
import { computeFunnel, formatFunnel } from "../../apps/control-plane/src/funnel.ts";
import { weeklyFunnelEmail } from "../../apps/control-plane/src/funnel-email.ts";
import { parseFunnelArgs } from "../../apps/control-plane/src/ops/funnel.ts";
import { operatorEmails } from "../../apps/control-plane/src/operators.ts";

const args = parseFunnelArgs(process.argv.slice(2), Date.now());
if (typeof args === "string") {
  console.error(args);
  process.exit(2);
}
let code = 0;
try {
  const db = openReadOnly({
    databaseUrl: process.env["DATABASE_URL"] || undefined,
    dbPath: join(resolve(process.env["EASIER_DEV_DIR"] ?? ".easier-dev"), "control-plane.db"),
  });
  try {
    const operators = operatorEmails();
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
      if (args.json) console.log(JSON.stringify(email, null, 2));
      else {
        console.log(`To: ${email.to.join(", ") || "(nobody: EASIER_OPERATOR_EMAILS is empty, so it is off)"}`);
        console.log(`Subject: ${email.subject}\n\n${email.text}\n----- HTML -----${email.html}`);
      }
    } else {
      console.log(args.json ? JSON.stringify(report, null, 2) : formatFunnel(report));
    }
  } finally {
    await db.close();
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  code = 1;
}
process.exit(code);
