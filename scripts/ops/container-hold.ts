#!/usr/bin/env bun
// Sets or clears the maintenance hold of a container app (SQLite app on ECS), e.g. before restoring its data from a
// backup (docs/operations/containers.md). Talks to the control plane's database directly; there is no admin API for
// holds.
//
//   bun scripts/ops/container-hold.ts --app <id|slug> --on --operator you@example.com
//   bun scripts/ops/container-hold.ts --app <id|slug> --status
//   bun scripts/ops/container-hold.ts --app <id|slug> --off --operator you@example.com
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { containerHold, parseContainerHoldArgs } from "../../apps/control-plane/src/ops/container-hold.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const args = parseContainerHoldArgs(process.argv.slice(2));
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
const result = await containerHold(store, args);
(result.ok ? console.log : console.error)(result.message);
process.exit(result.ok ? 0 : 1);
