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
  /** Issue order within the environment (1, 2, …): the only definition of "newest". */
  readonly issue_seq: number;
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
  | {
      readonly ok: true;
      readonly token: string;
      readonly prefix: string;
      /** Its place in the environment's issue order. */
      readonly seq: number;
      readonly active: number;
    }
  | {
      readonly ok: false;
      readonly error: "invalid_env" | "too_many_active_tokens" | "lock_lost";
      readonly active: number;
    };

export type RevokeResult =
  | { readonly ok: true; readonly revoked: readonly string[] }
  | { readonly ok: false; readonly error: "not_found" | "ambiguous_prefix" | "changed" | "lock_lost" };

/** How long an environment's lifecycle lock lasts at most (longer than a rotation's secret write can take). */
export const DATAPLANE_TOKEN_LOCK_MS = 10 * 60_000;

/** Held lifecycle lock of one environment (see DataPlaneTokens.withEnvLock). */
export interface EnvLock {
  readonly envId: string;
  readonly holder: string;
  /** The lease's length; `renew` extends it by this much (default DATAPLANE_TOKEN_LOCK_MS). */
  readonly leaseMs?: number;
}

/** Another operation holds the environment's lifecycle lock. */
export type LockBusy = {
  readonly ok: false;
  readonly error: "locked";
  readonly holder: string;
  readonly until: number;
};

type StoredToken = DataPlaneTokenRecord & { readonly token_hash: string };

const toRecord = (row: Record<string, unknown>): DataPlaneTokenRecord => ({
  issue_seq: Number(row["issue_seq"]),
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

  /**
   * Why `authenticate` refused a token, for logs: revoked (with its prefix) or unknown (with the presented token's
   * first 12 characters only when they have the display-prefix format, `edp_` + 8 hex).
   */
  async refusal(
    raw: string,
  ): Promise<
    | { readonly reason: "revoked"; readonly prefix: string }
    | { readonly reason: "unknown"; readonly prefix: string | null }
  > {
    const row = raw.startsWith("edp_")
      ? await this.db.get<{ token_prefix: string; revoked_at: unknown }>(
          "SELECT token_prefix, revoked_at FROM dataplane_tokens WHERE token_hash = ?",
          hashSecret(raw),
        )
      : null;
    if (row && Number(row.revoked_at) !== 0) return { reason: "revoked", prefix: row.token_prefix };
    const prefix = tokenPrefix(raw);
    return { reason: "unknown", prefix: /^edp_[0-9a-f]{8}$/.test(prefix) ? prefix : null };
  }

  /** The environment's tokens (every environment's without `envId`), oldest first; revoked ones included. */
  async list(envId?: string): Promise<DataPlaneTokenRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT issue_seq, token_prefix, env_id, created_by, created_at, last_used_at, revoked_at, revoked_by,
              revoke_reason
       FROM dataplane_tokens ${envId === undefined ? "" : "WHERE env_id = ?"} ORDER BY env_id, issue_seq`,
      ...(envId === undefined ? [] : [envId]),
    );
    return rows.map(toRecord);
  }

  /**
   * Runs `fn` holding the environment's token lifecycle lock: a lease row (`dataplane_token_locks`), so issuing,
   * writing the secret, finishing a rotation and revoking never interleave for one environment, across processes.
   * The lease outlives a crashed holder by at most `leaseMs`. Every change `fn` makes through the lock re-checks,
   * inside its transaction, that the lease is still held (`lock_lost` otherwise).
   */
  async withEnvLock<T>(
    envId: string,
    holder: string,
    fn: (lock: EnvLock) => Promise<T>,
    leaseMs = DATAPLANE_TOKEN_LOCK_MS,
  ): Promise<{ readonly ok: true; readonly value: T } | LockBusy> {
    const now = Date.now();
    await this.db.run(
      `INSERT INTO dataplane_token_locks (env_id, holder, locked_until) VALUES (?, ?, ?)
       ON CONFLICT (env_id) DO UPDATE SET holder = excluded.holder, locked_until = excluded.locked_until
       WHERE dataplane_token_locks.locked_until < ?`,
      envId,
      holder,
      now + leaseMs,
      now,
    );
    const row = await this.db.get<{ holder: string; locked_until: unknown }>(
      "SELECT holder, locked_until FROM dataplane_token_locks WHERE env_id = ?",
      envId,
    );
    if (!row || row.holder !== holder) {
      return { ok: false, error: "locked", holder: row?.holder ?? "", until: Number(row?.locked_until ?? 0) };
    }
    try {
      return { ok: true, value: await fn({ envId, holder, leaseMs }) };
    } finally {
      await this.db.run("DELETE FROM dataplane_token_locks WHERE env_id = ? AND holder = ?", envId, holder);
    }
  }

  /** Whether `lock` is still held (e.g. right before an external write). */
  holds(lock: EnvLock): Promise<boolean> {
    return this.held(this.db, lock);
  }

  /**
   * Extends a lease this holder still has (not expired, not taken over) by its length from now. False: the lease is
   * lost, and whatever it protected may have changed hands.
   */
  async renew(lock: EnvLock): Promise<boolean> {
    const now = Date.now();
    const row = await this.db.get(
      `UPDATE dataplane_token_locks SET locked_until = ?
       WHERE env_id = ? AND holder = ? AND locked_until > ? RETURNING env_id`,
      now + (lock.leaseMs ?? DATAPLANE_TOKEN_LOCK_MS),
      lock.envId,
      lock.holder,
      now,
    );
    return row !== null;
  }

  /**
   * Issues a new token for the lock's environment (the first, or the next of a rotation), unless it already has
   * MAX_ACTIVE_DATAPLANE_TOKENS active ones. Returns the raw token: the only time it exists outside the IAP's secret.
   */
  async issue(lock: EnvLock, actor: DataPlaneTokenActor, now = Date.now()): Promise<IssueResult> {
    const { envId } = lock;
    if (!DATAPLANE_ENV_ID.test(envId)) return { ok: false, error: "invalid_env", active: 0 };
    const token = newDataPlaneToken();
    const prefix = tokenPrefix(token);
    return this.db.transaction(async (tx) => {
      if (!(await this.held(tx, lock))) return { ok: false, error: "lock_lost", active: 0 } as const;
      const active = await this.activeCount(tx, envId);
      if (active >= MAX_ACTIVE_DATAPLANE_TOKENS) return { ok: false, error: "too_many_active_tokens", active } as const;
      // Next in the environment's issue order; the lease (its row locked by `held` on Postgres) serializes issues.
      const last = await tx.get<{ seq: unknown }>(
        "SELECT COALESCE(MAX(issue_seq), 0) AS seq FROM dataplane_tokens WHERE env_id = ?",
        envId,
      );
      const seq = Number(last?.seq ?? 0) + 1;
      await tx.run(
        `INSERT INTO dataplane_tokens (token_hash, token_prefix, env_id, created_by, created_at, issue_seq)
         VALUES (?, ?, ?, ?, ?, ?)`,
        hashSecret(token),
        prefix,
        envId,
        actor.operator,
        now,
        seq,
      );
      await this.audit.record(
        `env:${envId}`,
        actor.operator,
        "operator",
        "dataplane_token.issued",
        `Operator issued data-plane token ${prefix} for environment ${envId}: ${actor.reason}`,
        { env_id: envId, prefix, issue_seq: seq, active: active + 1, reason: actor.reason },
        tx,
      );
      return { ok: true, token, prefix, seq, active: active + 1 } as const;
    });
  }

  /** Revokes the lock environment's active token with this display prefix. */
  revoke(lock: EnvLock, prefix: string, actor: DataPlaneTokenActor, now = Date.now()): Promise<RevokeResult> {
    return this.revokeWhere(lock, actor, now, (active) => {
      const matches = active.filter((t) => t.token_prefix === prefix);
      if (matches.length === 0) return "not_found";
      return matches.length > 1 ? "ambiguous_prefix" : matches;
    });
  }

  /**
   * Ends a rotation the caller validated: revokes exactly `older`, keeping `survivor`. Refused (`changed`) unless the
   * environment's active tokens are still exactly those, so a decision is never applied to a different set.
   */
  finishRotation(
    lock: EnvLock,
    survivor: string,
    older: readonly string[],
    actor: DataPlaneTokenActor,
    now = Date.now(),
  ): Promise<RevokeResult> {
    return this.revokeWhere(lock, actor, now, (active) => {
      const expected = new Set([survivor, ...older]);
      const current = active.map((t) => t.token_prefix);
      if (older.length === 0 || older.includes(survivor) || current.length !== expected.size) return "changed";
      if (!current.every((p) => expected.has(p))) return "changed";
      return active.filter((t) => t.token_prefix !== survivor);
    });
  }

  private async held(q: DbQueries, lock: EnvLock): Promise<boolean> {
    // Postgres: the lock row stays locked until commit, so the lease can't change hands in between.
    const row = await q.get(
      `SELECT 1 AS ok FROM dataplane_token_locks WHERE env_id = ? AND holder = ? AND locked_until > ?
       ${this.db.kind === "postgres" ? "FOR UPDATE" : ""}`,
      lock.envId,
      lock.holder,
      Date.now(),
    );
    return row !== null;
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
    lock: EnvLock,
    actor: DataPlaneTokenActor,
    now: number,
    pick: (active: StoredToken[]) => StoredToken[] | "not_found" | "ambiguous_prefix" | "changed",
  ): Promise<RevokeResult> {
    const { envId } = lock;
    return this.db.transaction(async (tx) => {
      if (!(await this.held(tx, lock))) return { ok: false, error: "lock_lost" } as const;
      const active = (
        await tx.all<Record<string, unknown>>(
          `SELECT token_hash, issue_seq, token_prefix, env_id, created_by, created_at, last_used_at, revoked_at,
                  revoked_by, revoke_reason
           FROM dataplane_tokens WHERE env_id = ? AND revoked_at = 0 ORDER BY issue_seq`,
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
