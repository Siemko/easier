import { DomainError } from "../errors.ts";
import type { ControlPlaneStore } from "../store/index.ts";

export interface AppDomainArgs {
  readonly envId: string;
  /** The new app domain; absent: only show the environment's current one. */
  readonly to?: string;
  /** Who is doing this (recorded in the audit log). */
  readonly operator: string;
  /** Without it, only report what would change. */
  readonly apply: boolean;
}

export interface AppDomainResult {
  readonly ok: boolean;
  readonly message: string;
}

const USAGE =
  "Usage: bun scripts/ops/app-domain.ts --env <id> [--to <domain> --operator <email> [--apply]]\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane.";

export function parseAppDomainArgs(argv: readonly string[]): AppDomainArgs | string {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const envId = value("--env") ?? "";
  const to = value("--to")?.trim().toLowerCase();
  const operator = value("--operator") ?? "";
  if (!envId) return `--env <id> is required\n${USAGE}`;
  if (to !== undefined && !/^[^@\s]+@[^@\s]+$/.test(operator)) return `--operator <email> is required\n${USAGE}`;
  if (to === undefined && argv.includes("--apply")) return `--apply needs --to <domain>\n${USAGE}`;
  return { envId, ...(to === undefined ? {} : { to }), operator, apply: argv.includes("--apply") };
}

/**
 * Shows an environment's app domain, or moves it (docs/operations/app-domain.md): a dry run by default; with `apply`,
 * the domain and every app's hostname change in one transaction (audited, IAPs resynced). Run it only once every
 * control-plane task runs an image that reads the stored domain, so no task still writes hostnames on the old one.
 */
export async function appDomain(store: ControlPlaneStore, args: AppDomainArgs): Promise<AppDomainResult> {
  const current = await store.apps.appDomainFor(args.envId);
  if (args.to === undefined) return { ok: true, message: `environment ${args.envId}: apps are on ${current}` };
  try {
    const move = await store.apps.moveAppDomain(args.envId, args.to, args.operator, { apply: args.apply });
    const lines = move.apps.map((a) => `  ${a.slug}: ${a.from} -> ${a.to}`);
    const head = move.applied
      ? `environment ${args.envId}: app domain ${move.from} -> ${move.to}; moved ${move.apps.length} app(s), IAPs resynced`
      : `DRY RUN (add --apply): environment ${args.envId}: app domain ${move.from} -> ${move.to} would move ` +
        `${move.apps.length} app(s)`;
    return { ok: true, message: [head, ...lines].join("\n") };
  } catch (err) {
    if (err instanceof DomainError) return { ok: false, message: `refused: ${err.message}` };
    throw err;
  }
}
