import { createHash, randomBytes } from "node:crypto";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { mapUserRow, type UserRecord } from "./records.ts";
import type { Users } from "./users.ts";

export interface MagicLinkTarget {
  readonly email: string;
  readonly app_id: string;
  readonly return_to: string;
}

interface MagicLinkRow {
  email: string;
  app_id: string;
  return_to: string;
  expires_at: number | string;
  used_at: number | string | null;
}

const SERVICE_TOKEN_RE = /^eas_[0-9a-f]{40,}$/;

function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export class Sessions {
  constructor(
    private readonly db: DbAdapter,
    private readonly users: Users,
  ) {}

  async createToken(userId: string, actorType: "human" | "agent" = "human"): Promise<string> {
    const token = `eas_${randomBytes(24).toString("hex")}`;
    await this.db.run(
      "INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, ?, ?, ?)",
      token,
      userId,
      actorType,
      new Date().toISOString(),
    );
    return token;
  }

  /**
   * Reconciles a service account with its configured credential. `generation` comes from the same secret version as
   * the token and must be bumped on every rotation (and to re-enable a disabled account).
   *
   * Fencing lives in `service_accounts`, which keeps the account's generation high-water mark even while it has no
   * tokens: a credential is only installed after atomically claiming a generation above the stored one (or equal to
   * it while the account is enabled). Every call then deletes all of the account's tokens except the configured one
   * at the current generation (minted ones included), re-checking its own insert against the current state. Stale,
   * delayed or concurrent startups therefore converge on the newest credential and can never restore a revoked one.
   *
   * Returns whether the caller's token is the active credential (false when a newer configuration superseded it).
   * Throws if the token is malformed or belongs to another user; never logs the token.
   */
  async ensureServiceToken(
    email: string,
    token: string,
    actorType: "human" | "agent",
    generation: number,
  ): Promise<{ readonly user: UserRecord; readonly active: boolean }> {
    if (!SERVICE_TOKEN_RE.test(token)) {
      throw new Error("service token must be 'eas_' followed by at least 40 lowercase hex characters");
    }
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new Error("service token generation must be a positive integer");
    }
    const user = await this.users.upsert(email);
    await this.db.run(
      `INSERT INTO service_accounts (email, generation, enabled, updated_at) VALUES (?, 0, 1, ?)
       ON CONFLICT (email) DO NOTHING`,
      user.email,
      new Date().toISOString(),
    );
    // Claim, install and prune commit together, under the account-row lock: a crash or a concurrent rotation /
    // disable can never leave a token from a superseded generation behind.
    return this.db.transaction(async (tx) => {
      const now = new Date().toISOString();
      await tx.run("UPDATE service_accounts SET updated_at = ? WHERE email = ?", now, user.email); // row lock
      const claimed = await tx.run(
        `UPDATE service_accounts SET generation = ?, enabled = 1, updated_at = ?
         WHERE email = ? AND (generation < ? OR (generation = ? AND enabled = 1))`,
        generation,
        now,
        user.email,
        generation,
        generation,
      );
      if (claimed.changes === 1) {
        await tx.run(
          `INSERT INTO tokens (token, user_id, actor_type, created_at, service, service_generation)
           VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT (token) DO NOTHING`,
          token,
          user.id,
          actorType,
          now,
          generation,
        );
        const row = await tx.get<{ user_id: string }>("SELECT user_id FROM tokens WHERE token = ?", token);
        if (row && row.user_id !== user.id) {
          throw new Error(`service token for ${user.email} is already assigned to another user`);
        }
        await tx.run(
          "UPDATE tokens SET actor_type = ?, service = 1, service_generation = ? WHERE token = ? AND user_id = ?",
          actorType,
          generation,
          token,
          user.id,
        );
      }
      await pruneServiceTokens(tx, user);
      const active = await tx.get("SELECT 1 AS ok FROM tokens WHERE token = ? AND user_id = ?", token, user.id);
      return { user, active: Boolean(active) };
    });
  }

  /**
   * Revokes every token of a service account and marks it disabled, keeping its generation: re-enabling it later
   * requires a higher generation, so stale configuration can't bring a revoked credential back.
   */
  async disableServiceAccount(emailRaw: string): Promise<void> {
    const email = emailRaw.trim().toLowerCase();
    await this.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO service_accounts (email, generation, enabled, updated_at) VALUES (?, 0, 0, ?)
         ON CONFLICT (email) DO UPDATE SET enabled = 0, updated_at = excluded.updated_at`,
        email,
        new Date().toISOString(),
      );
      // Looked up under the row lock, so an install that created the user just before is still pruned.
      const row = await tx.get<Record<string, unknown>>("SELECT * FROM users WHERE email = ?", email);
      if (row) await pruneServiceTokens(tx, mapUserRow(row));
    });
  }

  /** Revokes every token of `userId`. */
  async revokeAllForUser(userId: string): Promise<number> {
    return (await this.db.run("DELETE FROM tokens WHERE user_id = ?", userId)).changes;
  }

  async resolveToken(
    token: string,
  ): Promise<{ readonly user: UserRecord; readonly actorType: "human" | "agent" } | null> {
    // Runs on every authenticated request: resolve token and user in one round trip.
    const row = await this.db.get<Record<string, unknown> & { token_actor_type: "human" | "agent" }>(
      `SELECT u.*, t.actor_type AS token_actor_type FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token = ?`,
      token,
    );
    if (!row) return null;
    return { user: mapUserRow(row), actorType: row.token_actor_type };
  }

  async createAuthCode(appId: string, userId: string): Promise<string> {
    const code = `code_${randomBytes(20).toString("hex")}`;
    const expiresAt = Date.now() + 30_000;
    await this.db.run(
      "INSERT INTO auth_codes (code, app_id, user_id, expires_at) VALUES (?, ?, ?, ?)",
      code,
      appId,
      userId,
      expiresAt,
    );
    return code;
  }

  async consumeAuthCode(code: string, appId: string): Promise<UserRecord | null> {
    // DELETE ... RETURNING makes consumption single-use even under concurrent exchanges.
    const row = await this.db.get<{ app_id: string; user_id: string; expires_at: number | string }>(
      "DELETE FROM auth_codes WHERE code = ? RETURNING app_id, user_id, expires_at",
      code,
    );
    if (!row) return null;
    if (row.app_id !== appId || Number(row.expires_at) < Date.now()) {
      return null;
    }
    return this.users.getById(row.user_id);
  }

  async createMagicLink(
    emailRaw: string,
    options?: { readonly appId?: string; readonly returnTo?: string },
  ): Promise<{ readonly rawToken: string; readonly expiresAt: number } | { readonly rateLimited: true }> {
    const email = emailRaw.trim().toLowerCase();
    const now = Date.now();
    const windowStart = now - 10 * 60 * 1000;
    const recent = await this.db.get<{ cnt: number | string }>(
      "SELECT COUNT(*) AS cnt FROM magic_links WHERE email = ? AND created_at > ?",
      email,
      windowStart,
    );
    if (Number(recent?.cnt ?? 0) >= 5) {
      return { rateLimited: true };
    }

    const rawToken = randomBytes(32).toString("base64url");
    const tokenHash = hashToken(rawToken);
    const expiresAt = now + 10 * 60 * 1000;

    await this.db.run(
      `INSERT INTO magic_links (token_hash, email, app_id, return_to, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      tokenHash,
      email,
      options?.appId ?? "",
      options?.returnTo ?? "/",
      expiresAt,
      now,
    );

    return { rawToken, expiresAt };
  }

  async peekMagicLink(rawToken: string): Promise<MagicLinkTarget | null> {
    const row = await this.getMagicLinkRow(hashToken(rawToken));
    if (!row || row.used_at !== null || Number(row.expires_at) < Date.now()) {
      return null;
    }
    return { email: row.email, app_id: row.app_id, return_to: row.return_to };
  }

  async consumeMagicLink(rawToken: string): Promise<MagicLinkTarget | null> {
    const tokenHash = hashToken(rawToken);
    const now = Date.now();
    const row = await this.getMagicLinkRow(tokenHash);
    if (!row || row.used_at !== null || Number(row.expires_at) < now) {
      return null;
    }
    const res = await this.db.run(
      "UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL",
      now,
      tokenHash,
    );
    if (res.changes < 1) return null;
    return { email: row.email, app_id: row.app_id, return_to: row.return_to };
  }

  private getMagicLinkRow(tokenHash: string): Promise<MagicLinkRow | null> {
    return this.db.get<MagicLinkRow>(
      "SELECT email, app_id, return_to, expires_at, used_at FROM magic_links WHERE token_hash = ?",
      tokenHash,
    );
  }
}

/** Deletes every token of the account except the configured one at its current generation (none if disabled). */
async function pruneServiceTokens(tx: DbQueries, user: UserRecord): Promise<void> {
  await tx.run(
    `DELETE FROM tokens WHERE user_id = ? AND token <> COALESCE((
       SELECT t.token FROM tokens t JOIN service_accounts s ON s.email = ?
       WHERE t.user_id = ? AND t.service = 1 AND s.enabled = 1 AND t.service_generation = s.generation
       ORDER BY t.token DESC LIMIT 1
     ), '')`,
    user.id,
    user.email,
    user.id,
  );
}
