#!/usr/bin/env bun
// Operator Trust & Safety CLI (docs/operations/abuse.md): list abuse reports & public-sharing review requests,
// approve/revoke public sharing, operator-quarantine/resume apps, clear content scan flags, suspend/unsuspend accounts.
// Every action is recorded in the audit log and publishes IAP outbox events in the same transaction.
//
//   bun scripts/ops/abuse.ts reports [--status open|resolved|dismissed|all]
//   bun scripts/ops/abuse.ts reviews
//   bun scripts/ops/abuse.ts account alice@gmail.com
//   bun scripts/ops/abuse.ts approve-public alice@gmail.com --operator you@example.com --reason "reviewed"
//   bun scripts/ops/abuse.ts quarantine bad-app --operator you@example.com --reason "phishing report abr_..."
//   bun scripts/ops/abuse.ts suspend bad@gmail.com --operator you@example.com --reason "phishing kit"
//
// Env: DATABASE_URL (production: run as a one-off task of the control plane's task definition), or EASIER_DEV_DIR for
// a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";
import { parseAbuseArgs, runAbuseOp } from "../../apps/control-plane/src/ops/abuse.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";

const args = parseAbuseArgs(process.argv.slice(2));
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
const result = await runAbuseOp(store, args);
(result.ok ? console.log : console.error)(result.message);
process.exit(result.ok ? 0 : 1);
