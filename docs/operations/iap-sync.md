# IAP sync

How the IAPs (the data plane's identity-aware proxies, `services/iap`) learn about apps, sharing and revocations from
the control plane, and what to do when an IAP seems to serve an out-of-date view: a deleted app still answering, a
revoked person still getting in, a new share not working yet, a quarantined app still serving.

## How it works

- **The outbox.** Every change that the IAPs must know about writes its events to the `iap_events` table in the
  change's own database transaction: route changes (`route.upsert`, `route.delete`, `app.state`), ACL changes
  (`acl.upsert`), session revocations (`user.revoked`). An event can't be lost to a crash after the commit, and a
  failed outbox write rolls the change back (the API answers 500, nothing changed). Exceptions: `app.secrets` and
  `connector.upsert` are still published right after their commit (on failure the environment's IAPs are made to
  resync; a crash in between leaves the IAP's cached secrets until their 30-second cache expires or the next resync).
- **Delivery.** Every control-plane task reads new outbox rows and forwards them to the IAP streams it holds, in
  commit order, whichever task wrote them. Rows are kept for an hour. On Postgres a trigger on `iap_events` sends a
  `NOTIFY iap_events` in the inserting transaction, so it arrives when (and only if) the insert commits; each task
  keeps one extra connection that `LISTEN`s on it and reads the outbox as soon as it is notified (within milliseconds),
  plus a **safety read every 5 s** (5 s after the previous one started) for notifications lost while that connection
  was down. After a deploy each task logs `[sse] subscribed to outbox notifications` once at start. Bun doesn't report
  when the listener's connection drops; it reconnects it (with backoff), the task logs `[sse] resubscribed to outbox
  notifications` and reads the outbox at once. If a safety read finds rows nobody notified (`[sse] outbox rows arrived
  without a notification; polling every 300 ms`) the task polls every 300 ms until a notification arrives again
  (`[sse] outbox notifications arrive again; safety read every 5000 ms`). So with a listener that died unnoticed an
  event waits at most about 5 s plus one read, then 300 ms. A task that can't `LISTEN` at all (`[sse] can't listen for
  outbox notifications`) polls every 300 ms and retries every 30 s. On SQLite (local development, one process) the
  outbox is polled every 300 ms.
- **The stream.** An IAP holds one stream (`GET /v1/dataplane/environments/<env>/stream`) to one control-plane task.
  On connect it gets a **snapshot** (every live route and ACL, revoked users, connectors, the tombstones of apps
  deleted in the last 24 hours), read in one transaction (read-only `REPEATABLE READ` on Postgres), then the events.
  Events committed while the snapshot was read are replayed after it; the IAP applies them idempotently.
- **Stale events are harmless.** Each route carries `route_version` (bumped when an app's hostname changes, and when
  it is deleted or restored) and each ACL `acl_epoch` (bumped by every change of its visibility or grants). An IAP
  drops a `route.upsert` older than the route it has (or, for a deleted app, at or below its tombstone), a
  `route.delete` older than the live route, and an `acl.upsert` at or below the ACL's epoch it holds. A snapshot
  replaces everything. A route's delete, rename, state change or refresh only touches the hostname entry while it is
  still that app's (only a create, or an upsert with a newer `route_version` than the one the IAP holds, takes it:
  container-state changes and deploys don't bump the version, a rename, delete or restore does), so a late refresh of
  one app can't take the route of another that has the hostname now. Versions are per app, so they can't order two
  apps' claims of one hostname; each route also carries `host_claim` (`apps.host_claim`), the number of its claim of
  the hostname in one order across apps, set whenever an app takes its hostname (a create, a rename, a restore, an
  app-domain move, a released name). A name can only be claimed after its previous holder's move committed, so a later
  claim always has a higher number, and of two apps' entries for one hostname the IAP keeps the higher claim: an older
  claim delivered after a newer one (if delivery were ever out of commit order) can't take the name and leave it empty
  after the newer holder moves away (#67). Without claim numbers (an older control plane) the IAP decides as before. A
  rename or app-domain move done by an older control-plane task during a rolling deploy keeps the app's previous, lower
  number until its next claim; that only matters if delivery is also out of order, and the deploy resyncs the IAPs. The
  ACL is published before the route, so a restored route never meets an older ACL. Details: [App domain](app-domain.md)
  (stale route and ACL events).
- **A deleted app's name goes to a new app.** Routes, tombstones, ACLs and sign-in cookies are per app id; only the
  hostname index is by name. When an owner creates (or renames to) the name of one of their deleted apps, the deleted
  row moves to `released--<short id>-<id>` (slug and hostname, at most 41 characters, in the same transaction, under the
  owner's account lock and the app domains' locks; audited as `app.name.released` with the requester's actor type,
  route version unchanged) and a new app, with a new id, takes the name. `slugify` never makes that shape, so nobody
  can ask for it. The delete's `route.delete` was published first, so an IAP applies it, then the new route; a late
  event of the old app is at or below its tombstone. Some deleted apps keep their name:
  - Another owner's (the create answers 403 `app_slug_taken_or_forbidden`, whoever else has a grant on it).
  - One an operator holds (`operator_quarantined`: a reported app, a suspended account's), a content scan flagged
    and nobody cleared, or an abuse report against it is still open, so deleting an app under review never hands its
    URL to a fresh, unheld app (409 `name_held_for_review`, for a create and a rename). Only the app's owner is told
    why: a rename by anyone else (an editor of the app being renamed) gets the plain 409 `slug_in_use`. The name stays
    held until an operator releases it (see [Abuse and safety](abuse.md#a-deleted-apps-held-name)).
  - A PR preview its PR's close deleted (a reopened PR restores it; 409 `name_held_by_deleted_app`). One its owner
    deleted by hand is never restored by a claim, so its name is free.
- **When unsure, resync.** Whenever a control-plane task can't be sure a stream saw every event in order, it closes the
  stream (`[sse] resyncing …`) and the IAP reconnects (after 0.5 s, backing off to 5 s) and loads a fresh snapshot:
  an outbox row that committed after a newer one was delivered (`an older event committed late`), a missing row that
  never showed up (`outbox gap(s) expired`), too many missing rows (`too many outbox gaps`), a poller that couldn't
  read for 30 s (`outbox poller stalled`), a publish that failed (`lost …`), a data-plane token revoked, the app domain
  moved, or the control-plane task stopping (a deploy). While a task's reader stays stalled it refuses new streams with
  a 503 (`[sse] refusing new IAP streams (first: env …): no successful outbox read for N s`, logged once per stall and
  naming only the first environment refused; every environment's streams are refused). The IAP logs `unexpected
  status 503`, keeps the state it has and retries with backoff (behind the load balancer it may reach another task)
  until that task reads again. An IAP that never had a snapshot stays unhealthy meanwhile. See
  [The outbox reader is stalled](#the-outbox-reader-is-stalled).
- **No periodic full resync.** Nothing reloads a snapshot on a timer: a healthy stream stays open indefinitely (a
  keepalive every 15 s; an IAP that hears nothing, not even a keepalive, for 45 s closes the stream and reconnects, so
  a connection that died without closing is replaced within a minute) and the IAP's view is only rebuilt when it
  (re)connects. That happens on the cases above, on
  network drops, on IAP or control-plane restarts and deploys, and when an IAP's activity report is refused as not
  registered (the IAP reconnects to register again).

## What publishes what

| Change | Events, in its transaction |
| --- | --- |
| App created (`POST /v1/apps`) | `acl.upsert`, `route.upsert`. Repeating the create of an existing slug publishes nothing any more. |
| Deploy, rollback, Lambda or container activation | `acl.upsert` (deploys and rollbacks), `route.upsert`, `app.secrets`. A deploy is the way to republish an app's route and ACL. |
| Sharing change, approved request, previews following their parent | `acl.upsert` per app changed. |
| Rename | `route.upsert` (new hostname, new route version). |
| Quarantine, resume | `app.state`. |
| Delete (API), PR preview close / retire / undone claim | `route.delete` with the tombstone's route version. |
| PR preview claim (created, or restored by a reopen) | `acl.upsert`, `route.upsert`: it is live (in snapshots, serving its last release) from that commit, so streams get it too. |
| Smoke account at control-plane start | The smoke app's creation and public sharing with its `acl.upsert` and `route.upsert`; republished (read under the app's row lock) at each start until it is deployed. |
| Container state changes (asleep, waking, running, failed …) | `route.upsert`. |

## When the control plane is unreachable

An IAP serves from the last state its stream delivered. It records the time of the last **contact**: a snapshot, an
event or a keepalive, but only on a stream whose snapshot was **applied**: a stream that connects and sends keepalives
without a snapshot taking effect (one that fails to parse, one longer than the IAP's 32 MiB line limit) is not contact,
so reconnecting in a loop can't make old state look fresh. A snapshot over the limit is logged
(`a line from the control plane is longer than 32 MiB`) and the IAP goes stale after its deadline. If that is older than **10 minutes** (`EASIER_SYNC_STALE_AFTER` on the IAP, a Go duration such as
`15m`; a negative value turns the deadline off) the IAP is **stale**:

- Apps that aren't public (restricted, shared, org), and their webhooks and crons, answer **503** with a short
  "Temporarily unavailable" page (`Retry-After: 30`, `X-Easier-Undelivered: 1`). The IAP can no longer know who has been
  revoked, what was shared or unshared, or what was deleted or quarantined, so it stops vouching for it.
- **Public apps keep serving, as anonymous.** Who may open them doesn't depend on that state, and a control-plane
  outage shouldn't take every public site down with it. But who holds which role does, and so does who has been
  revoked: while stale the IAP reads no session at all for a public app, so every visitor is `anonymous` (no
  `X-Easier-User-*` headers, no assertion, role `public`), and a user revoked during the outage can't keep their role.
  The price: a signed-in user sees the signed-out view until the IAP hears from the control plane again, and a public
  app that was deleted or paused during the outage keeps answering until then.
- `/healthz` **stays 200**. Failing it would only make ECS replace a healthy task, and the new task would have no state
  at all (it would serve nothing, public apps included). The body says what is going on:
  `{"ok":true,"service":"easier-iap","sync":{"stale":true,"last_contact_seconds_ago":742,"stale_after_seconds":600}}`.
  Alert on `sync.stale`, or on the log lines below, not on the health check.
- The IAP logs `[iap] STALE: no contact from the control plane for … failing closed for apps that aren't public (503)`
  once when it enters the state, and `[iap] sync recovered: …` once when it leaves it. It leaves it by itself, as soon
  as the next snapshot, event or keepalive arrives.

Before its first snapshot an IAP isn't stale, it is unready (`/healthz` is 503, as before). Without a control plane
(`CONTROL_PLANE_URL=none`) nothing is ever stale.

## Signs of an out-of-date IAP

- The API shows one thing and the app behaves otherwise: `GET /v1/apps/<id>/shares` lists the person (or `org` /
  `public`) but they get "Request access", or the reverse; the app is deleted or quarantined in the API but still
  serves; a renamed app answers only on its old hostname.
- With several IAP tasks it happens only some of the time: the ALB spreads requests over them, each with its own
  stream, possibly to different control-plane tasks, so one stale IAP looks like an intermittent problem. `hosted-dev`
  runs four IAP tasks (`IapTaskCount`), so a stale one shows up on about a quarter of the requests.

## What to check

1. **The control plane's log** (`/easier/hosted-dev/control-plane`): `[sse] resyncing N IAP stream(s): <reason>` (the
   reason says why), `[sse] failed to publish …`, `[sse] outbox poll failed` and `[sse] refusing new IAP streams …`
   (database trouble), `[sse] … without a notification` and `[sse] can't listen …` (notifications don't arrive: events
   come every 300 ms by polling meanwhile, still in order), `[dataplane] refused the stream of …` (an IAP task the
   control plane doesn't accept). `an older event committed late` within seconds of a task's start is normal: a
   transaction writing events while the task started committed after its streams' snapshots, so those streams
   resynced (see [the outbox design](../design/iap-outbox.md#the-outbox)).

   ```sh
   aws logs filter-log-events --profile private --region eu-west-1 --log-group-name /easier/hosted-dev/control-plane \
     --start-time $(( ($(date +%s) - 3600) * 1000 )) --filter-pattern '"[sse]"' --query 'events[].message' --output text
   ```

2. **Each IAP task's log** (`/easier/hosted-dev/iap`): `[iap-sse] connected to …` at each (re)connect (each comes with
   a fresh snapshot), `[iap-sse] stream disconnected (…), reconnecting in …` and `unexpected status 401/403 …` (the
   data-plane token or the task was refused: see [Data-plane tokens](dataplane-tokens.md)), `[iap-sse] failed to apply
   event …`, `no data (not even a keepalive) from the control plane for 45s` (the stream went quiet and was replaced),
   `[iap] STALE` / `[iap] sync recovered` (see above). A task whose last `connected to` is older than the change, with no disconnect since, holds a live stream
   and should have received it. `unexpected status 503` means a control-plane task refused the stream because its
   outbox reader is stalled: search the control plane's log for `refusing new IAP streams`.

   ```sh
   aws logs filter-log-events --profile private --region eu-west-1 --log-group-name /easier/hosted-dev/iap \
     --start-time $(( ($(date +%s) - 3600) * 1000 )) --filter-pattern '"[iap-sse]"' \
     --query 'events[].[logStreamName,message]' --output text
   ```

3. **The API's view** of the app (`GET /v1/apps/<id>/status`, `GET /v1/apps/<id>/shares`, its `acl_epoch`): what
   the IAPs should converge to. There is no endpoint that shows what an IAP holds: the only probe is a request through
   it (as the affected person, or with `curl` against the app's URL); with several IAP tasks, repeat it a few times, since
   the load balancer spreads requests across them.

## Remedies, in order

1. **Wait a few seconds.** Events arrive within about a second; a resync reconnects within 0.5–5 s.
2. **Roll the IAP service:** every task starts over with a fresh snapshot. This replaces all of the service's tasks,
   not just a stale one; new tasks start beside the old ones (minimum healthy 100%), which stop once the new ones are
   healthy.

   ```sh
   aws ecs update-service --profile private --region eu-west-1 --cluster easier-hosted-dev \
     --service easier-hosted-dev-iap --force-new-deployment
   ```

   A new task reports healthy (`/healthz`) only after its first snapshot, so the rollout never puts an IAP that has
   no routes in service; a refused data-plane token makes the deployment fail its health checks instead.
3. **Look at the control plane** if a fresh snapshot is also wrong (the database itself says so: fix the data, the
   events follow), or if new events stop arriving everywhere: its `[sse]` lines, its database, the outbox:

   ```sql
   SELECT seq, env_id, created_at, left(event_json, 120) FROM iap_events ORDER BY seq DESC LIMIT 20;
   ```

   Rows are deleted an hour after they were written; a change with no row here was not committed (or published
   nothing: see the table above). If rows older than an hour pile up, look for a session in `pg_stat_activity` that
   has been `idle in transaction` (or in one transaction) since before the last control-plane start: until it ends,
   the start's outbox gaps stay tracked and pruning waits ([design](../design/iap-outbox.md)). To push an app's route and ACL again, deploy it (or roll back to its live release).

There is no operator command that makes the control plane resync the IAPs: a resync happens only on a reconnect, a
data-plane token revoke, an app domain move or a control-plane restart. Rolling the IAP service (remedy 2) is the way
to force one.

## The outbox reader is stalled

The control plane logs `[sse] outbox poller stalled` (every open stream is resynced once) and `[sse] refusing new IAP
streams …`; IAPs log `unexpected status 503` and keep serving what they hold. It clears by itself on the task's next
successful read. A read can't hang for long: every query of the pool is cancelled after 60 s (`statement_timeout`,
see [the database's timeouts](database.md#timeouts)), which the log shows as `[sse] outbox poll failed: … canceling
statement due to statement timeout`, and the next read follows.

**The task replaces itself** if the stall lasts while the database is fine. While the reader is stalled, each health
check reads the outbox's newest row on a fresh connection outside the task's pool (2 s to connect and answer, then
closed), so a stuck pool can't hide a working database, and a lock on the outbox that blocks every reader counts
against the database. A probe's answer stands for 5 s (`PROBE_REUSE_MS`): `/healthz` is public, so checks in a row
share one connection rather than opening one each.

- The probe answers and the reader is still stalled when it returns, on every check for 3 minutes (about 3.5 minutes
  after the reader's last good read): the task is broken. `/healthz` answers `503 {"error":"outbox_reader_stalled",
  …}` and the log says `[health] outbox reader stalled while the database answers a fresh connection (for N s):
  unhealthy`. After two failed checks 15 s apart (the target group's default `UnhealthyThresholdCount`) the load
  balancer marks the task unhealthy and ECS replaces it: the service's events say `(service easier-hosted-dev-cp)
  (task <id>) (port 4000) is unhealthy in (target-group …) due to (reason Health checks failed with these codes:
  [503])`, then `has stopped 1 running tasks: (task <id>)`, and `aws elbv2 describe-target-health` shows
  `Target.ResponseCodeMismatch` meanwhile. The API keeps answering: ECS starts the replacement before stopping the old
  task (`CpService` sets `MaximumPercent` 200 and `MinimumHealthyPercent` 100), and the load balancer keeps routing to
  a sole unhealthy target; the IAP streams reconnect.
- The probe can't connect, fails or doesn't answer in time: the database is the problem (an outage, a lock on
  `iap_events`). `/healthz` stays 200 and the log says `[health] outbox reader stalled, but the database doesn't
  answer a fresh connection (<why>): healthy`, since replacing tasks wouldn't help and would only loop. The 3 minutes
  start over at the probe's next answer, so a task isn't replaced the moment a long outage ends.

Health checks while the reader isn't stalled never query the database.

If it doesn't clear within a minute or two:

1. **The database.** Look for `[sse] outbox poll failed` in the control plane's log (its error says why) and at the
   database's health: connections, CPU (on a burstable instance, its CPU credit balance) and storage in the RDS
   console or CloudWatch.
2. **One task or all.** With several control-plane tasks, a stall on only one points at that task, which replaces
   itself after the 3 minutes above if the database answers its probe. To replace it sooner, or if it doesn't (its
   probe fails too while other tasks read fine), do it by hand as in
   [A task polls every 300 ms instead of listening](#a-task-polls-every-300-ms-instead-of-listening), step 3. With one
   task (`hosted-dev`), roll the service the same way.
3. **What users see meanwhile.** Apps keep serving from the IAPs' last state, but changes (sharing, deletes, new
   deploys' routes) don't reach them, and an IAP task that starts during the stall stays unhealthy, so an IAP deploy
   then fails its health checks and rolls back while the old tasks keep serving.

## A task polls every 300 ms instead of listening

Its log says `[sse] outbox rows arrived without a notification` or `[sse] can't listen for outbox notifications`, with
no `[sse] outbox notifications arrive again` or `resubscribed` since. Events still arrive, in order, within 300 ms;
the cost is database load. The queries below run as one-off tasks with the `ops` helper from
[Data-plane tokens](dataplane-tokens.md); their values are passed as parameters, so they paste as they are.

1. **The trigger exists and is enabled** (`tgenabled` is `O`; `D` is disabled, and no row means it is missing: the
   next control-plane start creates it again, `ALTER TABLE iap_events ENABLE TRIGGER iap_events_notify` re-enables it):

   ```bash
   ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = ${"iap_events"}::regclass AND tgname = ${"iap_events_notify"}`); process.exit(0)'
   ```

2. **Each task has one listener.** `client_addr` is the task's private IP:

   ```bash
   ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT pid, client_addr, backend_start, state FROM pg_stat_activity WHERE application_name = ${"easier-control-plane"} AND query ILIKE ${"LISTEN%"}`); process.exit(0)'
   ```

   ```sh
   aws ecs describe-tasks --profile private --region eu-west-1 --cluster easier-hosted-dev \
     --tasks $(aws ecs list-tasks --profile private --region eu-west-1 --cluster easier-hosted-dev \
       --service-name easier-hosted-dev-cp --query 'taskArns' --output text) \
     --query 'tasks[].[taskArn, attachments[0].details[?name==`privateIPv4Address`].value | [0]]' --output text
   ```

3. **A task without a listener:** replace it. With several control-plane tasks stop that one
   (`aws ecs stop-task --cluster easier-hosted-dev --task <id> --reason "outbox listener gone"`: the service starts
   another, its IAP streams reconnect elsewhere and resync); with one, roll the service so the new task starts first
   (`aws ecs update-service --cluster easier-hosted-dev --service easier-hosted-dev-cp --force-new-deployment`).

There is no log line per notification, so a `SELECT pg_notify('iap_events', '')` probe shows nothing; the listener
query above is the check.
