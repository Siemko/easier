import type { IapSnapshot, IapSyncEvent } from "@easier/schema";
import type { DbAdapter, DbQueries } from "./db/adapter.ts";

interface Subscriber {
  readonly envId: string;
  readonly send: (event: string, data: unknown, id?: number) => void;
  readonly close: () => void;
}

/** Appends an IAP sync event to the outbox through `q`; inside a transaction it is delivered iff that commits. */
export async function appendOutboxEvent(q: DbQueries, event: IapSyncEvent, envId: string): Promise<void> {
  await q.run(
    "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
    envId,
    JSON.stringify(event),
    Date.now(),
  );
}

/**
 * Has every control-plane process close the env's IAP streams (inside a transaction: iff it commits). The IAPs
 * reconnect, authenticating again, and load a fresh snapshot: used when one of the env's data-plane tokens is revoked,
 * and when the env's app hostnames move to another app domain.
 */
export async function appendResyncMarker(
  q: DbQueries,
  envId: string,
  reason = "a data-plane token was revoked",
): Promise<void> {
  await q.run(
    "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
    envId,
    JSON.stringify({ type: RESYNC_EVENT, reason }),
    Date.now(),
  );
}

export interface OutboxRow {
  readonly seq: number;
  readonly env_id: string;
  readonly event_json: string;
}

export interface IapSseHubOptions {
  /** How often the outbox is polled for events published by any control-plane process. */
  readonly pollIntervalMs?: number;
  /** How long a missing seq below the highest one seen is re-queried before it is given up (forcing a resync). */
  readonly gapGraceMs?: number;
  readonly retentionMs?: number;
  readonly pruneIntervalMs?: number;
  readonly batchSize?: number;
  /** How long a failed publish keeps retrying its resync marker inline (the poll loop retries after that). */
  readonly resyncRetryWindowMs?: number;
  readonly publishBackoffMs?: number;
  /** A gap this long between successful polls means events may have been missed: everyone resyncs. */
  readonly stallResyncMs?: number;
}

const KEEPALIVE_MS = 15_000;
const MAX_TRACKED_GAPS = 1_000;
/** Internal outbox marker (never forwarded to IAPs): subscribers of `env_id` must resync from a snapshot. */
const RESYNC_EVENT = "control.resync";

export interface CursorBatch {
  /** New rows past the previous high-water mark, in seq order: safe to deliver as-is. */
  readonly inOrder: OutboxRow[];
  /**
   * Gap rows that committed late. Their events are older than rows already delivered, so replaying them could
   * regress IAP state (e.g. resurrect a deleted route); subscribers of their env must resync from a snapshot instead.
   */
  readonly late: OutboxRow[];
  /** Too many gaps to track: every subscriber must resync. */
  readonly overflow: boolean;
  /** Gaps given up on in this call (rolled-back inserts or sequence jumps, normally). */
  readonly expired: number;
}

/**
 * Tracks which outbox rows this process has already delivered.
 *
 * Postgres assigns a BIGSERIAL value when the INSERT runs but the row only becomes visible at COMMIT, so a lower
 * seq can show up after a higher one. Every seq skipped while advancing past it is remembered as a gap and
 * re-queried on each poll until it appears (reported as `late`) or has stayed missing for `graceMs` (a rolled-back
 * insert or a sequence jump, never coming). The high-water mark never moves backwards.
 */
export class OutboxCursor {
  private readonly gaps = new Map<number, number>();

  constructor(
    private high: number,
    private readonly graceMs: number,
    private readonly maxGaps: number = MAX_TRACKED_GAPS,
  ) {}

  get position(): number {
    return this.high;
  }

  pendingGaps(): number[] {
    return [...this.gaps.keys()];
  }

  /**
   * Takes rows read after `position` plus any re-read gap rows. `now` must be taken before the rows were read, so a
   * gap only expires after a read that started past its grace.
   */
  accept(rows: readonly OutboxRow[], now: number): CursorBatch {
    const inOrder: OutboxRow[] = [];
    const late: OutboxRow[] = [];
    let overflow = false;
    for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
      if (row.seq > this.high) {
        if (this.gaps.size + (row.seq - this.high - 1) > this.maxGaps) {
          // Can't track them all; forget the gaps and have everyone resync from a snapshot instead.
          this.gaps.clear();
          overflow = true;
        } else {
          for (let seq = this.high + 1; seq < row.seq; seq++) this.gaps.set(seq, now);
        }
        this.high = row.seq;
        inOrder.push(row);
      } else if (this.gaps.delete(row.seq)) {
        late.push(row);
      }
    }
    let expired = 0;
    for (const [seq, since] of this.gaps) {
      if (now - since >= this.graceMs) {
        this.gaps.delete(seq);
        expired += 1;
      }
    }
    return { inOrder, late, overflow, expired };
  }
}

/**
 * Fans IAP sync events out to data-plane SSE streams. Events go through the `iap_events` outbox table, so a stream
 * connected to any control-plane process receives events published by every process.
 *
 * Correctness rule: whenever this process can't be sure a subscriber saw every event in order (a gap committed late
 * or never resolved, a poll stall, a publish that failed for good), it closes the affected streams instead of
 * guessing. The IAP reconnects and loads a fresh snapshot, so its state always converges to the database.
 */
export class IapSseHub {
  private readonly subscribers = new Set<Subscriber>();
  private readonly pollIntervalMs: number;
  private readonly gapGraceMs: number;
  private readonly retentionMs: number;
  private readonly pruneIntervalMs: number;
  private readonly batchSize: number;
  private readonly resyncRetryWindowMs: number;
  private readonly publishBackoffMs: number;
  private readonly stallResyncMs: number;
  private cursor: OutboxCursor | null = null;
  private publishChain: Promise<unknown> = Promise.resolve();
  private pollChain: Promise<unknown> = Promise.resolve();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private lastPruneAt = 0;
  private lastPollOkAt = 0;
  /**
   * Envs whose events were lost to publish failures; a resync marker is written for each once the DB is back.
   * Known limits: this set lives in memory (a task that dies while the DB is down never writes its markers); a marker
   * whose commit outcome was ambiguous may be stored twice (harmless: one extra resync); and while the DB is down each
   * failed broadcast holds the publish queue for up to `resyncRetryWindowMs` (rare: the mutation preceding a broadcast
   * normally fails too).
   */
  private readonly pendingResyncs = new Set<string>();
  private resyncWriteQueued = false;

  constructor(
    private readonly db: DbAdapter,
    options: IapSseHubOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 300;
    this.gapGraceMs = options.gapGraceMs ?? 10_000;
    this.retentionMs = options.retentionMs ?? 60 * 60_000;
    this.pruneIntervalMs = options.pruneIntervalMs ?? 60_000;
    this.batchSize = options.batchSize ?? 500;
    this.resyncRetryWindowMs = options.resyncRetryWindowMs ?? 1_000;
    this.publishBackoffMs = options.publishBackoffMs ?? 100;
    this.stallResyncMs = options.stallResyncMs ?? 30_000;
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
   * `subscribe`, for a caller whose credential may be revoked meanwhile: registers a placeholder subscriber FIRST, then
   * checks `authorize`, then hands over to the real stream (no await in between). A revocation committed before the
   * check fails it (null: refuse the caller); one committed after it reaches this stream through its resync marker,
   * which closes it. If a resync reached the placeholder during the check (it can't tell which commit came first),
   * the check runs again. Gives up (null) after a few rounds.
   */
  async subscribeAuthorized(
    envId: string,
    authorize: () => Promise<boolean>,
    loadSnapshot: () => Promise<IapSnapshot>,
    keepOpen = true,
  ): Promise<Response | null> {
    for (let round = 0; round < 3; round++) {
      let reset = false;
      const placeholder: Subscriber = {
        envId,
        // Events before the snapshot are in it: nothing to buffer.
        send: () => undefined,
        close: () => {
          reset = true;
          this.subscribers.delete(placeholder);
        },
      };
      this.subscribers.add(placeholder);
      let authorized = false;
      try {
        authorized = await authorize();
      } catch (err) {
        this.subscribers.delete(placeholder);
        throw err;
      }
      if (!authorized) {
        this.subscribers.delete(placeholder);
        return null;
      }
      if (reset) continue;
      // The real subscriber is registered synchronously by `subscribe`, before the placeholder leaves.
      const res = this.subscribe(envId, loadSnapshot, keepOpen);
      this.subscribers.delete(placeholder);
      return res;
    }
    return null;
  }

  /**
   * Appends the event to the outbox; pollers in every process deliver it. Publishes from one process are inserted in
   * call order, with retries. If an event still can't be stored, this env's local streams are closed at once and a
   * resync marker is written as soon as the database accepts writes again, so streams on other processes resync too.
   * The returned promise never rejects, so callers need not await it.
   */
  broadcast(event: IapSyncEvent, envId: string): Promise<void> {
    return this.enqueuePublish(async () => {
      try {
        await this.writePendingResyncs();
        await this.insert(envId, JSON.stringify(event));
      } catch (err) {
        // Never retry the payload: while we back off, another task may publish newer state for the same entity, and a
        // late retry would land after it with a higher seq (no gap to catch it). Resync the env instead: its IAPs
        // reload a snapshot, which already contains this change.
        console.error(`[sse] failed to publish ${event.type} for env ${envId}; forcing a resync:`, err);
        this.pendingResyncs.add(envId);
        this.resyncLocal((sub) => sub.envId === envId, `lost ${event.type}`);
        await this.retryPendingResyncs(Date.now() + this.resyncRetryWindowMs);
      }
    });
  }

  /**
   * Publishes as part of the caller's transaction, so the event can't be lost to a crash after the commit (unlike
   * `broadcast`, which runs after it). Delivery order across processes is the commit order, as for every event.
   */
  publishInTx(tx: DbQueries, event: IapSyncEvent, envId: string): Promise<void> {
    return appendOutboxEvent(tx, event, envId);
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

  /**
   * Stops polling and closes every open stream right away (so IAPs reconnect to another process), then waits up to
   * `timeoutMs` for in-flight polls and publishes.
   */
  async stop(timeoutMs = 5_000): Promise<void> {
    this.running = false;
    this.stopped = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    for (const sub of [...this.subscribers]) sub.close();
    await Promise.race([Promise.all([this.publishChain, this.pollChain]), Bun.sleep(timeoutMs)]);
  }

  /**
   * Waits up to `timeoutMs` for queued publishes (e.g. from requests that finished during shutdown) and keeps trying
   * to write pending resync markers, so a failure during the drain still reaches the other tasks if the DB recovers.
   */
  async flush(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const task = this.enqueuePublish(() => this.retryPendingResyncs(deadline));
    await Promise.race([task, Bun.sleep(timeoutMs)]);
  }

  /** Writes pending resync markers, retrying with backoff until they are written or `deadline` passes. */
  private async retryPendingResyncs(deadline: number): Promise<void> {
    for (let attempt = 0; this.pendingResyncs.size > 0; attempt++) {
      try {
        await this.writePendingResyncs();
      } catch {
        const wait = Math.min(this.publishBackoffMs * 2 ** attempt, deadline - Date.now());
        if (wait <= 0) return; // the poll loop keeps retrying while the process runs
        await Bun.sleep(wait);
      }
    }
  }

  private enqueuePublish(task: () => Promise<void>): Promise<void> {
    const run = this.publishChain.then(task).catch((err: unknown) => {
      console.error("[sse] publish task failed:", err);
    });
    this.publishChain = run;
    return run;
  }

  private insert(envId: string, eventJson: string): Promise<unknown> {
    return this.db.run(
      "INSERT INTO iap_events (env_id, event_json, created_at) VALUES (?, ?, ?)",
      envId,
      eventJson,
      Date.now(),
    );
  }

  private async writePendingResyncs(): Promise<void> {
    for (const envId of [...this.pendingResyncs]) {
      await this.insert(envId, JSON.stringify({ type: RESYNC_EVENT }));
      this.pendingResyncs.delete(envId);
    }
  }

  /** Closes matching streams; their IAPs reconnect and load a fresh snapshot. */
  private resyncLocal(match: (sub: Subscriber) => boolean, reason: string): void {
    const affected = [...this.subscribers].filter(match);
    if (affected.length === 0) return;
    console.warn(`[sse] resyncing ${affected.length} IAP stream(s): ${reason}`);
    for (const sub of affected) sub.close();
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
      this.cursor = new OutboxCursor(await this.currentSequence(), this.gapGraceMs);
      this.lastPollOkAt = now;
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

    // Events may have been published (and even pruned) while this process wasn't polling. Measured after the reads,
    // so a single query that hung for a long time counts as a stall too.
    const readDoneAt = Date.now();
    if (readDoneAt - this.lastPollOkAt > this.stallResyncMs) this.resyncLocal(() => true, "outbox poller stalled");
    this.lastPollOkAt = readDoneAt;

    const normalized = [...gapRows, ...rows].map((r) => ({ ...r, seq: Number(r.seq) }));
    const batch = this.cursor.accept(normalized, now);
    for (const row of batch.inOrder) this.deliver(row);
    for (const envId of new Set(batch.late.map((r) => r.env_id))) {
      this.resyncLocal((sub) => sub.envId === envId, "an older event committed late");
    }
    if (batch.overflow || batch.expired > 0) {
      this.resyncLocal(() => true, batch.overflow ? "too many outbox gaps" : `${batch.expired} outbox gap(s) expired`);
    }

    if (this.pendingResyncs.size > 0 && !this.resyncWriteQueued) {
      // One queued write at a time: during a failover reads may work while writes fail for a while.
      this.resyncWriteQueued = true;
      void this.enqueuePublish(async () => {
        try {
          await this.writePendingResyncs();
        } finally {
          this.resyncWriteQueued = false;
        }
      });
    }
    await this.maybePrune(now);
    return rows.length >= this.batchSize;
  }

  /** Highest seq handed out so far (the sequence, not MAX(seq), so pruning an empty table doesn't fake gaps). */
  private async currentSequence(): Promise<number> {
    const max = Number(
      (await this.db.get<{ seq: unknown }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM iap_events"))?.seq ?? 0,
    );
    if (this.db.kind === "sqlite") {
      const row = await this.db.get<{ seq: unknown }>("SELECT seq FROM sqlite_sequence WHERE name = 'iap_events'");
      return Math.max(max, Number(row?.seq ?? 0));
    }
    const name = (
      await this.db.get<{ name: string | null }>("SELECT pg_get_serial_sequence('iap_events', 'seq') AS name")
    )?.name;
    if (!name) return max;
    const seq = await this.db.get<{ last_value: unknown; is_called: boolean }>(
      `SELECT last_value, is_called FROM ${name}`,
    );
    const last = Number(seq?.last_value ?? 0) - (seq?.is_called ? 0 : 1);
    return Math.max(max, last);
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
    if ((event as { type: string }).type === RESYNC_EVENT) {
      const reason = (event as { reason?: unknown }).reason;
      this.resyncLocal(
        (sub) => sub.envId === row.env_id,
        typeof reason === "string" ? reason : "a publish failed on some control-plane process",
      );
      return;
    }
    for (const sub of this.subscribers) {
      if (sub.envId === row.env_id) sub.send(event.type, event, row.seq);
    }
  }
}
