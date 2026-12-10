import type { IapSnapshot, IapSyncEvent } from "@easier/schema";
import type { DbAdapter } from "./db/adapter.ts";

interface Subscriber {
  readonly envId: string;
  readonly send: (event: string, data: unknown, id?: number) => void;
  readonly close: () => void;
}

export interface OutboxRow {
  readonly seq: number;
  readonly env_id: string;
  readonly event_json: string;
}

export interface IapSseHubOptions {
  /** How often the outbox is polled for events published by any control-plane process. */
  readonly pollIntervalMs?: number;
  /** How long a missing seq below the highest one seen is re-queried before it is skipped. */
  readonly gapGraceMs?: number;
  readonly retentionMs?: number;
  readonly pruneIntervalMs?: number;
  readonly batchSize?: number;
}

const KEEPALIVE_MS = 15_000;
const MAX_TRACKED_GAPS = 1_000;

/**
 * Tracks which outbox rows this process has already delivered.
 *
 * Postgres assigns a BIGSERIAL value when the INSERT runs but the row only becomes visible at COMMIT, so a lower
 * seq can show up after a higher one. Every seq skipped while advancing past it is remembered as a gap and
 * re-queried on each poll until it appears (then it is delivered, out of order) or has stayed missing for `graceMs`
 * (a rolled-back insert or a sequence jump, never coming). Rows can therefore be delivered late but not lost,
 * provided commits take less than the grace period; the high-water mark itself never moves backwards.
 */
export class OutboxCursor {
  private readonly gaps = new Map<number, number>();

  constructor(
    private high: number,
    private readonly graceMs: number,
  ) {}

  get position(): number {
    return this.high;
  }

  pendingGaps(): number[] {
    return [...this.gaps.keys()];
  }

  /**
   * Takes rows read after `position` plus any re-read gap rows, and returns the ones not delivered yet in seq order.
   * `now` must be taken before the rows were read, so a gap only expires after a read that started past its grace.
   */
  accept(rows: readonly OutboxRow[], now: number): OutboxRow[] {
    const fresh: OutboxRow[] = [];
    for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
      if (row.seq > this.high) {
        for (let seq = Math.max(this.high + 1, row.seq - MAX_TRACKED_GAPS); seq < row.seq; seq++) {
          this.gaps.set(seq, now);
        }
        this.high = row.seq;
        fresh.push(row);
      } else if (this.gaps.delete(row.seq)) {
        fresh.push(row);
      }
    }
    for (const [seq, since] of this.gaps) {
      if (now - since >= this.graceMs) this.gaps.delete(seq);
    }
    return fresh;
  }
}

/**
 * Fans IAP sync events out to data-plane SSE streams. Events go through the `iap_events` outbox table, so a stream
 * connected to any control-plane process receives events published by every process.
 */
export class IapSseHub {
  private readonly subscribers = new Set<Subscriber>();
  private readonly pollIntervalMs: number;
  private readonly gapGraceMs: number;
  private readonly retentionMs: number;
  private readonly pruneIntervalMs: number;
  private readonly batchSize: number;
  private cursor: OutboxCursor | null = null;
  private publishChain: Promise<unknown> = Promise.resolve();
  private pollChain: Promise<unknown> = Promise.resolve();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private lastPruneAt = 0;

  constructor(
    private readonly db: DbAdapter,
    options: IapSseHubOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 300;
    this.gapGraceMs = options.gapGraceMs ?? 2_000;
    this.retentionMs = options.retentionMs ?? 60 * 60_000;
    this.pruneIntervalMs = options.pruneIntervalMs ?? 60_000;
    this.batchSize = options.batchSize ?? 500;
  }

  /**
   * Opens an SSE stream for `envId`. The subscriber is registered BEFORE the snapshot is loaded, and events delivered
   * meanwhile are buffered and replayed after it, so none are lost. Events already reflected in the snapshot may be
   * replayed too; the IAP applies them idempotently.
   */
  subscribe(envId: string, loadSnapshot: () => Promise<IapSnapshot>, keepOpen = true): Response {
    const encoder = new TextEncoder();
    let sub: Subscriber | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let closed = false;

    const detach = () => {
      closed = true;
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (sub) this.subscribers.delete(sub);
    };

    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const write = (event: string, data: unknown, id?: number) => {
          if (closed) return;
          const idLine = id === undefined ? "" : `id: ${id}\n`;
          try {
            controller.enqueue(encoder.encode(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            detach();
          }
        };
        const close = () => {
          if (closed) return;
          detach();
          try {
            controller.close();
          } catch {
            // already closed or errored
          }
        };

        let pending: Array<[string, unknown, number | undefined]> | null = [];
        if (keepOpen && !this.stopped) {
          sub = {
            envId,
            send: (event, data, id) => (pending ? pending.push([event, data, id]) : write(event, data, id)),
            close,
          };
          this.subscribers.add(sub);
        }

        let snapshot: IapSnapshot;
        try {
          snapshot = await loadSnapshot();
        } catch (err) {
          if (!closed) {
            detach();
            controller.error(err);
          }
          return;
        }
        write("snapshot", snapshot);

        const buffered = pending;
        pending = null;
        for (const [event, data, id] of buffered) write(event, data, id);

        if (!sub) {
          close();
          return;
        }
        if (closed) return;

        keepaliveTimer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            detach();
          }
        }, KEEPALIVE_MS);
      },
      cancel: detach,
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  /**
   * Appends the event to the outbox; pollers in every process deliver it. Publishes from one process are inserted in
   * call order. The returned promise never rejects (failures are logged), so callers need not await it.
   */
  broadcast(event: IapSyncEvent, envId: string): Promise<void> {
    const insert = this.publishChain.then(() =>
      this.db.run(
        "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
        envId,
        JSON.stringify(event),
        Date.now(),
      ),
    );
    const settled = insert.then(
      () => undefined,
      (err: unknown) => {
        console.error(`[sse] failed to publish ${event.type} for env ${envId}:`, err);
      },
    );
    this.publishChain = settled;
    return settled;
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  /** Positions the cursor at the end of the outbox and starts polling it. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    await this.poll();
    this.schedulePoll(this.pollIntervalMs);
  }

  /** Stops polling, waits for in-flight publishes and polls, and closes every open stream so IAPs reconnect. */
  async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    await Promise.all([this.publishChain, this.pollChain]);
    for (const sub of [...this.subscribers]) sub.close();
  }

  /**
   * Delivers outbox rows not seen yet to local subscribers (the first call only positions the cursor at the current
   * end of the outbox). Resolves to true when a full batch was read and more rows may be waiting.
   */
  poll(): Promise<boolean> {
    const run = this.pollChain.then(() => this.pollOnce());
    this.pollChain = run.catch(() => undefined);
    return run;
  }

  /** Deletes outbox rows older than the retention period. */
  async prune(now = Date.now()): Promise<number> {
    const { changes } = await this.db.run("DELETE FROM iap_events WHERE created_at < ?", now - this.retentionMs);
    return changes;
  }

  private schedulePoll(delayMs: number): void {
    if (!this.running) return;
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = null;
      let more = false;
      try {
        more = await this.poll();
      } catch (err) {
        console.error("[sse] outbox poll failed:", err);
      }
      this.schedulePoll(more ? 0 : this.pollIntervalMs);
    }, delayMs);
  }

  private async pollOnce(): Promise<boolean> {
    const now = Date.now();
    if (!this.cursor) {
      const row = await this.db.get<{ seq: unknown }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM iap_events");
      this.cursor = new OutboxCursor(Number(row?.seq ?? 0), this.gapGraceMs);
      await this.maybePrune(now);
      return false;
    }

    const rows = await this.db.all<OutboxRow>(
      "SELECT seq, env_id, event_json FROM iap_events WHERE seq > ? ORDER BY seq LIMIT ?",
      this.cursor.position,
      this.batchSize,
    );
    const gaps = this.cursor.pendingGaps();
    const gapRows = gaps.length
      ? await this.db.all<OutboxRow>(
          `SELECT seq, env_id, event_json FROM iap_events WHERE seq IN (${gaps.map(() => "?").join(", ")})`,
          ...gaps,
        )
      : [];
    const normalized = [...gapRows, ...rows].map((r) => ({ ...r, seq: Number(r.seq) }));
    for (const row of this.cursor.accept(normalized, now)) this.deliver(row);

    await this.maybePrune(now);
    return rows.length >= this.batchSize;
  }

  private async maybePrune(now: number): Promise<void> {
    if (now - this.lastPruneAt < this.pruneIntervalMs) return;
    this.lastPruneAt = now;
    try {
      await this.prune(now);
    } catch (err) {
      console.error("[sse] outbox prune failed:", err);
    }
  }

  private deliver(row: OutboxRow): void {
    let event: IapSyncEvent;
    try {
      event = JSON.parse(row.event_json) as IapSyncEvent;
    } catch (err) {
      console.error(`[sse] skipping malformed outbox row ${row.seq}:`, err);
      return;
    }
    for (const sub of this.subscribers) {
      if (sub.envId === row.env_id) sub.send(event.type, event, row.seq);
    }
  }
}
