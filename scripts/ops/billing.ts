#!/usr/bin/env bun
// Billing support (docs/operations/billing.md): an account's plan and its Polar subscriptions as recorded, or the
// reconcile against Polar's API run now (it also runs hourly by itself). Talks to the control plane's database
// directly; the reconcile also needs EASIER_POLAR (the control plane's task definition has both).
//
//   bun scripts/ops/billing.ts --account alice@acme.com
//   bun scripts/ops/billing.ts --reconcile
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition), or EASIER_DEV_DIR
// for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { parsePolarConfig } from "../../apps/control-plane/src/billing-config.ts";
import { billingOps, parseBillingArgs } from "../../apps/control-plane/src/ops/billing.ts";
import { createPolarApi } from "../../apps/control-plane/src/polar.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const args = parseBillingArgs(process.argv.slice(2));
if (typeof args === "string") {
  console.error(args);
  process.exit(2);
}
const config = parsePolarConfig(process.env["EASIER_POLAR"]);
const devDir = resolve(process.env["EASIER_DEV_DIR"] ?? ".easier-dev");
const store = await ControlPlaneStore.open({
  dbPath: join(devDir, "control-plane.db"),
  databaseUrl: databaseUrlFromEnv(),
  storageDir: join(devDir, "storage"),
  defaultEnvId: process.env["EASIER_DEFAULT_ENV_ID"] ?? "local",
});
const result = await billingOps(store, args, config ? { config, api: createPolarApi(config) } : null);
(result.ok ? console.log : console.error)(result.message);
process.exit(result.ok ? 0 : 1);
