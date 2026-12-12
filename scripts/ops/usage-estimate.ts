#!/usr/bin/env bun
// Estimates a month's usage per account (app owner) from the control plane's records (docs/operations/costs.md).
// Read-only: operators only, not shown to users yet.
//
//   bun scripts/ops/usage-estimate.ts --env hosted-dev                    # this month so far, and projected
//   bun scripts/ops/usage-estimate.ts --env hosted-dev --month 2026-11 --apps
//   bun scripts/ops/usage-estimate.ts --env hosted-dev --json
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { formatUsageEstimate, parseUsageEstimateArgs } from "../../apps/control-plane/src/ops/usage-estimate.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";
import { estimateMonthlyUsage } from "../../apps/control-plane/src/usage-estimate.ts";

const now = Date.now();
const args = parseUsageEstimateArgs(process.argv.slice(2), now);
if (typeof args === "string") {
  console.error(args);
  process.exit(2);
}
const devDir = resolve(process.env["EASIER_DEV_DIR"] ?? ".easier-dev");
const store = await ControlPlaneStore.open({
  dbPath: join(devDir, "control-plane.db"),
  databaseUrl: process.env["DATABASE_URL"],
  storageDir: join(devDir, "storage"),
  defaultEnvId: process.env["EASIER_DEFAULT_ENV_ID"] ?? "local",
});
try {
  const estimate = await estimateMonthlyUsage(store.db, { month: args.month, envId: args.envId, now });
  console.log(args.json ? JSON.stringify(estimate, null, 2) : formatUsageEstimate(estimate, args.apps));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
process.exit(0);
