import type { DbQueries } from "../db/adapter.ts";
import type { ControlPlaneStore } from "../store/index.ts";

export interface Pause {
  /** Resolves once a matching statement is about to run (it waits for `release`). */
  readonly reached: Promise<void>;
  /** Lets the paused statement (and everything after it) run. */
  release(): void;
  /** Puts the store's database back as it was. */
  restore(): void;
}

/**
 * Tests: forces an interleaving. The first statement through `store`'s database (directly or inside a transaction)
 * whose SQL matches `match` waits, just before it runs, until `release()`; meanwhile the test runs other requests
 * (through another store on Postgres: another connection pool). Only that one statement waits.
 */
export function pauseBefore(store: ControlPlaneStore, match: StatementMatch): Pause {
  const db = store.db as unknown as Record<string, unknown> & DbQueries & { transaction: Function };
  const original = { get: db.get, all: db.all, run: db.run, exec: db.exec, transaction: db.transaction };
  let armed = true;
  let reached!: () => void;
  let release!: () => void;
  const reachedP = new Promise<void>((r) => (reached = r));
  const gate = new Promise<void>((r) => (release = r));
  const hold = async (sql: string, params: readonly unknown[] = []) => {
    if (!armed || !match(sql, params)) return;
    armed = false;
    reached();
    await gate;
  };
  const wrap = (q: DbQueries): DbQueries => ({
    exec: async (sql) => (await hold(sql), q.exec(sql)),
    get: async (sql, ...params) => (await hold(sql, params), q.get(sql, ...params)),
    all: async (sql, ...params) => (await hold(sql, params), q.all(sql, ...params)),
    run: async (sql, ...params) => (await hold(sql, params), q.run(sql, ...params)),
  });
  const direct = wrap({
    exec: (original.exec as DbQueries["exec"]).bind(db),
    get: (original.get as DbQueries["get"]).bind(db),
    all: (original.all as DbQueries["all"]).bind(db),
    run: (original.run as DbQueries["run"]).bind(db),
  });
  Object.assign(db, direct, {
    transaction: (fn: (tx: DbQueries) => Promise<unknown>) =>
      (original.transaction as (f: (tx: DbQueries) => Promise<unknown>) => Promise<unknown>).call(db, (tx) => fn(wrap(tx))),
  });
  return {
    reached: reachedP,
    release: () => release(),
    restore: () => {
      release();
      Object.assign(db, original);
    },
  };
}

/**
 * Tests: every statement through `store`'s transactions whose SQL matches `match` fails (e.g. the IAPs' outbox insert),
 * so the transaction rolls back. Statements outside transactions are left alone. `restore()` puts the database back.
 */
export function failInTransactions(store: ControlPlaneStore, match: StatementMatch): { restore(): void } {
  const db = store.db as unknown as { transaction: Function };
  const original = db.transaction;
  const fail = async (sql: string, params: readonly unknown[] = []) => {
    if (match(sql, params)) throw new Error(`forced failure: ${sql.trim().split("\n")[0]}`);
  };
  db.transaction = (fn: (tx: DbQueries) => Promise<unknown>) =>
    (original as (f: (tx: DbQueries) => Promise<unknown>) => Promise<unknown>).call(store.db, (tx) =>
      fn({
        exec: async (sql) => (await fail(sql), tx.exec(sql)),
        get: async (sql, ...params) => (await fail(sql, params), tx.get(sql, ...params)),
        all: async (sql, ...params) => (await fail(sql, params), tx.all(sql, ...params)),
        run: async (sql, ...params) => (await fail(sql, params), tx.run(sql, ...params)),
      }),
    );
  return { restore: () => void (db.transaction = original) };
}

/** Which statement (and its parameters) a test pauses or fails. */
export type StatementMatch = (sql: string, params: readonly unknown[]) => boolean;

/** The IAPs' outbox insert (sse.ts). */
export const outboxInsert = (sql: string): boolean => /^\s*INSERT INTO iap_events/.test(sql);

/** The outbox insert of an event of `type` (about `appId`, if given). */
export const outboxEvent =
  (type: string, appId?: string): StatementMatch =>
  (sql, params) => {
    if (!outboxInsert(sql)) return false;
    const json = String(params[1] ?? "");
    return json.includes(`"type":"${type}"`) && (appId === undefined || json.includes(`"${appId}"`));
  };

/** "done" once `p` settled, or "waiting" if it hasn't within `ms` (it's blocked, e.g. on a lock the paused one holds). */
export async function within(p: Promise<unknown>, ms = 300): Promise<"done" | "waiting"> {
  return Promise.race([
    p.then(
      () => "done" as const,
      () => "done" as const,
    ),
    Bun.sleep(ms).then(() => "waiting" as const),
  ]);
}
