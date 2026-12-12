import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { existsSync } from "node:fs";
import { pgQueries, type DbQueries } from "./adapter.ts";

/**
 * A read-only view of the control plane's database for reports (scripts/ops/usage-estimate.ts): no migrations, and
 * the database refuses writes. Postgres: every read runs in a `READ ONLY` transaction. SQLite: the file is opened
 * read-only (and `query_only`), never created.
 */
export interface ReadOnlyDb {
  readonly kind: "sqlite" | "postgres";
  read<T>(fn: (q: DbQueries) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function openReadOnly(target: { readonly databaseUrl?: string; readonly dbPath: string }): ReadOnlyDb {
  if (target.databaseUrl) {
    const sql = new SQL(target.databaseUrl);
    return {
      kind: "postgres",
      read: (fn) =>
        sql.begin(async (tx) => {
          await tx.unsafe("SET TRANSACTION READ ONLY");
          return fn(pgQueries(tx));
        }) as Promise<never>,
      close: () => sql.close(),
    };
  }
  if (!existsSync(target.dbPath)) throw new Error(`no database at ${target.dbPath}`);
  const db = new Database(target.dbPath, { readonly: true });
  db.exec("PRAGMA query_only = ON;");
  const q: DbQueries = {
    exec: async (statement) => {
      db.exec(statement);
    },
    get: async <T>(statement: string, ...params: unknown[]) =>
      (db.query(statement).get(...(params as never[])) as T | null) ?? null,
    all: async <T>(statement: string, ...params: unknown[]) => db.query(statement).all(...(params as never[])) as T[],
    run: async (statement, ...params) => ({ changes: db.query(statement).run(...(params as never[])).changes }),
  };
  return {
    kind: "sqlite",
    read: (fn) => fn(q),
    close: async () => db.close(),
  };
}
