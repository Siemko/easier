import {
  AGENT_TOKEN_MAX_DAYS,
  CLI_TOKEN_TTL_MS,
  hashSecret,
  TOKEN_PREFIX_LENGTH,
  tokenPrefix,
  type TokenKind,
} from "../store/tokens.ts";
import { retryWhileSqliteBusy, type DbAdapter, type DbQueries } from "./adapter.ts";

async function hasColumn(q: DbQueries, kind: DbAdapter["kind"], table: string, col: string): Promise<boolean> {
  if (kind === "postgres") {
    const row = await q.get(
      `SELECT 1 AS ok FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?`,
      table,
      col,
    );
    return row !== null;
  }
  const cols = await q.all<{ name: string }>(`PRAGMA table_info(${table})`);
  return cols.some((c) => c.name === col);
}

async function addColumn(q: DbQueries, kind: DbAdapter["kind"], table: string, col: string, ddl: string) {
  if (!(await hasColumn(q, kind, table, col))) await q.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}

/** Migrated agent tokens get the longest lifetime a new one can have, not one shared 90-day cliff. */
const MIGRATED_AGENT_TTL_MS = AGENT_TOKEN_MAX_DAYS * 86_400_000;

/**
 * Token hygiene (hashed at rest, kinds, expiry, session binding). Databases from before it stored tokens and IAP auth
 * codes in plaintext: the `token` / `code` columns are renamed to `token_hash` / `code_hash` and every value replaced
 * by its SHA-256, in one transaction (Postgres: under an exclusive table lock, so concurrent startups do it once, with
 * set-based statements so the lock is held briefly). Existing tokens keep working: human tokens become `cli` tokens
 * (90 days from now, renewed on use), agent tokens get the 1-year maximum from now, service tokens never expire; all
 * are bound to the user's current `session_ver`, and so are pending auth codes. SQLite: retried (bounded) while another
 * process holds the database.
 */
export async function migrateTokens(db: DbAdapter, now = Date.now()): Promise<void> {
  await retryWhileSqliteBusy(db, () => migrateTokensOnce(db, now));
}

async function migrateTokensOnce(db: DbAdapter, now: number): Promise<void> {
  // Done (the columns and the index are added in one transaction): don't take the table lock on every startup.
  const done =
    (await hasColumn(db, db.kind, "tokens", "session_ver")) &&
    (await hasColumn(db, db.kind, "auth_codes", "session_ver")) &&
    !(await hasColumn(db, db.kind, "tokens", "token")) &&
    !(await hasColumn(db, db.kind, "auth_codes", "code"));
  if (done) return;
  const pg = db.kind === "postgres";
  const userVer = (table: string) => `COALESCE((SELECT u.session_ver FROM users u WHERE u.id = ${table}.user_id), 1)`;
  // Everything under the lock: concurrent startups would otherwise race on the DDL itself.
  await db.transaction(async (tx) => {
    if (pg) await tx.exec("LOCK TABLE tokens, auth_codes IN ACCESS EXCLUSIVE MODE");
    await addColumn(tx, db.kind, "tokens", "token_prefix", "TEXT NOT NULL DEFAULT ''");
    await addColumn(tx, db.kind, "tokens", "kind", "TEXT NOT NULL DEFAULT ''");
    await addColumn(tx, db.kind, "tokens", "expires_at", "BIGINT NOT NULL DEFAULT 0");
    await addColumn(tx, db.kind, "tokens", "last_used_at", "BIGINT NOT NULL DEFAULT 0");
    await addColumn(tx, db.kind, "tokens", "session_ver", "BIGINT NOT NULL DEFAULT 1");
    await tx.exec("CREATE INDEX IF NOT EXISTS tokens_user_idx ON tokens (user_id)");
    if (!(await hasColumn(tx, db.kind, "auth_codes", "session_ver"))) {
      await tx.exec("ALTER TABLE auth_codes ADD COLUMN session_ver BIGINT NOT NULL DEFAULT 0");
      await tx.run(`UPDATE auth_codes SET session_ver = ${userVer("auth_codes")}`);
    }

    if (await hasColumn(tx, db.kind, "auth_codes", "code")) {
      await tx.exec("ALTER TABLE auth_codes RENAME COLUMN code TO code_hash");
      if (pg) {
        // Same bytes as the app's hashSecret: SHA-256 of the UTF-8 encoding, lowercase hex.
        await tx.run(
          `UPDATE auth_codes SET code_hash = encode(sha256(convert_to(code_hash, 'UTF8')), 'hex')
           WHERE code_hash !~ '^[0-9a-f]{64}$'`,
        );
      } else {
        const codes = await tx.all<{ code_hash: string }>("SELECT code_hash FROM auth_codes");
        for (const { code_hash: raw } of codes) {
          await tx.run("UPDATE auth_codes SET code_hash = ? WHERE code_hash = ?", hashSecret(raw), raw);
        }
      }
    }

    if (!(await hasColumn(tx, db.kind, "tokens", "token"))) return;
    await tx.exec("ALTER TABLE tokens RENAME COLUMN token TO token_hash");
    const cliExpiry = now + CLI_TOKEN_TTL_MS;
    const agentExpiry = now + MIGRATED_AGENT_TTL_MS;
    if (pg) {
      // One statement (every right-hand side sees the row's old, plaintext value).
      await tx.run(
        `UPDATE tokens SET
           token_hash = encode(sha256(convert_to(token_hash, 'UTF8')), 'hex'),
           token_prefix = left(token_hash, ${TOKEN_PREFIX_LENGTH}),
           kind = CASE WHEN service = 1 THEN 'service' WHEN actor_type = 'agent' THEN 'agent' ELSE 'cli' END,
           expires_at = CASE WHEN service = 1 THEN 0 WHEN actor_type = 'agent' THEN ?::bigint ELSE ?::bigint END,
           last_used_at = 0,
           session_ver = ${userVer("tokens")}
         WHERE token_hash !~ '^[0-9a-f]{64}$'`,
        agentExpiry,
        cliExpiry,
      );
      return;
    }
    const rows = await tx.all<{ token_hash: string; actor_type: string; service: number | string }>(
      "SELECT token_hash, actor_type, service FROM tokens",
    );
    for (const row of rows) {
      const raw = row.token_hash;
      const kind: TokenKind = Number(row.service) === 1 ? "service" : row.actor_type === "agent" ? "agent" : "cli";
      const expiresAt = kind === "service" ? 0 : kind === "agent" ? agentExpiry : cliExpiry;
      await tx.run(
        `UPDATE tokens SET token_hash = ?, token_prefix = ?, kind = ?, expires_at = ?, last_used_at = 0,
           session_ver = ${userVer("tokens")}
         WHERE token_hash = ?`,
        hashSecret(raw),
        tokenPrefix(raw),
        kind,
        expiresAt,
        raw,
      );
    }
  });
}
