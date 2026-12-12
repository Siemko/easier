import type { DbQueries } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import {
  appDomainOfApps,
  hasTable,
  isValidAppDomain,
  MAX_APP_DOMAIN_LENGTH,
  planAppDomainMove,
  type AppDomainMove,
} from "../store/apps.ts";
import type { ControlPlaneStore } from "../store/index.ts";

export interface AppDomainArgs {
  readonly envId: string;
  /** The new app domain; absent: only show the environment's current one. */
  readonly to?: string;
  /** Who is doing this (recorded in the audit log). */
  readonly operator: string;
  /** Without it, only report what would change (through a read-only connection). */
  readonly apply: boolean;
  /** Give apps whose (legacy) slug isn't a valid DNS label a new slug, instead of refusing the move. */
  readonly renameInvalid: boolean;
}

export interface AppDomainResult {
  readonly ok: boolean;
  readonly message: string;
}

const USAGE =
  "Usage: bun scripts/ops/app-domain.ts --env <id> [--to <domain> --operator <email> [--rename-invalid] [--apply]]\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane;\n" +
  "     EASIER_DEFAULT_ENV_ID (the control plane's default environment).";

export function parseAppDomainArgs(argv: readonly string[]): AppDomainArgs | string {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const envId = value("--env") ?? "";
  const to = value("--to")?.trim().toLowerCase();
  const operator = value("--operator") ?? "";
  const apply = argv.includes("--apply");
  const renameInvalid = argv.includes("--rename-invalid");
  if (!envId) return `--env <id> is required\n${USAGE}`;
  if (to !== undefined && !/^[^@\s]+@[^@\s]+$/.test(operator)) return `--operator <email> is required\n${USAGE}`;
  if (to === undefined && (apply || renameInvalid)) return `--apply and --rename-invalid need --to <domain>\n${USAGE}`;
  return { envId, ...(to === undefined ? {} : { to }), operator, apply, renameInvalid };
}

/** The dry run's (or the applied move's) report: what moves, what is renamed, and what blocks the move. */
export function formatMove(move: AppDomainMove): string {
  const head = move.applied
    ? `environment ${move.envId}: app domain ${move.from} -> ${move.to}; moved ${move.apps.length} app(s), IAPs resynced`
    : `DRY RUN (add --apply): environment ${move.envId}: app domain ${move.from} -> ${move.to}`;
  const lines = [head];
  if (!move.applied) lines.push(`${move.apps.length} app(s) would move:`);
  for (const a of move.apps) {
    lines.push(`  ${a.slug}: ${a.from} -> ${a.to}${a.newSlug ? ` (renamed to ${a.newSlug})` : ""}`);
  }
  if (move.problems.length > 0) {
    lines.push(`${move.problems.length} problem(s): --apply refuses (nothing moves) until they are resolved:`);
    for (const p of move.problems) lines.push(`  ${p.id} (slug '${p.slug}'): ${p.problem}`);
  } else if (!move.applied) {
    lines.push("no problems: --apply would move them all");
  }
  return lines.join("\n");
}

/** The environments whose apps the move takes: also `local` for a default environment yet to adopt them. */
function envIdsOf(envId: string, defaultEnvId: string): string[] {
  return envId === defaultEnvId && defaultEnvId !== "local" ? [envId, "local"] : [envId];
}

/**
 * Status and dry run, on a read-only connection (scripts/ops/app-domain.ts opens one: no migrations, writes refused):
 * the environment's app domain as the control plane would take it (stored, else a BYOC environment's own, else the
 * one its apps use), and the plan of a move.
 */
export async function appDomainReadOnly(
  q: DbQueries,
  kind: "sqlite" | "postgres",
  args: AppDomainArgs,
  defaultEnvId: string,
): Promise<AppDomainResult> {
  if (args.apply) throw new Error("--apply needs the writable store (applyAppDomain)");
  const envIds = envIdsOf(args.envId, defaultEnvId);
  const stored = (await hasTable(q, kind, "app_domains"))
    ? await q.get<{ app_domain: string }>("SELECT app_domain FROM app_domains WHERE env_id = ?", args.envId)
    : null;
  const env = await q.get<{ app_domain: string }>("SELECT app_domain FROM environments WHERE id = ?", args.envId);
  const current = stored?.app_domain ?? env?.app_domain ?? (await appDomainOfApps(q, envIds));
  const where = stored ? "stored" : env ? "the environment's" : current ? "from its apps' hostnames, not stored yet" : "";
  if (args.to === undefined) {
    return {
      ok: true,
      message: current
        ? `environment ${args.envId}: apps are on ${current} (${where})`
        : `environment ${args.envId}: no app domain yet`,
    };
  }
  if (!isValidAppDomain(args.to)) {
    return { ok: false, message: `refused: '${args.to}' is not a valid app domain (at most ${MAX_APP_DOMAIN_LENGTH} characters)` };
  }
  const move = await planAppDomainMove(q, {
    envId: args.envId,
    envIds,
    from: current ?? "(none)",
    to: args.to,
    renameInvalid: args.renameInvalid,
  });
  return { ok: true, message: formatMove(move) };
}

/** `--apply`: the move itself, through the writable store (one transaction; refused while the plan has problems). */
export async function applyAppDomain(store: ControlPlaneStore, args: AppDomainArgs): Promise<AppDomainResult> {
  if (!args.apply || args.to === undefined) throw new Error("applyAppDomain needs --to and --apply");
  try {
    const move = await store.apps.moveAppDomain(args.envId, args.to, args.operator, {
      apply: true,
      renameInvalid: args.renameInvalid,
    });
    return { ok: true, message: formatMove(move) };
  } catch (err) {
    if (err instanceof DomainError) return { ok: false, message: `refused: ${err.message}` };
    throw err;
  }
}
