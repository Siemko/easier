import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface DbAdapter {
  readonly kind: "sqlite" | "postgres";
  exec(sql: string): Promise<void>;
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<{ readonly changes: number }>;
}

export class SqliteAdapter implements DbAdapter {
  readonly kind = "sqlite" as const;
  readonly raw: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.raw = new Database(dbPath);
    this.raw.exec("PRAGMA foreign_keys = ON;");
  }

  async exec(sql: string): Promise<void> {
    this.raw.exec(sql);
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null> {
    return (this.raw.query(sql).get(...(params as never[])) as T | null) ?? null;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    return this.raw.query(sql).all(...(params as never[])) as T[];
  }

  async run(sql: string, ...params: unknown[]): Promise<{ readonly changes: number }> {
    const res = this.raw.query(sql).run(...(params as never[]));
    return { changes: res.changes };
  }
}

function toPgPlaceholders(sql: string): string {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

export class PostgresAdapter implements DbAdapter {
  readonly kind = "postgres" as const;
  private readonly sql: SQL;

  constructor(databaseUrl: string) {
    this.sql = new SQL(databaseUrl);
  }

  async exec(statement: string): Promise<void> {
    // Execute multi-statement DDL cleanly one statement at a time
    const parts = statement
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      await this.sql.unsafe(part);
    }
  }

  async get<T = Record<string, unknown>>(statement: string, ...params: unknown[]): Promise<T | null> {
    const rows = (await this.sql.unsafe(toPgPlaceholders(statement), params)) as T[];
    return rows[0] ?? null;
  }

  async all<T = Record<string, unknown>>(statement: string, ...params: unknown[]): Promise<T[]> {
    return (await this.sql.unsafe(toPgPlaceholders(statement), params)) as T[];
  }

  async run(statement: string, ...params: unknown[]): Promise<{ readonly changes: number }> {
    const res = (await this.sql.unsafe(toPgPlaceholders(statement), params)) as {
      count?: number | null;
      affectedRows?: number | null;
    };
    return { changes: res.count ?? res.affectedRows ?? 0 };
  }
}
