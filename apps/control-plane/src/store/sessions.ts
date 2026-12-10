import { randomBytes } from "node:crypto";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { mapUserRow, type UserRecord } from "./records.ts";
import {
  AUTH_CODE_TTL_MS,
  CLI_TOKEN_TTL_MS,
  EXPIRED_TOKEN_RETENTION_MS,
  hashSecret,
  MAGIC_LINK_TTL_MS,
  newToken,
  SESSION_TTL_MS,
  SLIDING_KINDS,
  slidingTtlMs,
  TOKEN_TOUCH_INTERVAL_MS,
  tokenPrefix,
  AGENT_TOKEN_DEFAULT_DAYS,
  type TokenKind,
} from "./tokens.ts";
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

/** A token as minted: the raw value is returned exactly once and never stored. */
export interface IssuedToken {
  readonly token: string;
  readonly prefix: string;
  readonly kind: TokenKind;
  readonly actor_type: "human" | "agent";
  /** Epoch milliseconds (0: never). */
  readonly expires_at: number;
}

/** An authenticated token. */
export interface ResolvedToken {
  readonly user: UserRecord;
  readonly actorType: "human" | "agent";
  readonly kind: TokenKind;
  readonly tokenHash: string;
  readonly prefix: string;
  /** Epoch milliseconds (0: never), after any renewal this lookup did. */
  readonly expiresAt: number;
  /** True when this lookup slid the expiry forward (a cookie carrying it should be refreshed too). */
  readonly renewed: boolean;
}

export type AuthResult =
  | { readonly ok: true; readonly token: ResolvedToken }
  | {
      readonly ok: false;
      readonly error: "invalid_token" | "token_expired";
      readonly kind?: TokenKind;
      readonly expiresAt?: number;
    };

/** A token as listed for its owner: identified by its prefix, never the secret or its hash. */
export interface TokenSummary {
  readonly prefix: string;
  readonly kind: TokenKind;
  readonly actor_type: "human" | "agent";
  readonly created_at: string;
  readonly expires_at: number;
  readonly last_used_at: number;
}

const SERVICE_TOKEN_RE = /^eas_[0-9a-f]{40,}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const TOKEN_KINDS: ReadonlySet<string> = new Set(["session", "cli", "agent", "service"]);

function rowKind(kind: unknown, actorType: unknown): TokenKind {
  if (typeof kind === "string" && TOKEN_KINDS.has(kind)) return kind as TokenKind;
  return actorType === "agent" ? "agent" : "cli";
}

export class Sessions {
  constructor(
    private readonly db: DbAdapter,
    private readonly users: Users,
  ) {}

  /**
   * Mints a token for `userId`: a browser `session`, a `cli` token (both human, bound to the user's current
   * `session_ver`), or an `agent` token living `agentDays` days (default 90).
   */
  async createToken(
    userId: string,
    kind: Exclude<TokenKind, "service">,
    options: { readonly agentDays?: number; readonly now?: number } = {},
  ): Promise<IssuedToken> {
    const now = options.now ?? Date.now();
    const token = newToken();
    const actorType = kind === "agent" ? "agent" : "human";
    const expiresAt =
      kind === "agent"
        ? now + (options.agentDays ?? AGENT_TOKEN_DEFAULT_DAYS) * DAY_MS
        : now + (kind === "session" ? SESSION_TTL_MS : CLI_TOKEN_TTL_MS);
    // session_ver is read in the same statement: a concurrent "sign out everywhere" either deletes this row or leaves
    // it bound to the old version (rejected on use).
    const res = await this.db.run(
      `INSERT INTO tokens (token_hash, token_prefix, user_id, actor_type, kind, created_at, expires_at, last_used_at,
         session_ver)
       SELECT ?, ?, id, ?, ?, ?, ?, ?, session_ver FROM users WHERE id = ?`,
      hashSecret(token),
      tokenPrefix(token),
      actorType,
      kind,
      new Date(now).toISOString(),
      expiresAt,
      now,
      userId,
    );
    if (res.changes !== 1) throw new Error(`cannot mint a token: unknown user ${userId}`);
    return { token, prefix: tokenPrefix(token), kind, actor_type: actorType, expires_at: expiresAt };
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
   * Only the token's hash is stored; service tokens don't expire (rotation is by generation).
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
    const tokenHash = hashSecret(token);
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
          `INSERT INTO tokens (token_hash, token_prefix, user_id, actor_type, kind, created_at, expires_at, last_used_at,
             session_ver, service, service_generation)
           VALUES (?, ?, ?, ?, 'service', ?, 0, 0, ?, 1, ?) ON CONFLICT (token_hash) DO NOTHING`,
          tokenHash,
          tokenPrefix(token),
          user.id,
          actorType,
          now,
          user.session_ver,
          generation,
        );
        const row = await tx.get<{ user_id: string }>("SELECT user_id FROM tokens WHERE token_hash = ?", tokenHash);
        if (row && row.user_id !== user.id) {
          throw new Error(`service token for ${user.email} is already assigned to another user`);
        }
        await tx.run(
          `UPDATE tokens SET actor_type = ?, kind = 'service', expires_at = 0, service = 1, service_generation = ?
           WHERE token_hash = ? AND user_id = ?`,
          actorType,
          generation,
          tokenHash,
          user.id,
        );
      }
      await pruneServiceTokens(tx, user);
      const active = await tx.get(
        "SELECT 1 AS ok FROM tokens WHERE token_hash = ? AND user_id = ?",
        tokenHash,
        user.id,
      );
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

  /**
   * Authenticates a raw token. Rejects unknown tokens, `session`/`cli` tokens from before the user's last "sign out
   * everywhere", and expired tokens (told apart, so clients can say so). Slides the expiry of `session` and `cli`
   * tokens forward on use (written at most hourly, like `last_used_at`).
   */
  async authenticate(raw: string, now = Date.now()): Promise<AuthResult> {
    if (!raw) return { ok: false, error: "invalid_token" };
    const tokenHash = hashSecret(raw);
    // Runs on every authenticated request: resolve token and user in one round trip.
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT u.*, t.actor_type AS t_actor_type, t.kind AS t_kind, t.token_prefix AS t_prefix,
         t.expires_at AS t_expires_at, t.last_used_at AS t_last_used_at, t.session_ver AS t_session_ver
       FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`,
      tokenHash,
    );
    if (!row) return { ok: false, error: "invalid_token" };
    const user = mapUserRow(row);
    const kind = rowKind(row["t_kind"], row["t_actor_type"]);
    if (SLIDING_KINDS.has(kind) && Number(row["t_session_ver"]) !== user.session_ver) {
      return { ok: false, error: "invalid_token" };
    }
    let expiresAt = Number(row["t_expires_at"]);
    if (expiresAt > 0 && expiresAt <= now) return { ok: false, error: "token_expired", kind, expiresAt };

    let renewed = false;
    const lastUsed = Number(row["t_last_used_at"]);
    if (now - lastUsed >= TOKEN_TOUCH_INTERVAL_MS) {
      // Conditional on the value read: concurrent requests write once.
      if (SLIDING_KINDS.has(kind)) {
        const next = now + slidingTtlMs(kind);
        const res = await this.db.run(
          "UPDATE tokens SET last_used_at = ?, expires_at = ? WHERE token_hash = ? AND last_used_at = ?",
          now,
          next,
          tokenHash,
          lastUsed,
        );
        if (res.changes === 1) {
          renewed = true;
          expiresAt = next;
        }
      } else {
        await this.db.run(
          "UPDATE tokens SET last_used_at = ? WHERE token_hash = ? AND last_used_at = ?",
          now,
          tokenHash,
          lastUsed,
        );
      }
    }
    return {
      ok: true,
      token: {
        user,
        actorType: row["t_actor_type"] === "agent" ? "agent" : "human",
        kind,
        tokenHash,
        prefix: String(row["t_prefix"] ?? ""),
        expiresAt,
        renewed,
      },
    };
  }

  /** `authenticate`, for callers that only need to know whether the token is valid. */
  async resolveToken(raw: string): Promise<ResolvedToken | null> {
    const result = await this.authenticate(raw);
    return result.ok ? result.token : null;
  }

  /** Revokes one token (sign out). Service credentials are managed by configuration only. */
  async revokeToken(tokenHash: string): Promise<boolean> {
    const res = await this.db.run("DELETE FROM tokens WHERE token_hash = ? AND kind <> 'service'", tokenHash);
    return res.changes > 0;
  }

  /** Revokes the user's token(s) with this display prefix. */
  async revokeByPrefix(userId: string, prefix: string): Promise<number> {
    if (!prefix) return 0;
    const res = await this.db.run(
      "DELETE FROM tokens WHERE user_id = ? AND token_prefix = ? AND kind <> 'service'",
      userId,
      prefix,
    );
    return res.changes;
  }

  /** The user's valid tokens (browser sessions, CLI and agent tokens), oldest first. */
  async listTokens(userId: string, now = Date.now()): Promise<TokenSummary[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT t.token_prefix, t.kind, t.actor_type, t.created_at, t.expires_at, t.last_used_at
       FROM tokens t JOIN users u ON u.id = t.user_id
       WHERE t.user_id = ? AND t.kind <> 'service' AND (t.expires_at = 0 OR t.expires_at > ?)
         AND (t.kind NOT IN ('session', 'cli') OR t.session_ver = u.session_ver)
       ORDER BY t.created_at ASC`,
      userId,
      now,
    );
    return rows.map((r) => ({
      prefix: String(r["token_prefix"]),
      kind: rowKind(r["kind"], r["actor_type"]),
      actor_type: r["actor_type"] === "agent" ? "agent" : "human",
      created_at: String(r["created_at"]),
      expires_at: Number(r["expires_at"]),
      last_used_at: Number(r["last_used_at"]),
    }));
  }

  /**
   * "Sign out everywhere": bumps the user's `session_ver` (which also ends their app sessions at the IAPs, once told)
   * and revokes every browser session and CLI token; agent tokens too when `agentTokens` is set.
   */
  async signOutEverywhere(
    userId: string,
    options: {
      readonly agentTokens?: boolean;
      /** Runs in the same transaction with the new version (to publish it to the IAPs atomically). */
      readonly publish?: (tx: DbQueries, sessionVer: number) => Promise<void>;
    } = {},
  ): Promise<{ readonly sessionVer: number; readonly revoked: number }> {
    return this.db.transaction(async (tx) => {
      const row = await tx.get<{ session_ver: number | string }>(
        "UPDATE users SET session_ver = session_ver + 1 WHERE id = ? RETURNING session_ver",
        userId,
      );
      if (!row) throw new Error(`unknown user ${userId}`);
      const kinds = options.agentTokens ? "('session', 'cli', 'agent')" : "('session', 'cli')";
      const res = await tx.run(`DELETE FROM tokens WHERE user_id = ? AND kind IN ${kinds}`, userId);
      const sessionVer = Number(row.session_ver);
      await options.publish?.(tx, sessionVer);
      return { sessionVer, revoked: res.changes };
    });
  }

  /** Revokes every agent token of the user (service credentials excluded). */
  async revokeAgentTokens(userId: string): Promise<number> {
    return (await this.db.run("DELETE FROM tokens WHERE user_id = ? AND kind = 'agent'", userId)).changes;
  }

  /**
   * Deletes what can never be used again: tokens expired for longer than the retention window, used or expired magic
   * links (after a day, past the sign-in rate-limit window) and expired auth codes.
   */
  async cleanupExpired(now = Date.now()): Promise<{ tokens: number; magicLinks: number; authCodes: number }> {
    const tokens = await this.db.run(
      "DELETE FROM tokens WHERE expires_at > 0 AND expires_at < ?",
      now - EXPIRED_TOKEN_RETENTION_MS,
    );
    const magicLinks = await this.db.run("DELETE FROM magic_links WHERE expires_at < ?", now - DAY_MS);
    const authCodes = await this.db.run("DELETE FROM auth_codes WHERE expires_at < ?", now);
    return { tokens: tokens.changes, magicLinks: magicLinks.changes, authCodes: authCodes.changes };
  }

  /** A one-time code for an IAP callback (single use, 30 seconds); only its hash is stored. */
  async createAuthCode(appId: string, userId: string): Promise<string> {
    const code = `code_${randomBytes(20).toString("hex")}`;
    await this.db.run(
      "INSERT INTO auth_codes (code_hash, app_id, user_id, expires_at) VALUES (?, ?, ?, ?)",
      hashSecret(code),
      appId,
      userId,
      Date.now() + AUTH_CODE_TTL_MS,
    );
    return code;
  }

  async consumeAuthCode(code: string, appId: string): Promise<UserRecord | null> {
    // DELETE ... RETURNING makes consumption single-use even under concurrent exchanges.
    const row = await this.db.get<{ app_id: string; user_id: string; expires_at: number | string }>(
      "DELETE FROM auth_codes WHERE code_hash = ? RETURNING app_id, user_id, expires_at",
      hashSecret(code),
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
    const tokenHash = hashSecret(rawToken);
    const expiresAt = now + MAGIC_LINK_TTL_MS;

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
    const row = await this.getMagicLinkRow(hashSecret(rawToken));
    if (!row || row.used_at !== null || Number(row.expires_at) < Date.now()) {
      return null;
    }
    return { email: row.email, app_id: row.app_id, return_to: row.return_to };
  }

  async consumeMagicLink(rawToken: string): Promise<MagicLinkTarget | null> {
    const tokenHash = hashSecret(rawToken);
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
    `DELETE FROM tokens WHERE user_id = ? AND token_hash <> COALESCE((
       SELECT t.token_hash FROM tokens t JOIN service_accounts s ON s.email = ?
       WHERE t.user_id = ? AND t.service = 1 AND s.enabled = 1 AND t.service_generation = s.generation
       ORDER BY t.token_hash DESC LIMIT 1
     ), '')`,
    user.id,
    user.email,
    user.id,
  );
}
