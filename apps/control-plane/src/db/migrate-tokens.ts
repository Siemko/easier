import {
  AGENT_TOKEN_DEFAULT_DAYS,
  CLI_TOKEN_TTL_MS,
  hashSecret,
  tokenPrefix,
  type TokenKind,
} from "../store/tokens.ts";
import type { DbAdapter, DbQueries } from "./adapter.ts";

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

/**
 * Token hygiene (hashed at rest, kinds, expiry, session binding). Databases from before it stored tokens and IAP auth
 * codes in plaintext: the `token` / `code` columns are renamed to `token_hash` / `code_hash` and every value replaced
 * by its SHA-256, in one transaction (Postgres: under an exclusive table lock, so concurrent startups do it once).
 * Existing tokens keep working: human tokens become `cli` tokens (90 days from now, renewed on use), agent tokens get
 * the default 90 days from now, service tokens never expire; all are bound to the user's current `session_ver`.
 */
export async function migrateTokens(db: DbAdapter, now = Date.now()): Promise<void> {
  // Done (the columns and the index are added in one transaction): don't take the table lock on every startup.
  const done =
    (await hasColumn(db, db.kind, "tokens", "session_ver")) &&
    !(await hasColumn(db, db.kind, "tokens", "token")) &&
    !(await hasColumn(db, db.kind, "auth_codes", "code"));
  if (done) return;
  // Everything under the lock: concurrent startups would otherwise race on the DDL itself.
  await db.transaction(async (tx) => {
    if (db.kind === "postgres") await tx.exec("LOCK TABLE tokens, auth_codes IN ACCESS EXCLUSIVE MODE");
    await addColumn(tx, db.kind, "tokens", "token_prefix", "TEXT NOT NULL DEFAULT ''");
    await addColumn(tx, db.kind, "tokens", "kind", "TEXT NOT NULL DEFAULT ''");
    await addColumn(tx, db.kind, "tokens", "expires_at", "BIGINT NOT NULL DEFAULT 0");
    await addColumn(tx, db.kind, "tokens", "last_used_at", "BIGINT NOT NULL DEFAULT 0");
    await addColumn(tx, db.kind, "tokens", "session_ver", "BIGINT NOT NULL DEFAULT 1");
    await tx.exec("CREATE INDEX IF NOT EXISTS tokens_user_idx ON tokens (user_id)");
    if (await hasColumn(tx, db.kind, "auth_codes", "code")) {
      await tx.exec("ALTER TABLE auth_codes RENAME COLUMN code TO code_hash");
      const codes = await tx.all<{ code_hash: string }>("SELECT code_hash FROM auth_codes");
      for (const { code_hash: raw } of codes) {
        await tx.run("UPDATE auth_codes SET code_hash = ? WHERE code_hash = ?", hashSecret(raw), raw);
      }
    }
    if (!(await hasColumn(tx, db.kind, "tokens", "token"))) return;
    await tx.exec("ALTER TABLE tokens RENAME COLUMN token TO token_hash");
    const rows = await tx.all<{ token_hash: string; actor_type: string; service: number | string }>(
      "SELECT token_hash, actor_type, service FROM tokens",
    );
    for (const row of rows) {
      const raw = row.token_hash;
      const kind: TokenKind = Number(row.service) === 1 ? "service" : row.actor_type === "agent" ? "agent" : "cli";
      const expiresAt =
        kind === "service" ? 0 : now + (kind === "agent" ? AGENT_TOKEN_DEFAULT_DAYS * 86_400_000 : CLI_TOKEN_TTL_MS);
      await tx.run(
        `UPDATE tokens SET token_hash = ?, token_prefix = ?, kind = ?, expires_at = ?, last_used_at = 0,
           session_ver = COALESCE((SELECT u.session_ver FROM users u WHERE u.id = tokens.user_id), 1)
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
