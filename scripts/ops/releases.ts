#!/usr/bin/env bun
// Release maintenance (docs/operations/quotas.md): records the size of releases from before sizes were recorded
// (they count 0 toward storage until then), and prunes every app's releases beyond its last 10 (deleted apps: all),
// removing their files from the bucket. Both are idempotent; the control plane prunes an app after each deploy and
// deletion by itself, so this is for the backlog and for retries.
//
//   bun scripts/ops/releases.ts --backfill-bytes --prune
//
// Env: DATABASE_URL and EASIER_S3_BUCKET (production: run it as a one-off task of the control plane's task
// definition, which has both), or EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { parseReleasesArgs, releasesMaintenance } from "../../apps/control-plane/src/ops/releases.ts";
import { ReleasePruner, s3ReleaseArtifacts } from "../../apps/control-plane/src/release-pruning.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";

const args = parseReleasesArgs(process.argv.slice(2));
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
const bucket = process.env["EASIER_S3_BUCKET"] ?? "";
const artifacts = bucket
  ? s3ReleaseArtifacts(new S3Client({ region: process.env["AWS_REGION"] ?? "eu-west-1" }), bucket)
  : null;
console.log(await releasesMaintenance(new ReleasePruner(store, artifacts, (line) => console.warn(line)), args));
process.exit(0);
