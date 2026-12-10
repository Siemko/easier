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
   * Makes `token` a human token for the user `email` (created if missing). Idempotent and safe to run from several
   * tasks at once. Throws if the token is malformed or already belongs to another user. Never include the token in
   * errors or logs.
   */
  /**
   * Makes `token` the ONLY valid credential of the service account `email`, with the given actor type: the user is
   * created if needed and every other token it holds is revoked, so rotating the configured secret (and redeploying)
   * revokes the previous one. Idempotent and safe for concurrent startups.
   */
  async ensureServiceToken(email: string, token: string, actorType: "human" | "agent"): Promise<UserRecord> {
    if (!SERVICE_TOKEN_RE.test(token)) {
      throw new Error("service token must be 'eas_' followed by at least 40 lowercase hex characters");
    }
    const user = await this.users.upsert(email);
    await this.db.run(
      `INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (token) DO NOTHING`,
      token,
      user.id,
      actorType,
      new Date().toISOString(),
    );
    const row = await this.db.get<{ user_id: string; actor_type: string }>(
      "SELECT user_id, actor_type FROM tokens WHERE token = ?",
      token,
    );
    if (row?.user_id !== user.id) {
      throw new Error(`service token for ${user.email} is already assigned to another user`);
    }
    if (row.actor_type !== actorType) {
      await this.db.run("UPDATE tokens SET actor_type = ? WHERE token = ?", actorType, token);
    }
    await this.db.run("DELETE FROM tokens WHERE user_id = ? AND token <> ?", user.id, token);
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
