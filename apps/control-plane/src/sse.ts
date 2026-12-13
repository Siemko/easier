import type { IapSnapshot, IapSyncEvent } from "@easier/schema";
import type { DbAdapter, DbQueries, DbSubscription } from "./db/adapter.ts";
import { OUTBOX_CHANNEL } from "./db/migrate.ts";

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
  /**
   * How often the outbox is polled for events published by any control-plane process, when nothing tells this process
   * about them: on SQLite, and on Postgres while its listener isn't subscribed (or seems to miss notifications).
   */
  readonly pollIntervalMs?: number;
  /**
   * Postgres, while listening: every insert's notification wakes the reader at once, and the outbox is also read this
   * long after the previous read started, for notifications lost while the listener's connection was down. Capped at
   * half of `stallResyncMs`.
   */
  readonly safetyPollIntervalMs?: number;
  /** How long `start()` waits for the listener before it starts polling anyway (it keeps trying meanwhile). */
  readonly listenTimeoutMs?: number;
  /** Delay before trying to subscribe again after `listen` failed. */
  readonly listenRetryMs?: number;
  /** How long a missing seq below the highest one seen is re-queried before it is given up (forcing a resync). */
  readonly gapGraceMs?: number;
  /**
   * Postgres: how long the holes found below the starting position are re-queried before they may be dropped (only
   * once no transaction older than the start is still open).
   */
  readonly startupGapGraceMs?: number;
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
/** How many seqs up to the starting position are checked for holes (`trackStartupHoles`). */
const STARTUP_WINDOW = 1_000;
/** Internal outbox marker (never forwarded to IAPs): subscribers of `env_id` must resync from a snapshot. */
const RESYNC_EVENT = "control.resync";

interface PollResult {
  /** A full batch was read: more rows may be waiting. */
  readonly more: boolean;
  /** Any row (new or a late gap) was read. */
  readonly found: boolean;
}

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
  /** Holes below the starting position (`trackStartupHoles`), due for `dropStartupGaps` from `startupDueAt` on. */
  private readonly startupGaps = new Set<number>();
  private startupDueAt = 0;

  constructor(
    private high: number,
    private readonly graceMs: number,
    private readonly maxGaps: number = MAX_TRACKED_GAPS,
  ) {}

  get position(): number {
    return this.high;
  }

  pendingGaps(): number[] {
    return [...this.gaps.keys(), ...this.startupGaps.keys()];
  }

  /**
   * Tracks seqs at or below the starting position that were missing when it was taken: a transaction may have
   * reserved one before and commit it after. Like a gap, one that shows up is reported as `late`. They never expire on
   * their own (nor count toward `maxGaps`): the owner calls `dropStartupGaps` once they are due (`dueAt`) and no
   * transaction that could hold one is still open. What is left then are rollbacks and pruned rows, dropped silently.
   */
  trackStartupHoles(seqs: readonly number[], dueAt: number): void {
    for (const seq of seqs) if (seq <= this.high) this.startupGaps.add(seq);
    this.startupDueAt = dueAt;
  }

  startupGapsDue(now: number): boolean {
    return this.startupGaps.size > 0 && now >= this.startupDueAt;
  }

  dropStartupGaps(): void {
    this.startupGaps.clear();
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
      } else if (this.gaps.delete(row.seq) || this.startupGaps.delete(row.seq)) {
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
 * connected to any control-plane process receives events published by every process. On Postgres each insert
 * notifies the `iap_events` channel when it commits (a trigger, see migrate.ts) and every process reads the outbox when
 * notified, plus every few seconds in case a notification was lost; on SQLite (one process) it polls.
 *
 * Correctness rule: whenever this process can't be sure a subscriber saw every event in order (a gap committed late
 * or never resolved, a poll stall, a publish that failed for good), it closes the affected streams instead of
 * guessing. The IAP reconnects and loads a fresh snapshot, so its state always converges to the database.
 */
export class IapSseHub {
  private readonly subscribers = new Set<Subscriber>();
  private readonly pollIntervalMs: number;
  private readonly safetyPollIntervalMs: number;
  private readonly listenTimeoutMs: number;
  private readonly listenRetryMs: number;
  private readonly gapGraceMs: number;
  private readonly startupGapGraceMs: number;
  /** Postgres: the database's clock right after the starting position was read (`olderTransactionOpen`). */
  private startedAtDb: string | null = null;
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
  /** The poll loop is reading (a wake-up meanwhile makes it read again right after). */
  private loopPolling = false;
  /** A notification arrived since the loop's last read started. */
  private notified = false;
  /** The loop's last read filled a batch: the next one reads the rest. */
  private backlog = false;
  /** Postgres: the outbox listener (null until subscribed). */
  private subscription: DbSubscription | null = null;
  private listenAttempt: Promise<void> | null = null;
  private nextListenAt = 0;
  /** The listener is subscribed and, as far as we can tell, receives every notification. */
  private listening = false;
  private subscribedBefore = false;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  /** The `lastPollOkAt` of the stall the watch already resynced for. */
  private stallReportedFor = -1;
  /** The `lastPollOkAt` of the stall whose refused streams were logged. */
  private stallRefusalLoggedFor = -1;
  /** The prune in progress (one at a time, never awaited by a read). */
  private pruning: Promise<void> | null = null;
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
    this.startupGapGraceMs = options.startupGapGraceMs ?? 60_000;
    this.retentionMs = options.retentionMs ?? 60 * 60_000;
    this.pruneIntervalMs = options.pruneIntervalMs ?? 60_000;
    this.batchSize = options.batchSize ?? 500;
    this.resyncRetryWindowMs = options.resyncRetryWindowMs ?? 1_000;
    this.publishBackoffMs = options.publishBackoffMs ?? 100;
    this.stallResyncMs = options.stallResyncMs ?? 30_000;
    this.safetyPollIntervalMs = Math.min(options.safetyPollIntervalMs ?? 5_000, this.stallResyncMs / 2);
    this.listenTimeoutMs = options.listenTimeoutMs ?? 5_000;
    this.listenRetryMs = options.listenRetryMs ?? 30_000;
  }

  /**
   * Opens an SSE stream for `envId`. The subscriber is registered BEFORE the snapshot is loaded, and events delivered
   * meanwhile are buffered and replayed after it, so none are lost. Events already reflected in the snapshot may be
   * replayed too; the IAP applies them idempotently. While the reader is stalled (`isStalled`) a stream that would stay
   * open is refused with a 503 instead (snapshot-only requests are served).
   */
  subscribe(envId: string, loadSnapshot: () => Promise<IapSnapshot>, keepOpen = true): Response {
    if (keepOpen && this.isStalled()) return this.refuseWhileStalled(envId);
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

  /**
   * Subscribes to the outbox's notifications (Postgres), positions the cursor at the end of the outbox and starts
   * reading it: on each notification, and every `safetyPollIntervalMs` while listening (else every `pollIntervalMs`).
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    const listening = this.ensureListening();
    if (listening) await Promise.race([listening, Bun.sleep(this.listenTimeoutMs)]);
    const startedAt = Date.now();
    await this.poll();
    this.startStallWatch();
    // A notification during the first read may have started the loop already.
    if (!this.loopPolling && !this.pollTimer) this.schedulePoll(this.delayAfter(startedAt));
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
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = null;
    for (const sub of [...this.subscribers]) sub.close();
    const unlisten = this.unlisten();
    // The read in flight may have started a prune (none starts once stopped): wait for the reads, then for it.
    const drained = Promise.all([this.publishChain, this.pollChain, unlisten]).then(() => this.pruning);
    await Promise.race([drained, Bun.sleep(timeoutMs)]);
  }

  /**
   * Resyncs every stream once no read has succeeded for `stallResyncMs`, without waiting for a hung read to return
   * (the read itself checks too, when it returns: streams opened meanwhile resync again).
   */
  private startStallWatch(): void {
    if (this.stallTimer || !this.running) return;
    const every = Math.max(10, Math.min(1_000, this.stallResyncMs / 4));
    this.stallTimer = setInterval(() => {
      const since = this.lastPollOkAt;
      if (Date.now() - since <= this.stallResyncMs || this.stallReportedFor === since) return;
      this.stallReportedFor = since;
      this.resyncLocal(() => true, "outbox poller stalled");
    }, every);
  }

  /** The delay until the next regular read: `idleDelay` after the previous one started (now, if that's past). */
  private delayAfter(startedAt: number): number {
    return Math.max(0, startedAt + this.idleDelay() - Date.now());
  }

  /** Whether the outbox is read on notifications (else it is polled every `pollIntervalMs`). */
  isListening(): boolean {
    return this.listening;
  }

  /**
   * The running reader has had no successful read for `stallResyncMs`: a stream opened now would get a snapshot and
   * then maybe nothing (the stall watch resyncs only the streams open when it fires).
   */
  isStalled(): boolean {
    return this.running && this.lastPollOkAt > 0 && Date.now() - this.lastPollOkAt > this.stallResyncMs;
  }

  /** 503: the IAP keeps the state it has and retries with backoff; logged once per stall. */
  private refuseWhileStalled(envId: string): Response {
    if (this.stallRefusalLoggedFor !== this.lastPollOkAt) {
      this.stallRefusalLoggedFor = this.lastPollOkAt;
      const seconds = Math.round((Date.now() - this.lastPollOkAt) / 1000);
      console.warn(
        `[sse] refusing new IAP streams (first: env ${envId}): no successful outbox read for ${seconds} s`,
      );
    }
    return new Response(JSON.stringify({ error: "outbox_stalled" }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Retry-After": "5" },
    });
  }

  /**
   * Subscribes to the outbox channel unless subscribed (or trying) already; a failed attempt is retried after
   * `listenRetryMs`, from the poll loop. Null when there is nothing to do (no `listen`: SQLite).
   */
  private ensureListening(): Promise<void> | null {
    const listen = this.db.listen?.bind(this.db);
    if (!listen || !this.running || this.subscription || this.listenAttempt) return null;
    if (Date.now() < this.nextListenAt) return null;
    this.listenAttempt = listen(
      OUTBOX_CHANNEL,
      () => this.onNotify(),
      () => this.onListen(),
    )
      .then(async (subscription) => {
        if (!this.running) {
          await subscription.unlisten().catch(() => undefined);
          return;
        }
        this.subscription = subscription;
      })
      .catch((err: unknown) => {
        this.nextListenAt = Date.now() + this.listenRetryMs;
        console.error(`[sse] can't listen for outbox notifications; polling every ${this.pollIntervalMs} ms:`, err);
      })
      .finally(() => {
        this.listenAttempt = null;
      });
    return this.listenAttempt;
  }

  private async unlisten(): Promise<void> {
    await this.listenAttempt;
    const subscription = this.subscription;
    this.subscription = null;
    this.listening = false;
    await subscription?.unlisten().catch((err: unknown) => console.error("[sse] unlisten failed:", err));
  }

  /** The listener (re)subscribed: from now on notifications arrive. Anything committed meanwhile is read now. */
  private onListen(): void {
    if (!this.running) return;
    console.info(`[sse] ${this.subscribedBefore ? "re" : ""}subscribed to outbox notifications`);
    this.subscribedBefore = true;
    this.listening = true;
    this.wake();
  }

  private onNotify(): void {
    if (!this.running) return;
    if (!this.listening && this.subscribedBefore) {
      console.info(`[sse] outbox notifications arrive again; safety read every ${this.safetyPollIntervalMs} ms`);
    }
    this.listening = true;
    this.wake();
  }

  /** Reads the outbox right away (again right after the read in progress, which may have started before the commit). */
  private wake(): void {
    this.notified = true;
    if (this.running && !this.loopPolling) this.schedulePoll(0);
  }

  private idleDelay(): number {
    return this.listening ? this.safetyPollIntervalMs : this.pollIntervalMs;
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
  async poll(): Promise<boolean> {
    return (await this.read()).more;
  }

  private read(): Promise<PollResult> {
    const run = this.pollChain.then(() => this.pollOnce());
    this.pollChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Deletes outbox rows older than the retention period, except those this hub may still have to read: past its
   * cursor (a row whose transaction outlived the retention can commit after a read) and from its oldest pending gap
   * on. Other tasks' readers are assumed to lag by seconds, far less than the retention (see docs/design/iap-outbox.md).
   */
  async prune(now = Date.now()): Promise<number> {
    const cutoff = now - this.retentionMs;
    if (!this.cursor) {
      return (await this.db.run("DELETE FROM iap_events WHERE created_at < ?", cutoff)).changes;
    }
    const safeSeq = Math.min(this.cursor.position + 1, ...this.cursor.pendingGaps());
    return (await this.db.run("DELETE FROM iap_events WHERE created_at < ? AND seq < ?", cutoff, safeSeq)).changes;
  }

  private schedulePoll(delayMs: number): void {
    if (!this.running) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.loopPoll(), delayMs);
  }

  private async loopPoll(): Promise<void> {
    this.pollTimer = null;
    this.loopPolling = true;
    const startedAt = Date.now();
    const expected = this.notified || this.backlog;
    this.notified = false;
    let more = false;
    try {
      const result = await this.read();
      more = result.more;
      if (this.listening && !expected && !this.notified && result.found) {
        // Rows nobody told us about (before or during the read): the listener may be down, or about to deliver them.
        // Poll at the regular rate until a notification or a re-subscription shows it works.
        this.listening = false;
        console.warn(`[sse] outbox rows arrived without a notification; polling every ${this.pollIntervalMs} ms`);
      }
    } catch (err) {
      console.error("[sse] outbox poll failed:", err);
    } finally {
      this.loopPolling = false;
    }
    this.backlog = more;
    void this.ensureListening();
    this.schedulePoll(more || this.notified ? 0 : this.delayAfter(startedAt));
  }

  private async pollOnce(): Promise<PollResult> {
    const now = Date.now();
    if (!this.cursor) {
      const cursor = new OutboxCursor(await this.currentSequence(), this.gapGraceMs);
      if (this.db.kind === "postgres") {
        this.startedAtDb =
          (await this.db.get<{ at: string }>("SELECT clock_timestamp()::text AS at"))?.at ?? null;
        const holes = await this.missingBelow(cursor.position);
        // The grace counts from here, not from `now`: a slow initialization mustn't use it up.
        cursor.trackStartupHoles(holes, Date.now() + this.startupGapGraceMs);
      }
      this.cursor = cursor;
      this.lastPollOkAt = Date.now();
      this.maybePrune(now);
      return { more: false, found: false };
    }

    // Checked before the reads: a transaction older than the start that ends after this check has its row read below.
    const dropStartupGaps = this.cursor.startupGapsDue(now) && !(await this.olderTransactionOpen());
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
    if (dropStartupGaps) this.cursor.dropStartupGaps();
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
    this.maybePrune(now);
    return { more: rows.length >= this.batchSize, found: rows.length + gapRows.length > 0 };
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

  /**
   * Postgres: the seqs among the last `STARTUP_WINDOW` up to `high` with no visible row. A transaction may hold one
   * (reserved, not yet committed); the rest are rollbacks and pruned rows. SQLite needs none: a seq is only counted in
   * `sqlite_sequence` once its transaction commits.
   */
  private async missingBelow(high: number): Promise<number[]> {
    const low = Math.max(0, high - STARTUP_WINDOW);
    const rows = await this.db.all<{ seq: unknown }>("SELECT seq FROM iap_events WHERE seq > ? AND seq <= ?", low, high);
    const present = new Set(rows.map((r) => Number(r.seq)));
    const missing: number[] = [];
    for (let seq = low + 1; seq <= high; seq++) if (!present.has(seq)) missing.push(seq);
    return missing;
  }

  /**
   * Postgres: another session's transaction began before the starting position was read, so it may hold a seq below
   * it. Sessions whose `xact_start` this role can't see (other roles, without `pg_read_all_stats`) don't count.
   */
  private async olderTransactionOpen(): Promise<boolean> {
    if (!this.startedAtDb) return false;
    const row = await this.db.get<{ open: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
           AND xact_start < ?::timestamptz
       ) AS open`,
      this.startedAtDb,
    );
    return row?.open === true;
  }

  /** Starts a prune when one is due and none is running; reads never wait for it. */
  private maybePrune(now: number): void {
    if (this.stopped || this.pruning || now - this.lastPruneAt < this.pruneIntervalMs) return;
    this.lastPruneAt = now;
    this.pruning = this.prune(now)
      .then(
        () => undefined,
        (err: unknown) => console.error("[sse] outbox prune failed:", err),
      )
      .finally(() => {
        this.pruning = null;
      });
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
