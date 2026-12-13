#!/usr/bin/env bun
// Retires a ghost IAP member: one whose task is gone but that ECS can't confirm STOPPED, so it keeps blocking every
// container app's sleep (docs/operations/containers.md). Refuses a member that reported in the last 2 minutes; audited.
//
//   bun scripts/ops/iap-retire.ts --task <IAP task ARN> --status
//   bun scripts/ops/iap-retire.ts --task <IAP task ARN> --retire --operator you@example.com --reason "task gone since …"
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { iapRetire, parseIapRetireArgs } from "../../apps/control-plane/src/ops/iap-retire.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const args = parseIapRetireArgs(process.argv.slice(2));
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
const result = await iapRetire(store, args);
(result.ok ? console.log : console.error)(result.message);
process.exit(result.ok ? 0 : 1);
