import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { appendResyncMarker } from "../sse.ts";
import type { AuditLog } from "./audit.ts";
import { hashSecret, newDataPlaneToken, tokenPrefix } from "./tokens.ts";

/** Current and next: a rotation adds the next token, and the old one is revoked once the IAPs use the new one. */
export const MAX_ACTIVE_DATAPLANE_TOKENS = 2;
/** `last_used_at` is written at most this often per token and process (it tells a rotation when the IAPs switched). */
export const DATAPLANE_TOKEN_TOUCH_MS = 60_000;
/** Environment ids a token may be issued for (they also name its secret, `easier/<env>/dataplane-token`). */
export const DATAPLANE_ENV_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface DataPlaneTokenRecord {
  readonly token_prefix: string;
  readonly env_id: string;
  readonly created_by: string;
  readonly created_at: number;
  readonly last_used_at: number;
  readonly revoked_at: number;
  readonly revoked_by: string;
  readonly revoke_reason: string;
}

/** Who issues or revokes a token, and why (the audit log records both). */
export interface DataPlaneTokenActor {
  readonly operator: string;
  readonly reason: string;
}

/** An authenticated data-plane caller: the one environment its token belongs to. */
export interface DataPlaneCredential {
  readonly envId: string;
  /** The token's display prefix (`edp_` + 8 hex characters), never the token. */
  readonly prefix: string;
}

export type IssueResult =
  | { readonly ok: true; readonly token: string; readonly prefix: string; readonly active: number }
  | { readonly ok: false; readonly error: "invalid_env" | "too_many_active_tokens"; readonly active: number };

export type RevokeResult =
  | { readonly ok: true; readonly revoked: readonly string[] }
  | { readonly ok: false; readonly error: "not_found" | "ambiguous_prefix" };

type StoredToken = DataPlaneTokenRecord & { readonly token_hash: string };

const toRecord = (row: Record<string, unknown>): DataPlaneTokenRecord => ({
  token_prefix: String(row["token_prefix"]),
  env_id: String(row["env_id"]),
  created_by: String(row["created_by"]),
  created_at: Number(row["created_at"]),
  last_used_at: Number(row["last_used_at"]),
  revoked_at: Number(row["revoked_at"]),
  revoked_by: String(row["revoked_by"]),
  revoke_reason: String(row["revoke_reason"]),
});

/**
 * Per-environment data-plane tokens: each environment's IAPs authenticate with their own token, which resolves to that
 * environment only. Only the SHA-256 and a display prefix are stored; the raw token is returned once, at issue, for
 * the environment's secret (`easier/<env>/dataplane-token`). Tokens don't expire: they are rotated (issue the next,
 * roll the IAPs, revoke the old) and revoked by an operator (scripts/ops/dataplane-token.ts), every change audited.
 */
export class DataPlaneTokens {
  /** When this process last wrote each token's `last_used_at`. */
  private readonly touchedAt = new Map<string, number>();

  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
  ) {}

  /**
   * The environment of a presented token, or null when it is unknown or revoked. Found by its hash (no comparison of
   * secrets that could leak timing); `last_used_at` is refreshed at most once a minute per process.
   */
  async authenticate(raw: string, now = Date.now()): Promise<DataPlaneCredential | null> {
    if (!raw.startsWith("edp_")) return null;
    const tokenHash = hashSecret(raw);
    const row = await this.db.get<{ env_id: string; token_prefix: string; last_used_at: unknown; revoked_at: unknown }>(
      "SELECT env_id, token_prefix, last_used_at, revoked_at FROM dataplane_tokens WHERE token_hash = ?",
      tokenHash,
    );
    if (!row || Number(row.revoked_at) !== 0) return null;
    const last = Math.max(this.touchedAt.get(tokenHash) ?? 0, Number(row.last_used_at));
    if (now - last >= DATAPLANE_TOKEN_TOUCH_MS) {
      this.touchedAt.set(tokenHash, now);
      try {
        await this.db.run(
          "UPDATE dataplane_tokens SET last_used_at = ? WHERE token_hash = ? AND last_used_at < ?",
          now,
          tokenHash,
          now,
        );
      } catch (err) {
        console.warn(`[dataplane] could not record the use of token ${row.token_prefix}: ${(err as Error).message}`);
      }
    }
    return { envId: row.env_id, prefix: row.token_prefix };
  }

  /** The environment's tokens (every environment's without `envId`), oldest first; revoked ones included. */
  async list(envId?: string): Promise<DataPlaneTokenRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT token_prefix, env_id, created_by, created_at, last_used_at, revoked_at, revoked_by, revoke_reason
       FROM dataplane_tokens ${envId === undefined ? "" : "WHERE env_id = ?"} ORDER BY env_id, created_at, token_prefix`,
      ...(envId === undefined ? [] : [envId]),
    );
    return rows.map(toRecord);
  }

  /**
   * Issues a new token for the environment (the first, or the next of a rotation), unless it already has
   * MAX_ACTIVE_DATAPLANE_TOKENS active ones. Returns the raw token: the only time it exists outside the IAP's secret.
   */
  async issue(envId: string, actor: DataPlaneTokenActor, now = Date.now()): Promise<IssueResult> {
    if (!DATAPLANE_ENV_ID.test(envId)) return { ok: false, error: "invalid_env", active: 0 };
    const token = newDataPlaneToken();
    const prefix = tokenPrefix(token);
    return this.db.transaction(async (tx) => {
      // Serializes issues and revokes (concurrent operators can't exceed the limit); readers aren't blocked.
      if (this.db.kind === "postgres") await tx.exec("LOCK TABLE dataplane_tokens IN SHARE ROW EXCLUSIVE MODE");
      const active = await this.activeCount(tx, envId);
      if (active >= MAX_ACTIVE_DATAPLANE_TOKENS) return { ok: false, error: "too_many_active_tokens", active } as const;
      await tx.run(
        `INSERT INTO dataplane_tokens (token_hash, token_prefix, env_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        hashSecret(token),
        prefix,
        envId,
        actor.operator,
        now,
      );
      await this.audit.record(
        `env:${envId}`,
        actor.operator,
        "operator",
        "dataplane_token.issued",
        `Operator issued data-plane token ${prefix} for environment ${envId}: ${actor.reason}`,
        { env_id: envId, prefix, active: active + 1, reason: actor.reason },
        tx,
      );
      return { ok: true, token, prefix, active: active + 1 } as const;
    });
  }

  /** Revokes the environment's active token with this display prefix. */
  revoke(envId: string, prefix: string, actor: DataPlaneTokenActor, now = Date.now()): Promise<RevokeResult> {
    return this.revokeWhere(envId, actor, now, (active) => {
      const matches = active.filter((t) => t.token_prefix === prefix);
      if (matches.length === 0) return "not_found";
      return matches.length > 1 ? "ambiguous_prefix" : matches;
    });
  }

  /** Ends a rotation: revokes every active token of the environment but the newest. */
  revokeAllButNewest(envId: string, actor: DataPlaneTokenActor, now = Date.now()): Promise<RevokeResult> {
    return this.revokeWhere(envId, actor, now, (active) => (active.length < 2 ? "not_found" : active.slice(0, -1)));
  }

  private async activeCount(q: DbQueries, envId: string): Promise<number> {
    const row = await q.get<{ n: unknown }>(
      "SELECT COUNT(*) AS n FROM dataplane_tokens WHERE env_id = ? AND revoked_at = 0",
      envId,
    );
    return Number(row?.n ?? 0);
  }

  /**
   * Revokes the active tokens `pick` selects (from the environment's active ones, oldest first), audited, and closes
   * the environment's IAP streams on every control-plane process in the same transaction: a stream opened with a
   * revoked token doesn't outlive it (the IAPs reconnect and authenticate again).
   */
  private revokeWhere(
    envId: string,
    actor: DataPlaneTokenActor,
    now: number,
    pick: (active: StoredToken[]) => StoredToken[] | "not_found" | "ambiguous_prefix",
  ): Promise<RevokeResult> {
    return this.db.transaction(async (tx) => {
      if (this.db.kind === "postgres") await tx.exec("LOCK TABLE dataplane_tokens IN SHARE ROW EXCLUSIVE MODE");
      const active = (
        await tx.all<Record<string, unknown>>(
          `SELECT token_hash, token_prefix, env_id, created_by, created_at, last_used_at, revoked_at, revoked_by,
                  revoke_reason
           FROM dataplane_tokens WHERE env_id = ? AND revoked_at = 0 ORDER BY created_at, token_prefix`,
          envId,
        )
      ).map((row): StoredToken => ({ ...toRecord(row), token_hash: String(row["token_hash"]) }));
      const picked = pick(active);
      if (typeof picked === "string") return { ok: false, error: picked } as const;
      for (const token of picked) {
        await tx.run(
          "UPDATE dataplane_tokens SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE token_hash = ?",
          now,
          actor.operator,
          actor.reason,
          token.token_hash,
        );
        await this.audit.record(
          `env:${envId}`,
          actor.operator,
          "operator",
          "dataplane_token.revoked",
          `Operator revoked data-plane token ${token.token_prefix} of environment ${envId}: ${actor.reason}`,
          {
            env_id: envId,
            prefix: token.token_prefix,
            active: active.length - picked.length,
            last_used_at: token.last_used_at,
            reason: actor.reason,
          },
          tx,
        );
      }
      await appendResyncMarker(tx, envId);
      return { ok: true, revoked: picked.map((t) => t.token_prefix) } as const;
    });
  }
}
