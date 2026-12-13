#!/usr/bin/env bun
// Shows or moves an environment's app domain (apps are <slug>.<domain>). Status and the dry run read through a
// read-only connection (no migrations; Postgres: a READ ONLY transaction, SQLite: a read-only file). Only --apply opens
// the control plane's store: the stored domain and every app's hostname change in one transaction, audited, and the
// environment's IAPs reload their routes. Run --apply only once every control-plane task runs an image that reads the
// stored domain (docs/operations/app-domain.md).
//
//   bun scripts/ops/app-domain.ts --env hosted-dev
//   bun scripts/ops/app-domain.ts --env hosted-dev --to easierapps.online --operator you@example.com [--rename-invalid] [--apply]
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev); EASIER_DEFAULT_ENV_ID.
import { join, resolve } from "node:path";
import { openReadOnly } from "../../apps/control-plane/src/db/read-only.ts";
import {
  appDomainReadOnly,
  applyAppDomain,
  parseAppDomainArgs,
  type AppDomainResult,
} from "../../apps/control-plane/src/ops/app-domain.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const args = parseAppDomainArgs(process.argv.slice(2));
if (typeof args === "string") {
  console.error(args);
  process.exit(2);
}
const devDir = resolve(process.env["EASIER_DEV_DIR"] ?? ".easier-dev");
const dbPath = join(devDir, "control-plane.db");
const databaseUrl = databaseUrlFromEnv();
const defaultEnvId = process.env["EASIER_DEFAULT_ENV_ID"] ?? "local";
let result: AppDomainResult;
if (args.apply) {
  const store = await ControlPlaneStore.open({ dbPath, databaseUrl, storageDir: join(devDir, "storage"), defaultEnvId });
  result = await applyAppDomain(store, args);
} else {
  const db = openReadOnly({ databaseUrl, dbPath });
  try {
    result = await db.read((q) => appDomainReadOnly(q, db.kind, args, defaultEnvId));
  } finally {
    await db.close();
  }
}
(result.ok ? console.log : console.error)(result.message);
process.exit(result.ok ? 0 : 1);
