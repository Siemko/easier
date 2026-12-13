#!/usr/bin/env bun
// Wakes sleeping container apps, every one (--all) or one (--app), e.g. before setting ContainerSleep back to shadow
// or disabled (docs/operations/containers.md). Talks to the control plane's database directly; the control plane
// starts them.
//
//   bun scripts/ops/container-wake.ts --all --operator you@example.com
//   bun scripts/ops/container-wake.ts --app <id|slug> --operator you@example.com
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it and
// the caps), or EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import {
  capacityFromEnv,
  containerWake,
  parseContainerWakeArgs,
} from "../../apps/control-plane/src/ops/container-wake.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const args = parseContainerWakeArgs(process.argv.slice(2));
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
const result = await containerWake(store, args, capacityFromEnv(process.env));
(result.ok ? console.log : console.error)(result.message);
process.exit(result.ok ? 0 : 1);
