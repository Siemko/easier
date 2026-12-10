import { createHash, randomBytes } from "node:crypto";
import type { DbAdapter } from "../db/adapter.ts";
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
   * Reconciles a service account with its configured credential. `generation` comes from the same secret as the
   * token and must be bumped on every rotation; it fences out stale configuration.
   *
   * The account ends up with exactly one token: the configured one with the highest (generation, token). A token
   * older than one already present is never inserted, and every call finishes by deleting all other tokens of the
   * account (minted ones included) in one statement that reads the current maximum. Each task re-checks its own
   * insert that way, so concurrent or delayed startups with stale configuration converge to the newest credential and
   * can never restore a revoked one. Throws if the token is malformed or belongs to another user; never logs it.
   */
  async ensureServiceToken(
    email: string,
    token: string,
    actorType: "human" | "agent",
    generation: number,
  ): Promise<UserRecord> {
    if (!SERVICE_TOKEN_RE.test(token)) {
      throw new Error("service token must be 'eas_' followed by at least 40 lowercase hex characters");
    }
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new Error("service token generation must be a positive integer");
    }
    const user = await this.users.upsert(email);
    await this.db.run(
      `INSERT INTO tokens (token, user_id, actor_type, created_at, service, service_generation)
       SELECT ?, ?, ?, ?, 1, ?
       WHERE NOT EXISTS (SELECT 1 FROM tokens WHERE user_id = ? AND service = 1 AND service_generation > ?)
       ON CONFLICT (token) DO NOTHING`,
      token,
      user.id,
      actorType,
      new Date().toISOString(),
      generation,
      user.id,
      generation,
    );
    const row = await this.db.get<{
      user_id: string;
      actor_type: string;
      service: unknown;
      service_generation: unknown;
    }>("SELECT user_id, actor_type, service, service_generation FROM tokens WHERE token = ?", token);
    if (row && row.user_id !== user.id) {
      throw new Error(`service token for ${user.email} is already assigned to another user`);
    }
    if (
      row &&
      (row.actor_type !== actorType || Number(row.service) !== 1 || Number(row.service_generation) !== generation)
    ) {
      await this.db.run(
        "UPDATE tokens SET actor_type = ?, service = 1, service_generation = ? WHERE token = ?",
        actorType,
        generation,
        token,
      );
    }
    // Keep only the newest configured credential (this one, unless a newer generation exists).
    await this.db.run(
      `DELETE FROM tokens WHERE user_id = ? AND token <> COALESCE((
         SELECT token FROM tokens WHERE user_id = ? AND service = 1
         ORDER BY service_generation DESC, token DESC LIMIT 1
       ), '')`,
      user.id,
      user.id,
    );
    return user;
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
