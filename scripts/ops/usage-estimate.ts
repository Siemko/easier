#!/usr/bin/env bun
// Estimates a month's usage per account (app owner) from the control plane's records (docs/operations/costs.md).
// Read-only: no migrations, and the database refuses writes (a READ ONLY transaction on Postgres, a read-only file on
// SQLite). Operators only, not shown to users yet.
//
//   bun scripts/ops/usage-estimate.ts --env hosted-dev                    # this month so far, and projected
//   bun scripts/ops/usage-estimate.ts --env hosted-dev --month 2026-11 --apps
//   bun scripts/ops/usage-estimate.ts --env hosted-dev --json
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { openReadOnly } from "../../apps/control-plane/src/db/read-only.ts";
import { formatUsageEstimate, parseUsageEstimateArgs } from "../../apps/control-plane/src/ops/usage-estimate.ts";
import { estimateMonthlyUsage } from "../../apps/control-plane/src/usage-estimate.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const now = Date.now();
const args = parseUsageEstimateArgs(process.argv.slice(2), now);
if (typeof args === "string") {
  console.error(args);
  process.exit(2);
}
let code = 0;
try {
  const db = openReadOnly({
    databaseUrl: databaseUrlFromEnv(),
    dbPath: join(resolve(process.env["EASIER_DEV_DIR"] ?? ".easier-dev"), "control-plane.db"),
  });
  try {
    const estimate = await db.read((q) => estimateMonthlyUsage(q, { month: args.month, envId: args.envId, now }));
    console.log(args.json ? JSON.stringify(estimate, null, 2) : formatUsageEstimate(estimate, args.apps));
  } finally {
    await db.close();
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  code = 1;
}
process.exit(code);
