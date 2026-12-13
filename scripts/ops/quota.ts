#!/usr/bin/env bun
// Shows an account's plan and quota usage, or changes its plan or grants an exception (an override of single limits),
// recorded in the audit log (docs/operations/quotas.md). Talks to the control plane's database directly; there is no
// admin API for plans.
//
//   bun scripts/ops/quota.ts --plans
//   bun scripts/ops/quota.ts --account alice@acme.com
//   bun scripts/ops/quota.ts --account alice@acme.com --set active_apps=25 --operator you@example.com --reason "workshop"
//   bun scripts/ops/quota.ts --account alice@acme.com --clear active_apps --operator you@example.com --reason "done"
//   bun scripts/ops/quota.ts --account ci@acme.com --plan internal --operator you@example.com --reason "CI account"
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { parseQuotaArgs, quota } from "../../apps/control-plane/src/ops/quota.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const args = parseQuotaArgs(process.argv.slice(2));
if (typeof args === "string") {
  console.error(args);
  process.exit(2);
}
const devDir = resolve(process.env["EASIER_DEV_DIR"] ?? ".easier-dev");
const store = await ControlPlaneStore.open({
  dbPath: join(devDir, "control-plane.db"),
  databaseUrl: databaseUrlFromEnv(),
  storageDir: join(devDir, "storage"),
  defaultEnvId: process.env["EASIER_DEFAULT_ENV_ID"] ?? "local",
});
const result = await quota(store, args);
(result.ok ? console.log : console.error)(result.message);
process.exit(result.ok ? 0 : 1);
