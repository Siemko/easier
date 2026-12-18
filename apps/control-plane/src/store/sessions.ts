import { randomBytes } from "node:crypto";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { appendOutboxEvent } from "../sse.ts";
import { listEnvIds } from "./dataplane.ts";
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
import { inDay7Window, type Users } from "./users.ts";

export interface MagicLinkTarget {
  readonly email: string;
  readonly app_id: string;
  readonly return_to: string;
  /** The app IAP's sign-in state, echoed to its callback ('' if none). */
  readonly iap_state: string;
  /** The hash of the requesting browser's sign-in cookie ('' if unrecorded). */
  readonly requester_hash: string;
}

interface MagicLinkRow {
  email: string;
  app_id: string;
  return_to: string;
  iap_state: string;
  requester_hash: string;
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
  /** The user's session version the token (and anything authorized with it) is bound to. */
  readonly session_ver: number;
}

type MintKind = Exclude<TokenKind, "service">;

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
      readonly error: "invalid_token" | "token_expired" | "account_suspended";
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
   * Mints a token for a fresh sign-in (a magic link, the dev login): a browser `session`, a `cli` token (both human,
   * bound to the user's current `session_ver`), or an `agent` token living `agentDays` days (default 90). Requests
   * that are already authenticated mint with `mintFrom`, which re-checks their credential.
   */
  async createToken(
    userId: string,
    kind: MintKind,
    options: { readonly agentDays?: number; readonly now?: number } = {},
  ): Promise<IssuedToken> {
    const issued = await insertToken(this.db, userId, kind, options);
    if (!issued) throw new Error(`cannot mint a token: unknown user ${userId}`);
    return issued;
  }

  /**
   * Mints a token on behalf of the authenticated credential `sourceHash`. Under the user-row lock "sign out
   * everywhere" takes, it re-checks that the source still exists, hasn't expired and (browser sessions, CLI tokens)
   * belongs to the user's current `session_ver`: nothing minted after a sign-out-everywhere commit comes from a
   * credential it revoked. With `consumeSource` the source is deleted in the same transaction (a single-use
   * exchange: of concurrent exchanges exactly one succeeds). Returns null when the source is no longer valid.
   */
  async mintFrom(
    sourceHash: string,
    userId: string,
    kind: MintKind,
    options: { readonly agentDays?: number; readonly now?: number; readonly consumeSource?: boolean } = {},
  ): Promise<IssuedToken | null> {
    const now = options.now ?? Date.now();
    return this.db.transaction(async (tx) => {
      const user = await lockUser(tx, userId);
      if (!user) return null;
      const valid = `token_hash = ? AND user_id = ? AND kind <> 'service' AND (expires_at = 0 OR expires_at > ?)
        AND (kind NOT IN ('session', 'cli') OR session_ver = ?)`;
      const params = [sourceHash, userId, now, user.sessionVer];
      const source = options.consumeSource
        ? await tx.get(`DELETE FROM tokens WHERE ${valid} RETURNING kind`, ...params)
        : await tx.get(`SELECT kind FROM tokens WHERE ${valid}`, ...params);
      if (!source) return null;
      return insertToken(tx, userId, kind, { ...options, now });
    });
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
    if (Number(row["suspended_at"] ?? 0) > 0) return { ok: false, error: "account_suspended" };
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
    // The activation funnel's day-7 activity: written once, only when the request falls in the user's window.
    if (Number(row["active_d7_at"] ?? 0) === 0 && inDay7Window(Date.parse(String(row["created_at"])), now)) {
      await this.users
        .noteActive(user.id, now)
        .catch((err) => console.error("[funnel] recording day-7 activity failed:", err));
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
   * "Sign out everywhere": bumps the user's `session_ver` and revokes every browser session and CLI token (agent
   * tokens too with `agentTokens`). In the same transaction it tells every environment's IAPs (`user.revoked`), which
   * then drop the user's app sessions, and runs `inTx` (e.g. an audit record). Minting from an authenticated
   * credential (`mintFrom`) takes the same user-row lock, so it can't slip a token past this.
   */
  async signOutEverywhere(
    userId: string,
    options: {
      readonly agentTokens?: boolean;
      readonly inTx?: (tx: DbQueries, result: { sessionVer: number; revoked: number }) => Promise<void>;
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
      // What they agreed to share with public and organization-wide apps goes too: they are asked again.
      await tx.run("DELETE FROM app_sign_in_consents WHERE user_id = ?", userId);
      const sessionVer = Number(row.session_ver);
      const event = { type: "user.revoked", user_id: userId, min_session_ver: sessionVer } as const;
      for (const envId of await listEnvIds(tx)) await appendOutboxEvent(tx, event, envId);
      const result = { sessionVer, revoked: res.changes };
      await options.inTx?.(tx, result);
      return result;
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

  /** Whether `userId` agreed to be identified to `appId` (`recordSignInConsent`) and hasn't signed out everywhere since. */
  async hasSignInConsent(userId: string, appId: string): Promise<boolean> {
    const row = await this.db.get(
      "SELECT 1 AS found FROM app_sign_in_consents WHERE user_id = ? AND app_id = ?",
      userId,
      appId,
    );
    return row !== null && row !== undefined;
  }

  /** Remembers that `userId` agreed to be identified to `appId` (idempotent). */
  async recordSignInConsent(userId: string, appId: string, q: DbQueries = this.db): Promise<void> {
    await q.run(
      `INSERT INTO app_sign_in_consents (user_id, app_id, consented_at) VALUES (?, ?, ?)
       ON CONFLICT (user_id, app_id) DO UPDATE SET consented_at = excluded.consented_at`,
      userId,
      appId,
      Date.now(),
    );
  }

  /**
   * The consent page's "Continue": records the consent and issues the app's code in one transaction that first takes
   * the user-row lock "sign out everywhere" takes and re-checks the session (`sessionHash`) that was validated earlier
   * in the request: it still exists, hasn't expired and belongs to the user's current `session_ver`. A sign-out
   * everywhere that commits first leaves nothing to record (null, no consent and no code); one that commits after
   * waits for this transaction, then deletes the consent and voids the code (its version is the old one). So a consent
   * POST paused past a sign-out can neither bring its consent back nor give a new session a code.
   */
  async consentAndCreateAuthCode(userId: string, sessionHash: string, appId: string): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      const user = await lockUser(tx, userId);
      if (!user) return null;
      const session = await tx.get(
        `SELECT 1 AS ok FROM tokens WHERE token_hash = ? AND user_id = ? AND kind <> 'service'
           AND (expires_at = 0 OR expires_at > ?) AND (kind NOT IN ('session', 'cli') OR session_ver = ?)`,
        sessionHash,
        userId,
        Date.now(),
        user.sessionVer,
      );
      if (!session) return null;
      await this.recordSignInConsent(userId, appId, tx);
      return this.createAuthCode(appId, userId, user.sessionVer, tx);
    });
  }

  /**
   * A one-time code for an IAP callback (single use, 30 seconds); only its hash is stored. `sessionVer` is the
   * version of the session that authorized it: redeeming it after a sign-out-everywhere fails.
   */
  async createAuthCode(appId: string, userId: string, sessionVer: number, q: DbQueries = this.db): Promise<string> {
    const code = `code_${randomBytes(20).toString("hex")}`;
    await q.run(
      "INSERT INTO auth_codes (code_hash, app_id, user_id, expires_at, session_ver) VALUES (?, ?, ?, ?, ?)",
      hashSecret(code),
      appId,
      userId,
      Date.now() + AUTH_CODE_TTL_MS,
      sessionVer,
    );
    return code;
  }

  /**
   * Redeems an IAP callback's one-time code for `appId`, and only when that app is in `envId` (the caller's data-plane
   * environment; null: any). One atomic DELETE ... RETURNING constrained by all three, so it is single-use even under
   * concurrent exchanges, and a code presented for another app or environment is left untouched (still usable by its
   * own app's IAP).
   */
  async consumeAuthCode(code: string, appId: string, envId: string | null = null): Promise<UserRecord | null> {
    const row = await this.db.get<{
      user_id: string;
      expires_at: number | string;
      session_ver: number | string;
    }>(
      `DELETE FROM auth_codes WHERE code_hash = ? AND app_id = ?
         ${envId === null ? "" : "AND EXISTS (SELECT 1 FROM apps WHERE apps.id = auth_codes.app_id AND apps.env_id = ?)"}
       RETURNING user_id, expires_at, session_ver`,
      hashSecret(code),
      appId,
      ...(envId === null ? [] : [envId]),
    );
    if (!row || Number(row.expires_at) < Date.now()) return null;
    const userRow = await this.db.get<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", row.user_id);
    if (!userRow || Number(userRow["suspended_at"] ?? 0) > 0) return null;
    const user = mapUserRow(userRow);
    // The authorizing session was signed out everywhere since: its code is void too.
    return user.session_ver === Number(row.session_ver) ? user : null;
  }

  async createMagicLink(
    emailRaw: string,
    options?: {
      readonly appId?: string;
      readonly returnTo?: string;
      readonly iapState?: string;
      /** The requesting browser's requester handle (its hash is stored). */
      readonly requester?: string;
    },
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
      `INSERT INTO magic_links (token_hash, email, app_id, return_to, iap_state, requester_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      tokenHash,
      email,
      options?.appId ?? "",
      options?.returnTo ?? "/",
      options?.iapState ?? "",
      options?.requester ? hashSecret(options.requester) : "",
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
    return {
      email: row.email,
      app_id: row.app_id,
      return_to: row.return_to,
      iap_state: row.iap_state ?? "",
      requester_hash: row.requester_hash ?? "",
    };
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
    return {
      email: row.email,
      app_id: row.app_id,
      return_to: row.return_to,
      iap_state: row.iap_state ?? "",
      requester_hash: row.requester_hash ?? "",
    };
  }

  private getMagicLinkRow(tokenHash: string): Promise<MagicLinkRow | null> {
    return this.db.get<MagicLinkRow>(
      "SELECT email, app_id, return_to, iap_state, requester_hash, expires_at, used_at FROM magic_links WHERE token_hash = ?",
      tokenHash,
    );
  }
}

/** Takes the user-row lock "sign out everywhere" takes (a no-op update); returns the user's session version. */
async function lockUser(tx: DbQueries, userId: string): Promise<{ readonly sessionVer: number } | null> {
  const row = await tx.get<{ session_ver: number | string }>(
    "UPDATE users SET session_ver = session_ver WHERE id = ? RETURNING session_ver",
    userId,
  );
  return row ? { sessionVer: Number(row.session_ver) } : null;
}

/** Inserts a new token bound to the user's current session version (read in the same statement). */
async function insertToken(
  q: DbQueries,
  userId: string,
  kind: MintKind,
  options: { readonly agentDays?: number; readonly now?: number },
): Promise<IssuedToken | null> {
  const now = options.now ?? Date.now();
  const token = newToken();
  const actorType = kind === "agent" ? "agent" : "human";
  const expiresAt =
    kind === "agent"
      ? now + (options.agentDays ?? AGENT_TOKEN_DEFAULT_DAYS) * DAY_MS
      : now + (kind === "session" ? SESSION_TTL_MS : CLI_TOKEN_TTL_MS);
  const row = await q.get<{ session_ver: number | string }>(
    `INSERT INTO tokens (token_hash, token_prefix, user_id, actor_type, kind, created_at, expires_at, last_used_at,
       session_ver)
     SELECT ?, ?, id, ?, ?, ?, ?, ?, session_ver FROM users WHERE id = ?
     RETURNING session_ver`,
    hashSecret(token),
    tokenPrefix(token),
    actorType,
    kind,
    new Date(now).toISOString(),
    expiresAt,
    now,
    userId,
  );
  if (!row) return null;
  return {
    token,
    prefix: tokenPrefix(token),
    kind,
    actor_type: actorType,
    expires_at: expiresAt,
    session_ver: Number(row.session_ver),
  };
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
