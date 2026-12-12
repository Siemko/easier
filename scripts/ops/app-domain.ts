#!/usr/bin/env bun
// Shows or moves an environment's app domain (apps are <slug>.<domain>): the stored domain and every app's hostname
// change in one transaction, audited, and the environment's IAPs reload their routes. Dry run unless --apply. Run it
// only once every control-plane task runs an image that reads the stored domain (docs/operations/app-domain.md).
//
//   bun scripts/ops/app-domain.ts --env hosted-dev
//   bun scripts/ops/app-domain.ts --env hosted-dev --to easierapps.online --operator you@example.com [--apply]
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { appDomain, parseAppDomainArgs } from "../../apps/control-plane/src/ops/app-domain.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";

const args = parseAppDomainArgs(process.argv.slice(2));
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
const result = await appDomain(store, args);
(result.ok ? console.log : console.error)(result.message);
process.exit(result.ok ? 0 : 1);
