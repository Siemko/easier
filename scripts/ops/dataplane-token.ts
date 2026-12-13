#!/usr/bin/env bun
// An environment's data-plane tokens, the credentials its IAPs authenticate to the control plane with
// (docs/operations/dataplane-tokens.md): list, rotate (issue the next token and write it to the environment's
// secret), finish a rotation, revoke. Audited; the token itself is never printed (except --print, outside
// production).
//
//   bun scripts/ops/dataplane-token.ts --env hosted-dev --list
//   bun scripts/ops/dataplane-token.ts --env hosted-dev --rotate --operator you@example.com --reason "first token"
//   bun scripts/ops/dataplane-token.ts --env hosted-dev --finish --operator you@example.com --reason "rotation done"
//   bun scripts/ops/dataplane-token.ts --env hosted-dev --revoke edp_1a2b3c4d --operator you@example.com --reason "…"
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it and
// the environment role that may write the secret), or EASIER_DEV_DIR for a local SQLite control plane.
import { join, resolve } from "node:path";
import {
  dataPlaneToken,
  parseDataPlaneTokenArgs,
  resolveEnvRole,
  type SecretWriter,
} from "../../apps/control-plane/src/ops/dataplane-token.ts";
import { createEnvSecretWriter } from "../../apps/control-plane/src/runtime-aws.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const args = parseDataPlaneTokenArgs(process.argv.slice(2));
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

let writeSecret: SecretWriter | undefined;
if (args.action.kind === "rotate" && !args.action.print) {
  const role = await resolveEnvRole(store, args.env, process.env);
  if (typeof role === "string") {
    console.error(role);
    process.exit(1);
  }
  writeSecret = createEnvSecretWriter(role);
}

const result = await dataPlaneToken(store, args, {
  production: process.env["NODE_ENV"] === "production",
  writeSecret,
});
console.error(result.message);
if (result.token) process.stdout.write(`${result.token}\n`);
process.exit(result.ok ? 0 : 1);
