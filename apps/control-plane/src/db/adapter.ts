import { AsyncLocalStorage } from "node:async_hooks";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface DbQueries {
  exec(sql: string): Promise<void>;
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<{ readonly changes: number }>;
}

export interface DbAdapter extends DbQueries {
  readonly kind: "sqlite" | "postgres";
  /**
   * Runs `fn` in one transaction: committed if it resolves, rolled back if it throws. Statements inside must go
   * through the `tx` handle. Row locks taken by UPDATEs (Postgres) or the database write lock (SQLite) are held
   * until commit, so concurrent transactions touching the same rows are serialized. Not reentrant, and inside `fn`
   * never call the adapter itself (only `tx`): on SQLite that waits for the transaction it is part of and hangs.
   */
  transaction<T>(fn: (tx: DbQueries) => Promise<T>): Promise<T>;
  /**
   * Postgres only: subscribes to `NOTIFY`s on `channel` over one dedicated connection (outside the pool). Resolves once
   * the server acknowledged the `LISTEN`. If that connection drops it is reopened and subscribed again, and `onListen`
   * runs each time (initially too); notifications sent meanwhile are lost.
   */
  listen?(channel: string, onNotify: () => void, onListen: () => void): Promise<DbSubscription>;
}

export interface DbSubscription {
  unlisten(): Promise<void>;
}

/**
 * Marks code running inside a transaction callback, so using the adapter itself there fails fast (on SQLite it would
 * wait for the transaction it belongs to; on Postgres it would silently run outside it). The marker is cleared when
 * the transaction ends, so async work started inside and finishing later isn't affected.
 */
class TransactionScope {
  private readonly storage = new AsyncLocalStorage<{ active: boolean }>();

  assertOutside(): void {
    if (this.storage.getStore()?.active) {
      throw new Error("use the transaction handle (tx) inside db.transaction(), not the adapter itself");
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.storage.getStore()?.active) throw new Error("db.transaction() is not reentrant");
    const marker = { active: true };
    try {
      return await this.storage.run(marker, fn);
    } finally {
      marker.active = false;
    }
  }
}

const SQLITE_BUSY_TIMEOUT_MS = 5_000;

export function isSqliteBusy(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "SQLITE_BUSY" || /database is locked/i.test(String(err));
}

/**
 * Runs `fn` (startup work such as migrations), retrying a bounded number of times while another process keeps a
 * SQLite database busy beyond the busy timeout. Other adapters and other errors fail at once.
 */
export async function retryWhileSqliteBusy<T>(db: DbAdapter, fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (db.kind !== "sqlite" || !isSqliteBusy(err) || attempt >= attempts) throw err;
      console.warn(`[db] the SQLite database is busy (another process?); retrying (${attempt}/${attempts})`);
      await Bun.sleep(250 * attempt);
    }
  }
}

export class SqliteAdapter implements DbAdapter {
  readonly kind = "sqlite" as const;
  readonly raw: Database;
  /**
   * One connection is shared by every caller, so while a transaction is open other operations wait for it instead of
   * silently joining it between its awaits.
   */
  private txGate: Promise<void> = Promise.resolve();
  private readonly scope = new TransactionScope();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.raw = new Database(dbPath);
    this.raw.exec("PRAGMA foreign_keys = ON;");
    // Another process on the same file (a second control plane, an ops script) holding the lock: wait (bounded)
    // instead of failing at once with SQLITE_BUSY.
    this.raw.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
  }

  private readonly direct: DbQueries = {
    exec: async (sql) => {
      this.raw.exec(sql);
    },
    get: async <T>(sql: string, ...params: unknown[]) =>
      (this.raw.query(sql).get(...(params as never[])) as T | null) ?? null,
    all: async <T>(sql: string, ...params: unknown[]) => this.raw.query(sql).all(...(params as never[])) as T[],
    run: async (sql, ...params) => ({ changes: this.raw.query(sql).run(...(params as never[])).changes }),
  };

  async exec(sql: string): Promise<void> {
    await this.gate();
    return this.direct.exec(sql);
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null> {
    await this.gate();
    return this.direct.get<T>(sql, ...params);
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    await this.gate();
    return this.direct.all<T>(sql, ...params);
  }

  async run(sql: string, ...params: unknown[]): Promise<{ readonly changes: number }> {
    await this.gate();
    return this.direct.run(sql, ...params);
  }

  private gate(): Promise<void> {
    this.scope.assertOutside();
    return this.txGate;
  }

  async transaction<T>(fn: (tx: DbQueries) => Promise<T>): Promise<T> {
    this.scope.assertOutside();
    // Queue behind any open transaction, then hold the gate until this one finishes.
    let release!: () => void;
    const previous = this.txGate;
    this.txGate = previous.then(() => new Promise<void>((r) => (release = r)));
    await previous;
    try {
      this.raw.exec("BEGIN IMMEDIATE");
      try {
        const result = await this.scope.run(() => fn(this.direct));
        this.raw.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this.raw.exec("ROLLBACK");
        } catch {
          // SQLite may already have rolled back; keep the original error.
        }
        throw err;
      }
    } finally {
      release();
    }
  }
}

function toPgPlaceholders(sql: string): string {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

type PgRunner = Pick<SQL, "unsafe">;

export function pgQueries(sql: PgRunner): DbQueries {
  return {
    async exec(statement) {
      // Execute multi-statement DDL cleanly one statement at a time
      const parts = statement
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const part of parts) {
        await sql.unsafe(part);
      }
    },
    async get<T>(statement: string, ...params: unknown[]) {
      const rows = (await sql.unsafe(toPgPlaceholders(statement), params)) as T[];
      return rows[0] ?? null;
    },
    async all<T>(statement: string, ...params: unknown[]) {
      return (await sql.unsafe(toPgPlaceholders(statement), params)) as T[];
    },
    async run(statement, ...params) {
      const res = (await sql.unsafe(toPgPlaceholders(statement), params)) as {
        count?: number | null;
        affectedRows?: number | null;
      };
      return { changes: res.count ?? res.affectedRows ?? 0 };
    },
  };
}

/**
 * The pool: up to `max` connections for bursts of requests, each closed after `idleTimeout` seconds unused, so an idle
 * task holds one or two (its loops reuse the most recently used connection) plus the outbox listener's.
 */
const PG_POOL = { max: 10, idleTimeout: 60 } as const;

export class PostgresAdapter implements DbAdapter {
  readonly kind = "postgres" as const;
  private readonly sql: SQL;
  private readonly queries: DbQueries;
  private readonly scope = new TransactionScope();

  constructor(databaseUrl: string, applicationName = "easier-control-plane") {
    this.sql = new SQL(databaseUrl, { ...PG_POOL, connection: { application_name: applicationName } });
    this.queries = pgQueries(this.sql);
  }

  /** Closes the pool (tests opening several stores). */
  close(): Promise<void> {
    return this.sql.close();
  }

  exec(statement: string): Promise<void> {
    this.scope.assertOutside();
    return this.queries.exec(statement);
  }

  get<T = Record<string, unknown>>(statement: string, ...params: unknown[]): Promise<T | null> {
    this.scope.assertOutside();
    return this.queries.get<T>(statement, ...params);
  }

  all<T = Record<string, unknown>>(statement: string, ...params: unknown[]): Promise<T[]> {
    this.scope.assertOutside();
    return this.queries.all<T>(statement, ...params);
  }

  run(statement: string, ...params: unknown[]): Promise<{ readonly changes: number }> {
    this.scope.assertOutside();
    return this.queries.run(statement, ...params);
  }

  /** BEGIN/COMMIT on a dedicated pooled connection (Bun.SQL `begin`). */
  transaction<T>(fn: (tx: DbQueries) => Promise<T>): Promise<T> {
    this.scope.assertOutside();
    return this.sql.begin((tx) => this.scope.run(() => fn(pgQueries(tx)))) as Promise<T>;
  }

  /** Bun.SQL's `listen`: one dedicated connection per pool, reconnected with backoff. */
  listen(channel: string, onNotify: () => void, onListen: () => void): Promise<DbSubscription> {
    return this.sql.listen(channel, () => onNotify(), onListen);
  }
}
