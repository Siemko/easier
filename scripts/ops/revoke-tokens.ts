#!/usr/bin/env bun
// Incident response: signs one user (or everyone) out everywhere, as `POST /v1/auth/logout-all` does: every browser
// and app session and every CLI token is revoked, agent tokens too with --agent-tokens, and the IAPs are told
// (`user.revoked`). Audited per user with the operator and reason. Talks to the control plane's database directly.
//
//   bun scripts/ops/revoke-tokens.ts --user alice@acme.com --operator you@example.com --reason "laptop stolen"
//   bun scripts/ops/revoke-tokens.ts --all --confirm-all --agent-tokens --operator you@example.com --reason "…" --dry-run
//
// Env: DATABASE_URL (production: run it as a one-off task of the control plane's task definition, which has it), or
// EASIER_DEV_DIR for a local SQLite control plane (default .easier-dev).
import { join, resolve } from "node:path";
import { parseRevokeTokensArgs, revokeTokens } from "../../apps/control-plane/src/ops/revoke-tokens.ts";
import { ControlPlaneStore } from "../../apps/control-plane/src/store/index.ts";
import { databaseUrlFromEnv } from "../../apps/control-plane/src/db/database-url.ts";

const args = parseRevokeTokensArgs(process.argv.slice(2));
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
const result = await revokeTokens(store, args);
(result.ok ? console.log : console.error)(result.message);
process.exit(result.ok ? 0 : 1);
