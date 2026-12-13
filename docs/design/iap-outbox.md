# IAP event outbox: delivery and idle database load

How the control plane delivers IAP sync events between its tasks (`apps/control-plane/src/sse.ts`), and what it asks
of the database while nothing happens. Operations view: [IAP sync](../operations/iap-sync.md).

## The outbox

Every change the IAPs must know about inserts its events into `iap_events` in the change's own transaction
(`publishInTx`, `appendOutboxEvent`, `appendResyncMarker`; `broadcast` for the few published after their commit). Each
control-plane task holds some of the IAP streams and forwards every committed row to the streams of its environment,
in `seq` order, whichever task wrote it. Rows are pruned after an hour.

Ordering is handled by `OutboxCursor` and is the same whatever wakes the reader:

- the cursor starts at the sequence's last value (not `MAX(seq)`, which pruning can lower);
- a Postgres `BIGSERIAL` is assigned at insert but visible at commit, so a lower `seq` can appear after a higher one.
  Every `seq` skipped is a gap, re-read on each read until it shows up (it committed late: its environment's streams
  resync, never a stale replay) or stays missing for 10 s (a rollback or a sequence jump: every stream resyncs);
- more than 1,000 gaps, a publish that failed for good, or no successful read for 30 s (`stallResyncMs`) resync
  every stream. A resync closes the stream; the IAP reconnects and loads a snapshot.

On Postgres, a transaction can reserve a `seq` before a task positions its cursor and commit it after a stream's
snapshot, below the cursor (issue 25). So at start the cursor also tracks the holes among the last 1,000 seqs up to
its position (`STARTUP_WINDOW`: the seqs with no visible row) as startup gaps. They are re-read like gaps, and one
that commits resyncs its environment's streams. They don't count toward the 1,000-gap limit, and while they are
tracked pruning keeps every row from the oldest one on (like any pending gap). They are dropped without a resync once
60 s have passed since the hole scan (`startupGapGraceMs`) and, checked just before a read, no other session of the
database has a transaction that began before the position was read (`pg_stat_activity.xact_start`); whatever is still
missing then is a rollback or a pruned row. A resync would fix nothing there, and on a quiet outbox, where pruning
leaves the whole window empty, it would close every stream opened in the task's first minute on each start.

An older transaction keeps the startup gaps tracked until it ends (re-checked at each read). The control plane's
connections end a transaction left idle for 60 s and a statement running for 60 s
(`idle_in_transaction_session_timeout`, `statement_timeout`), which ends most stuck ones, but neither limits a
transaction's total age: one that keeps issuing short queries, or a `psql` session left after `BEGIN` (without those
settings), stays open for as long as it likes, and the startup gaps with it. Meanwhile pruning stops at the oldest
startup gap, so such a transaction keeps the outbox from being pruned until it ends. The check sees other roles'
sessions only with `pg_read_all_stats`: on RDS the master user has it (through `rds_superuser`, a member of
`pg_monitor`); an install where the control plane connects as a separate role, while other roles also write to the
outbox, must grant `pg_read_all_stats` to the control plane's role, or those writers' transactions don't count.

A reservation more than 1,000 seqs below the start is still missed, as is a row in a gap above the cursor that
commits after that gap expired (10 s; that expiry does resync every stream, but its snapshots predate the commit):
"missed" meaning that environment's IAPs lack the event until their next resync or reconnect. SQLite needs none of
this: its reads wait for open transactions, and its sequence only counts committed rows.

## Waking the reader

**Postgres: `LISTEN`/`NOTIFY` with a safety read.** A statement-level trigger (`iap_events_notify`, created by
`migrate.ts` under an advisory lock) runs `pg_notify('iap_events', '')` after every `INSERT INTO iap_events`, in the
inserting transaction: Postgres delivers it after the commit, to every listening session, and drops it on rollback, so
no publisher has to remember it (ops scripts writing resync markers included). Identical notifications of one
transaction are folded into one; the payload is empty because readers always read `seq > cursor` from the table.

Each task subscribes once at start (`IapSseHub.start`, through `DbAdapter.listen`, i.e. Bun.SQL's `sql.listen`: one
dedicated connection outside the pool, reconnected with exponential backoff and subscribed again, with a callback each
time; Bun reports no drop, only the re-subscription). `start()` waits up to `listenTimeoutMs` (5 s) for the
subscription before its first read; if it isn't acknowledged by then the task starts polling and the subscription
completes in the background. The reader then reads:

- on every notification (a notification arriving during a read triggers one more read right after it, since that
  read may have started before the commit);
- when the listener (re)subscribes: anything committed while it was down is read at once;
- 5 s after the previous read *started* (`safetyPollIntervalMs`, capped at half of `stallResyncMs`; at once if that's
  already past), for notifications lost while the listener's connection was down and not yet noticed;
- every 300 ms (`pollIntervalMs`, also start to start) while the listener isn't trusted: before it first subscribes,
  after `listen` failed (retried every 30 s), and after a safety read found rows that no notification announced. The
  next notification or re-subscription goes back to the 5 s safety read. A notification racing a safety read can
  trigger this for one round, harmlessly.

Pruning runs beside the reads (one at a time, never awaited by a read, none once the hub is stopping), so a slow
`DELETE` doesn't delay delivery. It deletes rows older than the retention (1 h) but never one the hub hasn't read yet:
`DELETE … WHERE created_at < cutoff AND seq < min(cursor + 1, oldest pending gap)`, computed when it runs, so a row
committing after a read (from a transaction older than the retention) and a pending gap's row both survive until
read. Other tasks' readers aren't coordinated with: they lag by seconds, so pruning one of their unread rows would need
a transaction that stayed open longer than the retention (true before this change too).

A timer checks the time of the last successful read (the end of the cursor's initialization, then of each read) every
second (a quarter of `stallResyncMs` at most): after 30 s without one every stream resyncs, even while a read hangs.
While stalled, new streams are refused with a 503 (`{"error":"outbox_stalled"}`, logged once per stall as `[sse]
refusing new IAP streams …`): the IAP keeps the state it has and retries with backoff (0.5 s up to 5 s), and is
accepted once a read succeeds again. Snapshot-only requests (`?oneshot=1`) are still served.

So an event reaches a stream a few milliseconds after its commit (p50 5.5 ms, max 12.5 ms, measured locally; with the
300 ms poll it was 150 ms on average by arithmetic, not measured). With a listener that died unnoticed, which nothing
detects at the application level (there's no listener keepalive), an event waits at most one safety interval plus
one read (about 5 s), then 300 ms until notifications return. Ordering, gaps and late commits are unchanged:
notifications only decide *when* the same read runs.

Why Bun.SQL's `listen` (Bun 1.4.5): it is built in (no dependency in the production image), handles reconnection and
re-subscription, and keeps the listener off the pool, so a `LISTEN` session is never handed to a query or a
transaction. A `NOTIFY` in each publisher (`sql.notify` on the transaction) would have worked too, but the trigger
covers every insert path, present and future.

**SQLite** (local development, one process) has no notifications: the outbox is polled every 300 ms, as before.

## Connections per task

`PostgresAdapter` opens a pool of up to 10 connections (`max: 10`) that close after 60 s unused (`idleTimeout: 60`),
plus the listener, all with `application_name = easier-control-plane`. An idle task holds about 2–4 pooled
connections (its loops run at the same moments) and 1 listener; bursts of requests open more, up to 11 per task. A
rolling deploy briefly runs two tasks, ops one-off tasks add their own pool. The listener stays connected for good,
so on Aurora Serverless v2 it would keep the cluster from auto-pausing (irrelevant on RDS, which doesn't pause).

## Periodic queries at idle

Per control-plane task, with nothing deploying (statements per run):

| Loop | Interval | Statements | Notes |
| --- | --- | --- | --- |
| Outbox read (`sse.ts`) | on notify + 5 s (was 300 ms) | 1 (+1 while gaps are pending) | prune `DELETE` every 60 s, beside the reads |
| Lambda reconcile (`lambda-runtime.ts`) | 5 s | 2 (was 4) | "any build in flight?" stands in for stuck/building/deploying reads; function sync due |
| Container reconcile (`container-runtime.ts`) | 5 s | 2 | deploying container builds, services due; each due app's own pass (lease, reads) at its `retry_at` (30 s running, 60 s doubling to 10 min idle) |
| Stuck-wake gauge (`container-runtime.ts`) | 60 s | 1 | |
| Container sleep (`container-sleep.ts`) | 30 s | ~4 + 1 per awake container app | IAP membership checks claim one row per member per minute |
| IAP activity report (`routes/dataplane.ts`) | 60 s per IAP task | ~5–7 | data-plane token check (touch at most once a minute), first visits, one transaction |
| SSE keepalive | 15 s per stream | 0 | |
| Cost tagger / funnel email / release sweep / auth cleanup | 5 min / 15 min / 1 h / 1 h | a few | |

Measured on 2026-12-13:

- **Production, before this change** (not measured again since; Aurora Serverless v2, one control-plane task, one
  IAP, two sleeping container apps; read-only
  one-off task, 60 s of `pg_stat_user_tables` deltas; `pg_stat_statements` is preloaded but not created): 5.8
  transactions/s. `iap_events` was read 200 times a minute (about 57%), `release_builds` 104, `container_services` 38,
  `releases` 26, `apps` 25, the rest under 10. 10 pooled connections were open, all but one idle for minutes. The
  0.5–0.8 ACU and ~27% CPU are mostly Aurora's own floor: these statements are index reads of tiny tables.
- **Local** (one task as `index.ts` starts it with fake AWS, container sleep on, one IAP stream, Postgres 16 with
  `pg_stat_statements`, 60 s): before, 4.68 statements/s (71% outbox reads), 0.26 ms of execution per second, 10
  connections; after, 1.17 statements/s, 0.034 ms/s, 4 connections (3 pooled + the listener).
