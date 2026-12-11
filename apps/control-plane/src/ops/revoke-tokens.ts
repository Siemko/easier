import type { ControlPlaneStore, UserRecord } from "../store/index.ts";

export interface RevokeTokensArgs {
  /** One user's email, or every user. */
  readonly target: { readonly user: string } | "all";
  /** Also revoke agent tokens (MCP, CI). */
  readonly agentTokens: boolean;
  /** Who is doing this, and why (recorded in the audit log). */
  readonly operator: string;
  readonly reason: string;
  /** Only report what would be revoked. */
  readonly dryRun: boolean;
}

export interface RevokeTokensResult {
  readonly ok: boolean;
  readonly message: string;
}

const USAGE =
  "Usage: bun scripts/ops/revoke-tokens.ts (--user <email> | --all --confirm-all) [--agent-tokens] [--dry-run]\n" +
  "         --operator <email> --reason <text>\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane.";

export function parseRevokeTokensArgs(argv: readonly string[]): RevokeTokensArgs | string {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const user = value("--user");
  const all = argv.includes("--all");
  const operator = value("--operator") ?? "";
  const reason = (value("--reason") ?? "").trim();
  if (Boolean(user) === all) return `exactly one of --user <email> or --all\n${USAGE}`;
  if (all && !argv.includes("--confirm-all")) {
    return `--all signs EVERY user out (and with --agent-tokens stops every agent): add --confirm-all\n${USAGE}`;
  }
  if (!/^[^@\s]+@[^@\s]+$/.test(operator)) return `--operator <email> is required\n${USAGE}`;
  if (reason.length < 3) return `--reason <text> is required (it goes to the audit log)\n${USAGE}`;
  return {
    target: all ? "all" : { user: user! },
    agentTokens: argv.includes("--agent-tokens"),
    operator,
    reason,
    dryRun: argv.includes("--dry-run"),
  };
}

/**
 * Incident response: "sign out everywhere" on behalf of one user or everyone, through the same path as the API
 * (`Sessions.signOutEverywhere`: session_ver bump, browser sessions and CLI tokens revoked, agent tokens with
 * `agentTokens`, `user.revoked` published to every environment's IAPs in the same transaction), audited per user.
 * Service accounts' configured credentials are never touched (rotate those by generation).
 */
export async function revokeTokens(store: ControlPlaneStore, args: RevokeTokensArgs): Promise<RevokeTokensResult> {
  let users: UserRecord[];
  if (args.target === "all") {
    const rows = await store.db.all<{ email: string }>("SELECT email FROM users ORDER BY email");
    users = (await Promise.all(rows.map((r) => store.users.getByEmail(r.email)))).filter(
      (u): u is UserRecord => u !== null,
    );
  } else {
    const user = await store.users.getByEmail(args.target.user);
    if (!user) return { ok: false, message: `No user ${args.target.user}` };
    users = [user];
  }
  const kinds = args.agentTokens ? ["session", "cli", "agent"] : ["session", "cli"];
  const scope = args.agentTokens ? "browser/app sessions, CLI and agent tokens" : "browser/app sessions and CLI tokens";

  if (args.dryRun) {
    const lines: string[] = [];
    for (const user of users) {
      const live = (await store.sessions.listTokens(user.id)).filter((t) => kinds.includes(t.kind)).length;
      lines.push(`${user.email}: would revoke ${live} token(s) and end app sessions (session_ver ${user.session_ver})`);
    }
    return { ok: true, message: [`Dry run (${scope}):`, ...lines].join("\n") };
  }

  const lines: string[] = [];
  for (const user of users) {
    try {
      const { sessionVer, revoked } = await store.sessions.signOutEverywhere(user.id, {
        agentTokens: args.agentTokens,
        inTx: (tx, result) =>
          store.audit.record(
            "",
            args.operator,
            "operator",
            "user.signed_out_everywhere",
            `Operator revoked ${scope}: ${args.reason}`,
            {
              user_id: user.id,
              email: user.email,
              reason: args.reason,
              revoked: result.revoked,
              session_ver: result.sessionVer,
              agent_tokens: args.agentTokens,
            },
            tx,
          ),
      });
      lines.push(`${user.email}: revoked ${revoked} token(s); session_ver ${sessionVer} (IAPs told)`);
    } catch (err) {
      lines.push(`${user.email}: FAILED: ${(err as Error).message}`);
      return { ok: false, message: [...lines, "Stopped; re-run to continue (it is idempotent per user)."].join("\n") };
    }
  }
  return { ok: true, message: [`Revoked ${scope} for ${users.length} user(s):`, ...lines].join("\n") };
}
