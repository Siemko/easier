# 4b — SQLite apps on ECS Fargate with EFS (design, rev 7, approved)

Status: **4b.1 shipped** (cp-v0.1.24, live for everyone). §6 rev 7 (4b.2, sleep and wake) is approved, with the
final review notes folded in. The cold-start part is live (cp-v0.1.26), as is rollout step 1 (shadow, cp-v0.1.29);
steps 2–4 are implemented (§6.11 "As built"), and `ContainerSleep=enabled` is flipped separately.
§§1–5 and §7–§12 still describe 4b.1 as approved in rev 4; the code and README are authoritative where review rounds
changed details (e.g. the two-step start, §6.1).

Server releases that use SQLite (today 422 `persistent_storage_unavailable` in lambda mode) run as one ECS Fargate
task per app, with the app's data on EFS. Static → S3 and stateless → Lambda are unchanged.

**User decisions** (final):
- tasks run in public subnets with a public IP, with ingress only from the IAP;
- one cold start of downtime on deploy, rollback and config change is acceptable;
- the idle sleep window is 60 minutes [4b.2]; crons wake the app; owners can mark an app always on; full caps answer
  409 at once (no queue);
- caps: 25 per environment, 3 per owner.

**Phases**:
- **4b.1 — always on.** `desiredCount = 1` while the app is active; capacity reserved before the first boot and on
  resume; an "updating" / "restarting" 503 page while the app is down. Shippable on its own.
- **4b.2 — sleep and wake** (§6, rev 7): faster starts first; then sleep after 60 minutes idle (10 after an op-only
  start), wake on request; caps count awake apps; owners can keep an app always on.

**Reused from 4a** (only where the semantics match):
- the deploy request (202) and the `release_builds` state machine;
- the CodeBuild builder and shim-wrapped images in `apps`;
- `lambdaEnvironment` (the 4 KB rule), `redactSecrets`, `publishAppChangeInTx` (outbox);
- the lease and backoff pattern, the editor-only redacted log tail, the allowlist rule.

**New**: a convergent ECS reconciler, a target-checking proxy sidecar, a writer lock in the shim.

## 0. Facts (read-only discovery and code)

- **Network**: one VPC `10.42.0.0/16`. CP and IAP tasks run in the public subnets with public IPs; the private subnets
  have no NAT and only the S3 gateway endpoint.
- **Existing data-plane resources**:
  - encrypted EFS `fs-08c2f657f3b878cfe` (elastic throughput, no backup policy, mount targets in the private subnets);
  - `EfsSecurityGroup` (2049 from `AppComputeSecurityGroup` and the IAP SG);
  - `AppComputeSecurityGroup` (8080 from the IAP SG);
  - cluster `easier-hosted-dev`.
- **Quotas**: Fargate on-demand 64 vCPU; 10,000 access points per file system.
- **The IAP doesn't use EFS in production (verified).** In S3 mode, static releases and control documents come from S3
  (`handler.go:749`, `main.go:87-92`), and the local runtime (the only `StorageDir` user) is refused outside dev mode
  (`main.go:60`). EFS shows the IAP's connection but no writes. → phase A.
- **IAM** (Service Authorization Reference):

  | Action | Resource | Condition keys |
  | --- | --- | --- |
  | `ecs:RegisterTaskDefinition` | `task-definition` | `aws:RequestTag`, `ecs:task-cpu`, `ecs:task-memory`, `ecs:privileged` |
  | `ecs:CreateService` / `UpdateService` | `service` | `ecs:cluster`, `ecs:task-definition`, `ecs:task-cpu`, `ecs:task-memory`, `ecs:enable-execute-command`, `ecs:subnet`, `ecs:auto-assign-public-ip` |
  | `ecs:StopTask`, `ecs:DescribeTasks` | `task` | `ecs:cluster`, resource tags |
  | `ecs:ListTasks` | container-instance (so `*`) | `ecs:cluster` |
  | `ecs:DescribeTaskDefinition` | none | — |

  Cloud Map `CreateService` needs only `servicediscovery:CreateService`; Route 53 permissions are needed only to
  create the namespace (CloudFormation).

## 1. Routing, authenticated per request

**DNS (Cloud Map)**:
- Private DNS namespace `easier-<env>.internal`, SOA TTL (negative caching) 5 s.
- Per-app service `app-<short_id>`: A records, TTL 10 s, `HealthCheckCustomConfig`.

**Ports**:
- The app keeps **PORT=8080**: generated images, user Dockerfiles and 4a all assume it.
- The proxy sidecar listens on **8088** and forwards to `127.0.0.1:8080`.
- `AppComputeSecurityGroup` ingress from the IAP SG moves from 8080 to **8088**, so nothing outside the task can reach
  the app's own port.

**`route.upsert`** (for `runtime_tier = "container"`) carries:
- `container_host`: `app-<short_id>.easier-<env>.internal:8088`;
- `container_state`: `running | updating | restarting | failed`;
- `serving_token`: **per task definition**. It is a random token generated for each `RegisterTaskDefinition`, persisted
  next to that ARN (`container_task_defs`, §3) *before* registering, and baked into the sidecar's environment. The route
  always advertises the token stored with the ARN actually serving.

**Proxy sidecar** (`runtime-shim proxy`, a separate essential container from the runtime-shim image):
- Gets `EASIER_APP_ID` and `EASIER_SERVING_TOKEN` from the environment and expects `X-Easier-Target: <app_id>.<token>`.
- **Wrong app** → a 421 generated by the sidecar, without forwarding.
- **Same app, different token** → a 503 generated by the sidecar ("updating", `Retry-After: 1`) until the route
  catches up.
- **Fails closed**: a missing or malformed header gets 421.
- **Marker header**: only the two **pre-forward rejections** (wrong app 421, stale token 503) carry
  `X-Easier-Sidecar: mismatch`. Errors the sidecar generates after forwarding (502/504: app refused, reset or timed out)
  never carry it, because the request may have reached the app. The sidecar strips any `X-Easier-Sidecar` header from
  the app's responses, so the app can't forge it.
- **Forwarding**: strips `X-Easier-Target`; streams WebSockets and SSE (upgrade passthrough, flush per write) with no
  idle timeout.
- `/__easier/proxy-health` is answered only from loopback.
- Because the token makes a stale task visible, a stale ECS write (an old task definition running) is also visible: it
  gets 503, not traffic.

**App container hardening**:
- `dependsOn: proxy HEALTHY`;
- `linuxParameters.capabilities.drop: ["NET_RAW"]` (no raw sockets / ARP games in the shared task network
  namespace);
- not privileged;
- no shared PID namespace, so the app can't signal the sidecar;
- if the sidecar exits, the essential flag stops the task.

**IAP (`internal/proxy/container.go`)**:
- One `http.Transport` per app, 2 s dial timeout.
- It sets `X-Easier-Target` after authentication (same identity headers as Lambda).
- **Retry**: exactly once, after evicting idle connections and re-resolving, and only when **both** hold:
  - the response carries the pre-forward marker **or** the dial failed;
  - the method is `GET`, `HEAD` or `OPTIONS`. An empty-body `POST` can still mutate, so it isn't retried. No body
    buffering.

  Otherwise: 503 + `Retry-After: 1`.
- A request that may have been delivered is never replayed (502).
- **Go's own transport retries**: Go re-sends automatically when nothing was written (safe), or on a *reused*
  connection when it judges the request replayable. That covers `GET`/`HEAD`/`OPTIONS`/`TRACE`, and also *any* method
  carrying an `Idempotency-Key` or `X-Idempotency-Key` header.

  To keep the contract without stripping headers apps rely on, a small `RoundTripper` sends every request that is not
  `GET`/`HEAD`/`OPTIONS` over a second per-app transport with keep-alives disabled. A fresh connection is never
  "reused", so Go never re-sends after writing. `TRACE` is refused by the IAP.

  Tests: a `POST` with `Idempotency-Key`, and a plain `POST`, are each delivered at most once when the upstream closes
  the connection after reading the request.
- **Draining**: the app's `stopTimeout` is 30 s. ECS stops the dependent first (app, then sidecar) and removes the
  task from Cloud Map when stopping starts. Requests in flight when the app exits get 502.

**Pages served by the IAP**:

| Route state / event | Response |
| --- | --- |
| `updating` | 503, `Retry-After: 30`; HTML: an auto-refreshing "Updating <app>" page |
| `restarting` | 503, `Retry-After: 5`; HTML: a page refreshing every 5 s |
| `failed` | 503 "<app> is unavailable" |
| Route says `running` but every dial fails or times out | the `restarting` response (typically ECS replacing a crashed task); the reconciler sets the real state on its next pass |

## 2. One writer at a time

**Primary guarantee: orchestration.** Every task-definition change and every start after a stop goes through
*stop → confirmed STOPPED → start* (§3). We don't rely on `minimumHealthyPercent 0 / maximumPercent 100`, because ECS
counts RUNNING and PENDING tasks, not STOPPING ones. The service is created with deployment min 0% / max 100%, the
circuit breaker enabled without automatic rollback, and Exec disabled.

**"Confirmed STOPPED"** means all of:
- `ListTasks(serviceName, desiredStatus=RUNNING)` *and* `ListTasks(serviceName, desiredStatus=STOPPED)`, both
  paginated, then `DescribeTasks`: every task's `lastStatus = STOPPED` (a STOPPING task is not stopped);
- `DescribeServices`: `runningCount = 0` and `pendingCount = 0`.

Stopping has a 5-minute deadline; after it, `StopTask` the stragglers and keep waiting. A FakeEcs test case covers
"STOPPING is not STOPPED".

**Defence in depth: the writer lock** (shim 0.2.0, the app's parent process in the app container):
- Before starting the app, the shim takes an exclusive `fcntl` lock on `/data/.easier/writer.lock` (on the data
  access point).
- **Acquire timeout**: `EASIER_WRITER_LOCK_TIMEOUT`, default 120 s; then exit non-zero.
- **Release**: on process exit, or by the NFSv4 server when the client's lease expires.
- **Heartbeat**: every 10 s, write + `fsync` of the lock file.
- **Watchdog**: a timer independent of the heartbeat write. EFS is mounted `hard`, so `fsync` can block forever. If no
  heartbeat has completed within `EASIER_WRITER_LOCK_STALL` (default **30 s**), the watchdog SIGKILLs the app's whole
  process group; the shim also exits on EIO/ENOLCK.
- **The trade-off**: a lower threshold narrows the window in which a partitioned old task could still write, but kills
  healthy apps during EFS latency spikes. A higher one does the reverse, and must stay well below the NFSv4 lease
  (~90 s). The canary measures false positives under a burst of large `fsync`s; if the watchdog fires falsely, the
  default is raised before GA.
- **Lock file format**: versioned, `{"v":1,"task":…,"hb":…}`. Readers ignore unknown fields and versions. Rollbacks
  re-register with the shim version recorded on the release's build (§3), so shims of different versions can meet on
  one lock.
- The container health check `startPeriod` is 180 s.

**What remains, stated plainly**:
- Orchestration is the guarantee; the lock is defence in depth for *cooperating* apps. App code runs as the same uid
  and can delete the lock file, and an advisory lock doesn't stop writes.
- ECS-managed replacements (failed health checks, Fargate retirement) aren't sequenced by the CP and can overlap a
  stopping task; **the lock is the only guard there**.
- After a network partition, safety relies on the NFSv4 server revoking the old client's state at lease expiry, while
  the old task's watchdog kills its app after 30 s without a completed heartbeat.

**SQLite**:
- The rollback journal (SQLite's default) is the supported configuration.
- **WAL is unsupported in 4b.1**: the canary investigates it, and the result goes into the docs.
- **Migrations must be backward-compatible** (expand/contract): a failed deploy or a rollback runs the CP's active
  release against a possibly newer schema.

## 3. Convergent ECS reconciler

ECS has no revision preconditions, so desired state lives in the database and is written *before* any ECS call. Every
pass compares it with ECS and corrects drift, so a stale writer's change is overwritten. The serving token makes such
drift visible to the IAP in the meantime.

**Table `container_services`** (one row per app; a parallel table, see below):
- desired state:
  - `target_task_def_id` (→ `container_task_defs`), `target_release_id`, `target_env_gen`, `desired_count` (0/1);
  - `op_gen`, `op_kind` (`deploy <release_id> | restore | config | rollback | resume | stop`), `phase`;
  - `phase_started_at`, `deployment_attempt`, `force_new_deployment`;
- the **next op** (`next_op_kind`, `next_release_id`, `next_env_gen`): queued while an op runs, latest wins (below);
- what is serving: `serving_task_def_id` (its token is what the route advertises), `serving_release_id`,
  `applied_op_gen`, `synced_env_gen`, `env_gen`;
- resources: `access_point_id`, `service_arn`;
- `state` (what the route advertises), `capacity_reserved`;
- leases and errors: `lease_owner`, `lease_until`, `attempts`, `retry_at`, `last_error`, `diagnostics_json`
  (raw `stoppedReason`, `stopCode`, exit codes, last service events), `log_tail`;
- `maintenance_hold`.

**Table `container_task_defs`** (one row per registered revision): `id`, `app_id`, `release_id`, `env_gen`,
`shim_version`, `token`, `arn` (null until registered), `created_at`.
- The row, with its fresh random token, is inserted **before** `RegisterTaskDefinition`, and the ARN is written right
  after.
- A crash in between leaves a row without an ARN; the next pass registers again with the *same* token. The content is
  identical, so an extra revision is harmless.
- Every revision (deploy, config change, rollback, restore) gets its own row and token.

**Why a parallel table.** The lease columns match `lambda_functions`, nothing else does: a Lambda version is immutable
and swapped in one transaction, while an ECS service is mutable and converged over several passes. The lease fence in
`store/builds.ts` (`markFailed`) is generalised to refuse while a live lease is held by someone else in either table.

**Rollout steps** (under the app's lease; fence before each write):
1. **Ensure** the task role, the access point (wait until `available`), the Cloud Map service, and the ECS service
   (created with desired 0).
2. **Register** a revision for (release, current env): insert the `container_task_defs` row with a fresh token, call
   `RegisterTaskDefinition`, and persist the ARN.
   - The image is the build's `image_uri`; the sidecar is the runtime shim at the build's `shim_version`; the
     sidecar's environment holds the token.
   - Skipped on resume when the target row already has an ARN.
3. **Write desired state**: target, `op_gen++`, `phase = stopping`, `state = updating`, plus the outbox `route.upsert`
   (one transaction).

**One op at a time.** Ops arriving mid-op (a deploy, config change, rollback, resume, or maintenance hold) don't
interrupt it. They are recorded as the *next* op (latest wins) and applied when the current op reaches `steady`,
`failed` or `idle`. Only `stop` (quarantine, delete, leaving the container tier) pre-empts: it replaces the target at
once with `op_gen++` and `desired_count = 0`. A maintenance hold is queued and applied as a `stop` once the current op
settles.

**Transition table** (evaluated on every pass; "ECS" = DescribeServices + ListTasks/DescribeTasks):

| Phase | Observation | Action → next phase |
| --- | --- | --- |
| `stopping` | ECS desired > 0 | `UpdateService(desiredCount=0)`; stay |
| `stopping` | confirmed STOPPED | → `starting` (or → `idle` when `desired_count = 0`) |
| `stopping` | 5 min elapsed, tasks not STOPPED | `StopTask` each straggler; stay; `last_error` after 10 min |
| `starting` | ECS task def / desired differ from target | `UpdateService(taskDefinition, desiredCount=1)`; stay |
| `starting` | matches, and `force_new_deployment` | `UpdateService(…, forceNewDeployment=true)`; clear the flag; stay |
| `starting` | one task RUNNING + HEALTHY, `rolloutState = COMPLETED`, task def = target | completion transaction → `steady` |
| `starting` | `CannotPullContainerError` or `ResourceInitializationError` in a stopped task | **fail now** |
| `starting` | second task of this deployment stopped with a *failure* stop: `stopCode = TaskFailedToStart`, or `EssentialContainerExited` with a non-zero exit (stops the CP or the scheduler initiated don't count) | **fail now** |
| `starting` | `rolloutState = FAILED` | **fail now** (never treated as a concurrent change) |
| `starting` | 10 min since entering `starting` | **fail** (hard ceiling) |
| `steady` | ECS task def / desired ≠ target, or the running task's task def isn't the serving revision's ARN (drift) | `state = restarting`, → `stopping` (stop → confirmed STOPPED → start; the target is unchanged, so this re-applies the same revision and token) |
| `steady` | the running task disappeared (ECS replacing a crash) | `state = restarting` until a healthy task is back; if none within 10 min → `failed` |
| `failed` | backoff elapsed (10 s … 10 min) | `force_new_deployment = true`, → `stopping` |
| `steady` / `failed` / `idle` | a next op is queued | apply it (new target, `op_gen++`) → `stopping` |
| `idle` (confirmed STOPPED, desired 0) | capacity still reserved | release it (§4), except while `maintenance_hold` |

**Completion transaction** (as 4a's activation, conditional on the lease, on `op_gen`, and on the running task's task
definition being the target revision's ARN): set `serving_task_def_id`, `serving_release_id`, `state = running`,
`applied_op_gen`; then, per op:
- **deploy**: build `deploying → succeeded`, `markActive`, `recordActivated`;
- **config**: `synced_env_gen`;
- outbox `route.upsert` / `acl.upsert` / `app.secrets`.

**Failure** (diagnostics stored raw: `stoppedReason`, `stopCode`, exit codes, last 5 service events, redacted log tail;
friendly classification later):
- **deploy** → the build fails with a fixed message, and the target becomes the active release (`restore`), or
  desired 0 and `state = failed` for a first release.
- **restore / config** → `state = failed` with backoff. A failed config change goes back to the last good release with
  a fresh revision and stays unsynced.

**Crash and supersession**:
- The next lease holder resumes from the row.
- A deploy op whose build is no longer deploying → `restore` the active release.
- A queued op (applied after the current one settles) or a pre-empting `stop` bumps `op_gen`, so an older op's
  completion transaction fails.

**Rollback and restore register a fresh revision** from the release's `image_uri` with the *current* environment. That
avoids stale or revoked secrets, and costs one cold start instead of two (no separate config sync afterwards).
- Refused with "release has no image; redeploy it" when the build has no `image_uri`.
- Refused with "built with an older runtime shim; redeploy to rebuild" when the build's `shim_version` is below 0.2.0.
- Refused across Lambda ↔ ECS (409).

**Leaving the container tier.** Activating a static release of a container app (a static deploy, or a rollback to a
static release) queues a `stop` op: desired 0, capacity released once confirmed STOPPED. A rollback from static back
to a container release is a `rollback` op that reserves capacity first (§4).

In `dataplane.ts` the route emits `lambda_arn` only for `runtime_tier === "serverless"` (today it's anything not
static, line 28) and the container fields only for `"container"`.

**Quarantine / delete / hold**: `stop` op (desired 0). **Resume**: a `resume` op (reserve capacity, fresh revision,
start).

**Status API**: `runtime: {kind: "container", state, last_error, diagnostics, log_tail (editors only),
serving_release}`. Failed-deploy wording: "Deploy of release #N failed. Restored release #M; the app was unavailable
from t1 to t2".

## 4. Capacity (4b.1)

- Caps: 25 active container apps per environment and 3 per owner (every active container app is awake in 4b.1).
- **Reservation**: atomic and *before* booting, at first deploy and on resume. A transaction locks the environment's
  `runtime_capacity` row (an UPDATE, serializing on Postgres and SQLite), counts rows with `capacity_reserved = 1`
  (including pending first deployments and resumes), and sets the flag; otherwise 409 `container_capacity_reached`.
- **Release**: on **any settle at desired 0 after confirmed STOPPED**: quarantine, delete, leaving the container tier,
  or a failed first deploy. Never on the intent alone, because a task still stopping still costs and still counts.
- **Exception**: during `maintenance_hold` the slot is kept, so an app restored by an operator can always start again.

## 5. Storage and EFS isolation

**Data access point** per app (tagged `easier-app-id`):
- root `/app-data/<app_id>` (uid/gid 1000, mode 0750, POSIX user forced to 1000:1000);
- mounted at `/data` with TLS and IAM authorization;
- app environment adds `EASIER_DATA_DIR=/data`, `EASIER_DB_PATH=/data/app.db`,
  `EASIER_WRITER_LOCK=/data/.easier/writer.lock`. `PORT` stays 8080.

**Phase A — the IAP leaves EFS**: remove the IAP's EFS volume and mount, set `EASIER_STORAGE_DIR=/tmp/easier`, drop
the IAP SG's 2049 ingress. Canary: the IAP runs without `/data`, and the EFS `ClientConnections` metric drops to 0.

**Phase B — file-system policy** (deployed in plan step 3, *before any app task exists*, gated on phase A showing no
IAP connection):
- Deny all `elasticfilesystem:Client*` when `elasticfilesystem:AccessPointArn` is null.
- Deny non-TLS.
- No Allow statement. Each app task role allows `ClientMount` and `ClientWrite` with `elasticfilesystem:AccessPointArn`
  equal to its own access point; `ClientRootAccess` is never granted to apps.

**Backups**:
- `BackupPolicy: ENABLED` (daily, 35 days).
- A live SQLite copy is best-effort, crash-consistent at best.
- The restore drill must prove that AWS Backup restore works under phase B. If it is blocked, either add a narrow Allow
  for the AWS Backup service role, or restore into a new file system and copy.

**Restore runbook**:
1. Set `maintenance_hold` with the guarded operator script (`scripts/ops/container-hold.ts --app <id> --on`). It
   refuses unless the app is a container app, and logs an audit event. The reconciler runs a `stop` op and won't start
   the app; deploys queue. Wait for confirmed STOPPED.
2. AWS Backup partial restore of `/app-data/<app_id>` (into `/aws-backup-restore_<ts>/`).
3. Create a temporary ops access point and run a one-off task in `AppComputeSecurityGroup` with an ops role allowed
   only on that access point:
   - move the current directory aside;
   - copy the restored tree into place;
   - `PRAGMA integrity_check`.

   Whether the ops access point needs uid 0 + `ClientRootAccess` (granted to the ops role only) is decided by the
   drill.
4. Delete the ops access point, clear the hold, verify the app.

## 6. [4b.2] Sleep and wake (rev 7, approved)

A container app with no traffic for **60 minutes** sleeps: its task stops and its capacity slot is freed. The next
request the IAP would serve wakes it. The cold-start part (§6.8) is implemented (`5ab3ef2`, plus the review fixes).
Rev 7 simplifies sleep: a confirmation by fresh reports replaces rev 6's drain handshake, and no request is held. 4b.1's
start/stop safety rules are unchanged throughout.

### 6.1 What 4b.1 provides (as built, plus the cold-start changes)

- **One op at a time** (`container_services`): ops queue in one slot (deploy/rollback/resume latest-wins; config
  only into an empty slot); `stop` pre-empts; every op bumps `op_gen`, and completion is conditional on it.
- **Start** = exactly one ECS deployment and one task:
  1. a start marker, then `UpdateService(td, desired 0, force)`, recording the deployment id;
  2. once every task of other deployments is down (STOPPED or DEPROVISIONING), `UpdateService(desired 1)`, in the
     same pass when that already holds.

  A lost answer goes back through confirmed STOPPED; a 4xx is retried 5 times, then fails the start; the start
  window is 10 minutes. Pending starts are polled every 3 s ± 0.5 s (at most 8 per CP task; others every 5 s).
- **Completion**: our deployment's task, the only one not down, is RUNNING with desired RUNNING and HEALTHY, **and**
  Cloud Map's DNS answers it: HEALTHY in Cloud Map, or the service's only registered instance (§6.8, "Fast-wake
  completion"); or ECS calls the deployment COMPLETED. A deployment ECS fails after that is drift: a restore through
  confirmed STOPPED.
- **Stop** = desired 0, then confirmed STOPPED (every listed task STOPPED, counts 0); StopTask after 5 minutes. The
  task stops gracefully: SIGTERM to the app, the sidecar serving until the app exits, `stopTimeout` 30 s.
- **Drift**: steady re-applies through STOPPED; while starting, read-lag mismatches act after two passes, and a
  foreign task that is not down blocks the scale-up; while idle, a stale write is undone (checks back off
  1 → 10 minutes, deleted apps included).
- **Strays** (§6.8, wake loop): the scale-up also waits, up to 2 minutes, for older ACTIVE deployments to drain.
  After it, a foreign task whose `app` container never started (container PENDING), and that ECS is stopping or an
  older deployment launched, is waited out for up to 90 s and within the start's 10-minute ceiling (then the start
  fails: for a wake, one infrastructure retry, then asleep with a cooldown). Still meant to run after 90 s: back
  through STOPPED; still stopping: StopTask. Any other foreign task, one whose app ran included (even while ECS
  replaces it), goes back through confirmed STOPPED, and one that comes to run is drift: single writer stays an
  orchestration guarantee, the writer lock its defence in depth. The log says when a stray is gone and after how
  long; the completion log and `app.woke` report the gate and stray waits (`gate_s`, `stray_wait_s`).
- **Capacity**: reserved atomically before a start (`runtime_capacity` row lock); released at idle after confirmed
  STOPPED and a 2-minute grace; kept under a maintenance hold.

### 6.2 Capacity, always on, idle windows

- The caps stay **25 per environment and 3 per owner**, and count **awake** apps (task running, starting or stopping:
  4b.1's `capacity_reserved`). A sleeping app holds no slot.
- **Every op that needs a task reserves before it starts**: wake, deploy, rollback, resume. No exemptions: a release
  goes live only once a task served it, and a broken deploy fails for its deployer, not for the next visitor.
- **Full caps → 409 at once** (`container_capacity_reached`, "too many awake apps: N of 25 in this environment / 3 of
  yours"), with an `app.capacity_refused` audit event. No queue. A wake gets `refused: capacity` (§6.7).
- **Anonymous share**: at most **10** of the 25 environment slots may be held by apps woken anonymously (§6.6). The
  reservation records its trigger; an authenticated request to an anonymously woken app reclassifies it.
- **Always on** (`apps.always_on`):
  - set through the API by the **owner only**, never through the manifest;
  - setting it reserves a slot and wakes the app (409 if no slot is free);
  - the app never sleeps and counts toward both caps;
  - turning it off restores the normal sleep rule.
- **Idle window**: 60 minutes; **10 minutes** when the app was asleep, was started by an op (deploy, rollback,
  resume) rather than a request, and has had no request since. A request switches it back to 60.
- **Config and secret changes don't start a sleeping app.** They bump `env_gen`. The API, CLI and MCP tell editors
  "applied at the next start". The next start registers a fresh revision, and falls back to the last good one if it
  fails (4b.1 rule).

### 6.3 Ops and route states

- **`sleep`** op: a stop that **never pre-empts**. It is applied only by the confirmation transaction (§6.5), with
  nothing queued and no hold; `advance()`'s hold check covers `sleep` like the other ops. Eligible phases:
  - `steady`, with the app `running` or `restarting` (ECS replacing a crashed task);
  - `failed` (a restore waiting for its retry): the sleep supersedes the retry, and the next request's wake retries.
- **`wake`** op: a resume.
  - Queued into an empty slot only; never displaces a deploy, rollback or resume (they start the app anyway).
  - Fast path: if `serving_task_def_id` is still the active release at the current `env_gen`, it reuses that
    revision and token (no RegisterTaskDefinition or resource ensures).
  - On ECS too (§6.8, wake fast path), when the service still is as the sleep left it: one count-only scale of its
    deployment 0 → 1, no new deployment.
- **Route states**: `asleep` (distinct from `stopped`: a request wakes it) and `waking`. `asleep` is set in the same
  transaction that applies the sleep.
- **One guard**: sleep, wake and capacity release all go through the app's `container_services` row (lease plus
  `op_gen`). So a wake and a sleep, or a release and a reservation, never interleave.
- **Failed wake**:
  1. A wake on the serving revision that fails for an **infrastructure** reason (image pull errors,
     `ResourceInitializationError`, `TaskFailedToStart`, ECS rejections, timeouts) is retried **once** through
     confirmed STOPPED (a fresh ECS deployment of the same revision). Health-check failures and app exits are not
     retried: the app itself is broken. A wake on a fresh revision (config changed while asleep) falls back to the
     last good revision instead, as in 4b.1.
  2. If that fails too, the op **ends asleep**: the task is stopped; the state is `asleep`, with `last_error` and
     `wake_failed_until` (5 minutes, doubling up to 30); the slot is released after confirmed STOPPED.

  Requests during the cooldown get the failed page with `Retry-After` until `wake_failed_until` (the page doesn't
  poll the status endpoint by itself); the first request after it wakes again. An editor's deploy, rollback or resume
  clears the cooldown.

### 6.4 IAP membership and activity reports

**Membership** (who must report before anything sleeps; it exists only while `ContainerSleep` isn't `disabled`):
- An IAP **registers** when it connects to the CP's stream, with its ECS task ARN (from the task metadata endpoint
  `ECS_CONTAINER_METADATA_URI_V4`, sent as `X-Easier-Iap-Task`), before it receives routes or serves anything.
  - In production the header is **required**: the stream answers 400 without a valid one. The IAP **fails closed**:
    in production or on ECS, it exits if 5 metadata lookups fail. Only local development streams without (and
    neither registers nor reports).
  - **Verified**: since item 7 the data-plane token names the IAP's environment (another environment's path is 403
    before any of this), but a token says nothing about which task holds it. **Serving never depends on AWS answering**: only deterministic mismatches and
    conclusive answers refuse the stream (no routes).
    - **Deterministic**: the ARN's cluster must be `easier-<env>` of the stream's path, in every mode, and its
      account the environment's (403). A missing or malformed header in production gets 400.
    - **Conclusive** "not an IAP task of this environment": `DescribeTasks` shows another service's task (e.g. an
      app task), a STOPPED task, or `MISSING` (403).
    - **Inconclusive** (the lookup is denied, throttled or times out): the stream is served, and the IAP registers
      **unverified**, with the error. An unverified member blocks every sleep of its environment
      (`sleep_blocked_by = unverified_member`). The CP re-checks it in the background, at most once a minute, until
      ECS confirms a running task of the IAP service (`service:easier-<env>-iap`: verified), or shows it stopped or
      not an IAP task (retired).

    Reports and `bye` count only for a member of the same environment (409 `not_registered` otherwise).
  - A report answered 409 `not_registered` makes the IAP reconnect its stream, which registers it again.
- It is **retired** only by ECS, a drained `bye`, or an operator:
  - ECS reports its task STOPPED, no longer knows it (`MISSING`), or shows it isn't an IAP task of the environment.
    The CP checks members that have been silent for over 2 minutes, and unverified ones, with `DescribeTasks`, at most
    once a minute each. A lookup that fails (throttling, access denied, a
    timeout) is **inconclusive**: the member is never retired on it and keeps blocking sleeps (`stale_report`).
  - A `bye` (graceful shutdown) retires it only when it reports **nothing in flight**. The IAP waits up to 12 s after
    its HTTP server's `Shutdown` for upgraded connections, which `Shutdown` doesn't wait for. A `bye` with requests
    still in flight leaves the member (`bye_at` set, blocking sleeps) until ECS reports the task STOPPED.
  - An operator retires a ghost member with `scripts/ops/iap-retire.ts`: one whose task is gone, but a forgotten task
    is denied by the tag condition instead of answering `MISSING`. The tool refuses a member that reported in the last
    2 minutes, and records `iap.member.retired` in the audit log under `env:<env>`.
- A silent IAP whose task still runs **blocks every sleep** (`sleep_blocked_by = stale_report`). No members, or no
  fresh reports, never authorize a sleep. Members are never deleted for being silent; retired ones are pruned a day
  after.
- **A retired member that still reports** gets 409 `retired`, is logged at warn on both sides every time, and is
  counted (`retired_reports`, `last_retired_report_at`). Step 3 must treat it as blocking.
- IAM (data-plane stack): a **separate** env-role statement, `ecs:DescribeTasks` only (no `StopTask`), on
  `task/easier-<env>/*`, with `ArnEquals ecs:cluster` and `aws:ResourceTag/easier:component = iap`. The app-task
  statement (`DescribeTasks` + `StopTask`, tag `easier-app-id`) is not widened; an app task it describes fails the
  group check. The IAP service tags its tasks: `Tags` with `easier:component=iap`, `PropagateTags: SERVICE`,
  `EnableECSManagedTags: true`, all updated in place. Tasks get the tag when they are replaced, i.e. with the IAP
  deploy of rollout step 1.

**Reports**: `POST /v1/dataplane/environments/:env/activity` (data-plane token), sent once the stream was accepted,
then every 60 s, and once more with `bye: true` on graceful shutdown. While sleep is disabled they are acknowledged
(204) and dropped.

```
{task_arn, seq, bye, apps: {app_id: {ms_since_last_request, ms_since_last_authenticated_request, in_flight,
                                     requests: {browser, api, webhook, cron}, first_request: {class, ms_since}}}}
```

- **Cumulative snapshot**: it lists every app with a request in the last two idle windows (120 minutes) or anything
  in flight. An absent app means "no request from this IAP in 120 minutes, nothing in flight".
- `ms_since_last_request` is a duration, so no wall clocks are compared. The CP derives `last_request_at = received
  − ms` and merges it into `container_services.last_request_at`, which only moves forward.
- `ms_since_last_authenticated_request` (absent when there was none in the window) covers requests with a session,
  a verified webhook signature or a signed cron. It feeds `container_services.last_authenticated_request_at`, which
  the anonymous-slot share (§6.2) needs.
- `in_flight` counts open requests, including upgraded connections (WebSocket) and streams until they close.
- `requests` counts requests by class **since the previous report**:
  - `browser`: GET or HEAD with `Accept: text/html`;
  - `api`: any other request;
  - `webhook` and `cron`: those gates.

  `first_request` is the first of them. An undelivered report's counts are carried into the next one. The request
  that ends a would-be sleep gets its class recorded (`woke_class`).
- `seq` is monotonic per IAP; the CP rejects a report with `seq` ≤ the stored one.
- `/__easier/*` paths (the status polls of §6.7 included) are not activity.
- `visits` (optional, every kind of app, not only container apps; processed whatever the sleep mode): per app, since
  the previous report, `viewer` requests by signed-in users other than the owner, `anonymous` page loads by visitors
  who aren't signed in, and when the first of them came: `first_at_ms` (Unix ms, UTC, by the IAP's clock) and its
  age at the report, `first_ms_since`. Never who. They feed the activation funnel's first viewer visit
  (`app_first_visits`, docs/operations/funnel.md), not sleep; undelivered ones are carried into the next report. The
  CP records `first_at_ms`, so a report's transit doesn't move the visit (e.g. across a week's start), bounded: no
  later than the report's receipt and no earlier than the receipt minus the report interval (or `first_ms_since`, for
  carried-over visits, counted up to 24 h) plus 5 minutes; outside, it's clamped to the bound and logged once per
  environment (beyond 30 s in the future, below that it's clock skew). A `first_at_ms` beyond what a date holds
  refuses the report. A line without `first_at_ms` (an older IAP) is recorded at the receipt minus `first_ms_since`
  (up to 24 h); an older CP ignores `first_at_ms`. One app's recording failing doesn't stop the others'
  (docs/operations/funnel.md).
- Storage, both carrying `env_id`: `iap_members` (registration, `last_seq`, `last_report_at`, `bye_at`, retirement,
  reports after retirement) and `iap_activity`. `iap_activity` keeps one row per app of the member's latest report:
  last request times, in flight, requests by class, first request. Reports live in the database, so a CP restart
  loses nothing.

### 6.5 Sleep rule and confirmation

**Sleep rule** (all of):
- the app is active, not `always_on`, in an eligible phase (§6.3), with nothing queued and no hold;
- every member has a report from the last 2 minutes, and none reports `in_flight > 0` for the app;
- `max(last_request_at, op completion) ≤ now − window` (60 or 10 minutes, §6.2). For a failed or restarting app,
  "op completion" is its last state change.

**Confirmation** instead of a handshake:
1. The rule holds on a pass → record `sleep_check_at = now`. The route stays `running`; nothing is sent to the IAPs.
2. On a later pass, the rule must hold **again, on a report received after `sleep_check_at` from every member**, each
   with `in_flight = 0` and no newer request. Any failure clears `sleep_check_at`. This takes one report cycle (≤ ~60
   s).
3. **Apply**, in one transaction that re-checks the rule: op `sleep` with desired 0, route state `asleep` (route event
   to the IAPs). The 4b.1 stop path then sends `desired=0`, but waits **~5 s** after that transaction commits, so the
   IAPs have the `asleep` route before the task starts stopping.

**Accepted residual**: a request that arrives between a member's confirming report and the stop may be interrupted.
That window is at most one report interval plus the route event's propagation, and comes after 60 (or 10) minutes
without a single request. Requests already in flight at the stop get the graceful 4b.1 stop: SIGTERM, the sidecar
serving until the app exits, 30 s `stopTimeout`. Once the route says `asleep`, a new request is a wake, queued behind
the stop (one cold start).

When the CP is down, nothing sleeps.

### 6.6 Wake protocol

1. **Who can wake.** The IAP wakes an app only after its normal checks pass: a session with a role on the app, a
   public app, a webhook whose signature verifies, or a signed cron. Requests that would be redirected to sign-in or
   refused never wake. Crons wake the app like any request (user decision), so an hourly cron keeps it awake.
2. **IAP → CP**: `POST /v1/dataplane/apps/:id/wake` (data-plane token), with `anonymous` and the client address key.
   At most one call per app per 10 s, and 10 per second overall, per IAP.
3. **Anonymous wakes** (a public app woken without a session; webhooks and signed crons count as authenticated). The
   CP enforces, across IAPs:
   - per app: ~6 per hour;
   - per client: ~3 per hour across apps. The client is the rightmost `X-Forwarded-For` entry (the one the ALB
     appended); IPv6 addresses are grouped by /64;
   - per environment: ~300 per hour (backstop);
   - at most 10 environment slots held by anonymously woken apps (§6.2).

   A refusal is a 503 with `Retry-After`, plus an `app.wake_refused` audit event for the owner (at most 1 per hour
   per app). The per-client and per-app counters live in a database table (shared by CP tasks), not in memory. A
   refused wake doesn't move `last_request_at`. Documented consequence: an anonymous visitor can hold one of the
   owner's 3 slots for up to the idle window, so the owner's own deploy elsewhere may get the 409.
4. **CP**, in one transaction:
   - check the app is active, not quarantined, not held, and past `wake_failed_until`;
   - check the anonymous limits;
   - clear `sleep_check_at` (a pending confirmation is dropped);
   - reserve capacity;
   - queue the `wake`, coalescing with one already queued or running.

   It answers `{state: starting | running | refused | failed, reason, retry_after}`. The IAP caches a `refused` or
   `failed` answer per app until its `retry_after`, so requests meanwhile get the page without calling the CP.
5. **Compatibility**: the IAP is deployed before the CP. The wake endpoint also works with sleep disabled: it answers
   `running` for an awake app.
6. **Operator tooling**: `container-wake.ts` (`--all`, or `--app <id>`) wakes apps, e.g. before disabling sleep. It is
   separate from `container-hold.ts`.
7. **CP unreachable**: no wakes. A request for a sleeping app gets 503 "temporarily unavailable" with
   `Retry-After: 30`. Awake apps keep working from the IAP's snapshot.

### 6.7 What the user sees: no holds in the first cut

Holding requests is unsafe as designed so far: identity assertions expire after 60 s
(`services/iap/internal/crypto/cookie.go:127`), and cron signatures are valid for ±60 s. So no request waits for a
wake:
- **Browser requests** (`Accept: text/html`, any method): a "Starting <app>…" page at once.
  - The page polls `/__easier/status` every 3 s. The status endpoint is authenticated like the app, can request a
    wake when the app is asleep (subject to §6.6), and is not activity.
  - It says a start usually takes about two minutes; after 4 minutes, "taking longer than usual". It ends in the
    app or in the failed page.
- **Everything else**: 503 `{"error":"app_starting"}` with `Retry-After: 15` at once, while the wake proceeds.
- **`X-Easier-Undelivered: 1`** marks every IAP-generated response for a request that never reached the app:
  `app_starting`, the sidecar-marker 503, the dial-failure page, the capacity and failed pages.
  - WebSocket upgrades: 503 `Retry-After: 10`.
  - Webhooks: 503 `Retry-After: 30`. Senders that retry succeed later. For senders that don't (e.g. GitHub needs a
    manual redelivery), the docs recommend `always_on`; webhook bodies are not queued.
- **Capacity or anonymous refusal**: "<app> can't start right now", with `Retry-After: 60`.
- **Manual "Run Now"** (a POST):
  1. the CP wakes the app itself (the editor's session authorizes it);
  2. it waits until the route is `running`;
  3. it mints the cron signature (only now: signatures are valid for ±60 s) and POSTs. It retries only on a response
     with `X-Easier-Undelivered: 1`, within the bound.

  The whole call is bounded at 120 s (CP ALB idle timeout 130 s). If the app isn't running by then, the answer is 504
  `app_starting`: "The app didn't start in time; nothing ran. Try again." The IAP ALB idle timeout stays at 60 s.
- **Scheduled crons** (EventBridge Scheduler, issue #12, `docs/operations/crons.md`) use the same wake → wait → POST
  sequence (`cron-runner.ts`, shared with "Run Now"), with wake trigger `cron`; a run whose app doesn't start in time
  is recorded as missed.

**Holds, a later option** (not in 4b.2). Only GET, HEAD and OPTIONS would be held, with these constraints:
- the handler re-runs on release, so authentication, quarantine, ACL and identity headers are evaluated fresh;
- the cron signature header is saved before it is stripped;
- a request either times out or is forwarded, never both;
- the IAP ALB idle timeout goes to 120 s.

### 6.8 Cold start (implemented)

**Measured** at 2 s resolution (release #35). t0 is when the measuring script saw desired 1, about 10 s after the CP's
`UpdateService` call at 19:51:49Z:

| Step | t0 + |
| --- | --- |
| task PROVISIONING | 42 s |
| PENDING | 51 s |
| containers RUNNING (pull ~16 s) | 67 s |
| task RUNNING | 75 s |
| task HEALTHY | 87 s |
| Cloud Map `discover-instances --health-status HEALTHY` returns it | 111 s |
| deployment COMPLETED | 203 s |
| CP marks the app running | 207 s |
| first 200 through the IAP | 209 s |

**Root cause of the 42 s** (CloudTrail, service events, CP log):
- One second after the scale-up, ECS started a task of the **previous** deployment (`…520584`, td :14). That
  deployment was at desired 0, running 0, pending 0, and was ACTIVE.
- ECS stopped that task as pending 9 s later.
- With `maximumPercent = 100`, ours was created only once the stray had deprovisioned: 52 s after the call.
- In the other 8 two-step starts of the day, our task was created 1–10 s after the scale-up.
- The CP saw the stray once ("drift seen once"); by the next pass it was down, so it did the right thing.

**Creating the deployment directly at desired 1 wouldn't help**:
- The first canary's one-call starts (15:43–16:11Z) produced strays from older deployments that were also at 0/0/0.
- Strays came from ACTIVE older deployments in both modes: about 1 in 9 two-step starts, and most one-call starts.

So the two-step start stays. No sandbox experiment: the canary logs how long older deployments stay ACTIVE (their
ACTIVE → INACTIVE timing) and how often a stray appears.

**Implemented** (`5ab3ef2`, plus the review fixes):

| Change | Effect |
| --- | --- |
| Completion when our task (the only one not down; RUNNING, desired RUNNING, HEALTHY) is HEALTHY in Cloud Map `GetInstancesHealthStatus` (COMPLETED still completes; a FAILED after completion restores through STOPPED; failed reads logged on the 1st and every 20th) | ~90–110 s |
| App health check interval 10 → 5 s | ~0–5 s |
| Scale in the same pass as the deployment's creation; 3 s ± 0.5 s polling, at most 8 starts at once per CP task | ~5–8 s |
| Wake fast path (§6.3; with the wake op) | ~2–5 s |

The sidecar's interval stays at 5 s, ECS's minimum (2 s is invalid), and its `dependsOn: HEALTHY` stays.

**Expected wake**: about **75–90 s** from the request to the first response, most of it:
- ECS placement and ENI, ~15–20 s;
- image pull, ~16–21 s;
- containers and first health check, ~15–20 s;
- Cloud Map propagation, ~10–25 s.

A stray from an older deployment adds ~45 s. Gate for enabling sleep: canary p50 ≤ 90 s, p95 ≤ 150 s.

**Live** (cp-v0.1.26): first 200 through the IAP at **+108 s** after the scale-up (was +209 s); the CP completed on
"healthy in Cloud Map" at +106 s. The task appeared as PROVISIONING at +42 s again (t0: the PRIMARY deployment seen
at desired 1), so ECS's reaction to the scale-up is now the largest single step; the 4b.2 canary logs it per start.

**Wake loop** (canary of cp-v0.1.31, `easier-smoke`, 00:43–00:49Z; CloudTrail, service events, DescribeTasks):
- A wake reuses the serving revision: a forced deployment of :17 at desired 0, then the scale to 1 at once. The
  predecessor (the deployment scaled to 0 at sleep) had just turned ACTIVE.
- Every scale-up went to the predecessor: ECS gave the ACTIVE deployment desired 1 / pending 1, ours stayed at 0/0/0.
  Its task (same :17, `startedBy` the predecessor) appeared ~10 s after the scale-up and never pulled its image.
- The CP saw it on two passes (desired RUNNING, PENDING) and went back through stopping. Each stray stopped 1–3 s
  after that `desired=0`, so this canary shows no replacement by ECS itself (cp-v0.1.26's stray, another revision,
  was replaced in 9 s).
- Each retry's deployment made the previous one ACTIVE, which strayed again: 7 attempts in 6 minutes, until the
  app was moved back to static.
- Strays came only from the ACTIVE predecessor, never from a DRAINING one. A predecessor turned DRAINING 5–10 s
  after its last task stopped; DRAINING deployments were gone within ~42 s.

Fix: the scale-up waits for older ACTIVE deployments to drain (bounded at 2 minutes, logged with how long it took;
then it scales anyway), and a stray whose app never started is waited out (bounded at 90 s, §6.1) instead of sending
the start back through stopping. The Starting page now says "usually about two minutes" ("taking longer" after 4).

**Wake fast path** (built after the cp-v0.1.32 canary: first 200 at 99 s, of which 28 s at the gate). A sleep only
scales the service's deployment to 0, so a wake can scale that same deployment back to 1: no new deployment, so no
predecessor turns ACTIVE, and there is no gate and no stray.
- **When**: a `wake` op on the serving revision, not a forced restart or the retry of a failed wake
  (`force_new_deployment`), with a Cloud Map service; the service and its PRIMARY deployment on that revision; that
  deployment the only one listed (others INACTIVE or gone) and not FAILED; desired, running and pending all 0, and
  every task STOPPED.
  Otherwise (a deploy, rollback or config change, a wake of a new revision, or a precondition failing) the two-step
  start with the gate. Logged as `wake fast path: scaling deployment X 0 → 1 (its rollout state: …)` or `wake fast
  path not possible: <reason>`; the completion log line and `app.woke` record `path fast | forced`.
- **Kill switch**: stack parameter `WakeFastPath=disabled` (`EASIER_WAKE_FAST_PATH=0`; default `enabled`), a
  parameter-only update: every wake forces a new deployment again.
- **The start**: the PRIMARY's id is recorded as the deployment the start judges, then `UpdateService(desiredCount=1)`.
  No marker: a lost answer is adopted on the next pass (desired 1 seen) or sent again, which only ever scales this
  deployment.
- **Its tasks**: the deployment's earlier tasks (stopped before; ECS lists them for about an hour) carry the same
  `startedBy`. The start's own tasks are that deployment's created after `task_baseline_at` (the newest task at the
  confirmed STOPPED the start began from), for every check: the earlier ones are foreign, like another deployment's
  (they must be down before the scale-up, and are drift after it), and never count for fast-fail or completion.
- **Completion**: RUNNING, HEALTHY, and Cloud Map's DNS answers it (below). The deployment's rollout state is from
  before the sleep, so COMPLETED doesn't count; when Cloud Map can't be read, ECS's health check does. The 10-minute
  ceiling applies (a failed fast wake's retry forces a new deployment).

No request waits for the wake (§6.7): API clients retry after `Retry-After`, and browsers watch the Starting page.

**Fast-wake completion** (canary of 11 December 2026, `app_73bf0169a22cac28`; CloudTrail `servicediscovery` and
`route53` events, ECS service events, the CP log). Fast wakes took 98–104 s from the scale-up to "running", the forced
wake of 16:58Z 42 s. Fast wake 1, UTC:

| Time | Event | Source |
| --- | --- | --- |
| 12:35:43 | `UpdateService desired=1` | CP log |
| 12:35:52 | "has started 1 tasks" | ECS service events |
| 12:36:17 | `RegisterInstance`, `AWS_INIT_HEALTH_STATUS: UNHEALTHY`; 12:36:18 Route 53 `UPSERT` of its MULTIVALUE A record (TTL 10, with Cloud Map's health check) | CloudTrail |
| 12:36:34 | first CP `GetInstancesHealthStatus`: the first pass seeing the task HEALTHY in ECS (it reads Cloud Map only then) | CloudTrail |
| 12:36:34–37:26 | 16 more reads, every ~3 s: polling isn't the delay | CloudTrail |
| 12:36:59 | ECS `UpdateInstanceCustomHealthStatus HEALTHY` (25 s after ECS's own HEALTHY) | CloudTrail |
| 12:37:26 | Cloud Map answers HEALTHY (27 s after the update); CP completes | CP log |
| 12:37:30 | "has reached a steady state" (ECS too waited for Cloud Map) | ECS service events |

Wakes 2 and 3 and the two later starts of the day: the same split, ECS's update 22–25 s after ECS's HEALTHY and Cloud
Map's HEALTHY 17–27 s after that: **41–52 s** of each start was Cloud Map's custom health, outside our control. The
forced wake completed on COMPLETED at 16:58:45, before ECS even sent HEALTHY to Cloud Map (16:59:13), and its first
200 through the IAP came at ~16:58:58: the IAP reached the task while Cloud Map called it UNHEALTHY.

Why: the IAP dials `container_host`, the service's DNS name. Its records are MULTIVALUE answers with health checks, and
Route 53 answers only the healthy ones, **but all of them when none is healthy**. After a sleep the name has exactly one
record (the stopped task's was deleted at its deregistration), so the task's address is answered from its registration
on. Cloud Map's HEALTHY matters only next to another registered instance (Route 53 would answer just the healthy one).

**The evidence for that DNS behaviour** is the live configuration, AWS's documentation and one observation, not a
dedicated experiment:
- live configuration (verified in the council round): a private DNS namespace; the app's service with a MULTIVALUE A
  record, TTL 10, and `HealthCheckCustomConfig`; CloudTrail shows ECS's Route 53 `UPSERT` of each task's record, with
  its health check, at registration;
- AWS documentation: Route 53's multivalue answer routing and the ECS developer guide's "Service discovery
  considerations" both say "When all records are unhealthy, Route 53 responds to DNS queries with up to eight
  unhealthy records"; the latter also that tasks are registered UNHEALTHY until their container health checks pass;
- one observation: the forced wake above, served through the IAP while its only instance was UNHEALTHY.

The runbook check ([operations/containers.md](../operations/containers.md), "Cloud Map DNS check") resolves the name from a task in the VPC during a wake; the symptom of
it being wrong is the IAP's restarting page right after a wake, with its log line (below).

So completion (both paths, whenever Cloud Map is consulted) needs the task RUNNING and HEALTHY in ECS, and in Cloud
Map's `GetInstancesHealthStatus` (which lists every registered instance):
- HEALTHY: done ("healthy in Cloud Map", `via: cloud_map_healthy`);
- listed, any other status, and the service's only instance: done ("Cloud Map's only instance, UNHEALTHY: its DNS
  answers it", `via: only_instance`);
- not listed yet, or other instances listed: wait for Cloud Map's HEALTHY. With no instance at all, AWS answers
  `InstanceNotFound` (seen live on the smoke service); that is "not listed yet", not an unreadable health: it neither
  completes the fast path on ECS's health check nor counts as a failed read.

**Kill switch**: stack parameter `CloudMapOnlyInstance=disabled` (`EASIER_CLOUDMAP_ONLY_INSTANCE=0`; default
`enabled`, so a CI deploy introducing the parameter takes the default), a parameter-only update independent of
`WakeFastPath`: only Cloud Map's HEALTHY completes a start again.

ECS registers the task 13–20 s before its health check passes (canary), so the record exists by then; should the
IAP's first dial still miss, it retries once and serves the 5-second restarting page. Expected: a fast wake completes
~40–50 s earlier (~50–60 s from the scale-up), a forced start not yet COMPLETED likewise.

**Observability** (a canary reads without CloudTrail):
- the CP logs once per start, while the task is HEALTHY in ECS but completion still waits, `task X is HEALTHY in ECS N
  s into the start (path fast|forced); still waiting: <reason>`; the completion line then adds `M s after ECS reported
  it HEALTHY`. A start that ends otherwise (fails, is abandoned, hits the ceiling, goes back through stopping) drops
  its wait;
- `app.woke` records `via` (`only_instance`, `cloud_map_healthy`, `deployment_completed`,
  `ecs_health_cloud_map_unreadable`) and `after_ecs_healthy_s` (from the first pass that saw the task HEALTHY in ECS
  to completion; 0 when that pass completed);
- the IAP logs once per app and transition to `running`, when a dial (after its retry) fails within 120 s of the route
  becoming running: `[iap] container dial to <app> (<host>) failed N s after the route became running; served the
  restarting page: <error>`. The transition time is when that IAP saw it (an event, or a snapshot after a reconnect);
  a route already running at the IAP's first snapshot has none.

The ~12 s from "running" to the client's first 200 (both paths) is the route reaching the IAP plus the client's retry
cadence.

**Follow-ups**, only if the canary shows they dominate:
- SOCI lazy loading and slimmer images (attack the pull);
- the IAP dialling the task's IP from the route instead of Cloud Map's name (now only Route 53's propagation of the
  registration and the resolver's negative caching, SOA TTL 5 s, stand between registration and the answer).

### 6.9 Cost recap (eu-west-1, ARM, including the sidecar and the public IPv4 at $0.005/h)

| Task size | Per awake hour | Always on |
| --- | --- | --- |
| 0.25 vCPU / 512 MiB | ≈ $0.015 | ≈ $11/month |
| 0.5 vCPU / 1 GB | ≈ $0.025 | ≈ $18/month |
| 1 vCPU / 2 GB | ≈ $0.045 | ≈ $32/month |

The README's $20 and $35 for the larger sizes round up; correct them with 4b.2. An app costs (active hours + one
window per idle gap) × the hourly rate:

| Usage pattern | Awake hours/month | 0.25 vCPU size |
| --- | --- | --- |
| Used once a day for a few minutes | ~33 | ≈ $0.50 |
| Office hours, weekdays (8 h + 1 h tail) | ~200 | ≈ $3 |
| Deploy-only day (10-minute window) | ~0.2 per deploy | ≈ $0.003 per deploy |
| Hourly cron, constant traffic, or `always_on` | always awake | ≈ $11 |

Sleeping costs only EFS storage (≈ $0.33/GB-month, backups ≈ $0.06/GB-month). ECS and Cloud Map reads aren't billed.

### 6.10 Observability

- A decision log line when the outcome changes: `confirming`, `slept`, or blocked by `stale_report`, `no_reporters`,
  `in_flight`, `recent_request`, `queued_op`, `hold`, `always_on`. The last one is stored as `sleep_blocked_by`.
- The editor status shows "sleeps in N min" or "asleep since …".
- `app.slept` and `app.woke` audit events, with the trigger (request, anonymous, cron, webhook, deploy, operator) and
  the wake duration.
- **Wake alarms** (as built, before sleep opens to every owner). Both are in the ops stack (`infra/ops/easier-ops.yaml`)
  and notify the alerts topic:
  - `easier-<env>-wake-failed`: `WakeFailed` Sum ≥ `WakeFailedThreshold` (1) in 5 minutes.
  - `easier-<env>-slow-wake`: `WakeDurationSeconds` Maximum > `SlowWakeSeconds` (180) in 5 minutes. Wake ops only:
    a deploy, rollback or resume starting a sleeping app writes `StartFromSleepSeconds`, which no alarm reads.
  - `easier-<env>-stuck-wake`: `StuckWakes` Maximum ≥ `StuckWakeThreshold` (1) in 2 consecutive 5-minute periods.

  Missing data never alarms. The control plane emits the metrics as CloudWatch Embedded Metric Format lines into its
  log group (`wake-metrics.ts`): namespace `Easier/ControlPlane`, dimension `Environment` only, with app ids as plain
  fields. EMF needs no metric filter and no IAM change. CI's `easier-<env>-cfn` role can create neither alarms nor
  IAM, so the alarms live in the admin-deployed ops stack.
  - **Outcomes:** one line per `app.woke` / `app.wake_failed`, after the transaction that recorded it committed. The
    infrastructure retry isn't an outcome.
  - **`StuckWakes`:** a gauge from `ContainerRuntime`'s reconcile loop, which runs on every control-plane task;
    `ContainerSleep`'s tick doesn't run when sleep is disabled. Each task counts once per `STUCK_WAKE_CHECK_MS` (1
    minute) and reports 0 too. It counts the environment's apps whose route is `waking`, or whose wake op is stopping
    or starting, `STUCK_WAKE_AFTER_MS` (15 minutes) after the op started. Tasks report the same value, so the alarm
    takes the maximum. Missing data means no task counted: the control plane is down
    (`easier-<env>-cp-no-healthy-targets`) or the count failed (logged).

  A start that never completes ends in `app.wake_failed` at the 10-minute start ceiling (up to ~20 minutes with the
  one infrastructure retry). A wake with no outcome at all trips `stuck-wake` about 25 minutes after its op started.
  For example, the retry waits in `stopping` for a task ECS never reports STOPPED; that phase has no ceiling, and
  `SLOW_STOP_ERROR` isn't set because the retry's `last_error` is. Operator runbook:
  `docs/operations/wake-alarms.md`.

### 6.11 Rollout

1. **Reports and shadow mode**:
   - IAP registration and activity reports;
   - CP storage, plus the IAP task tagging and its IAM;
   - decision logging with `ContainerSleep = shadow`, for **2–3 days**. Nothing sleeps. The success signal is the
     share of would-be sleeps followed by a request within 10 minutes, each of which would have cost a cold start.

   As built: `ContainerSleep` (control-plane stack) → `EASIER_CONTAINER_SLEEP=disabled|shadow`. Registration goes
   through `X-Easier-Iap-Task` on the stream request. Each would-be sleep is a `container_sleep_shadow` row:
   - `slept_at` and `woke_at`;
   - `woke_by`: `request`, `authenticated_request` or `op:<kind>`;
   - `woke_class`: `browser`, `api`, `webhook`, `cron`, or `''` when unknown.

   Review queries (Postgres; times are epoch ms). Rows closed as `mode_change` (the app's effective sleep mode
   changed, and its decision started over) are left out of every query below except the mix of what ends sleeps:

   ```sql
   -- The success signal: would-be sleeps followed by a request within 10 minutes (each would have cost a cold start).
   SELECT count(*) AS would_sleep,
          sum(CASE WHEN woke_by LIKE '%request' AND woke_at - slept_at <= 600000 THEN 1 ELSE 0 END) AS woken_within_10_min
   FROM container_sleep_shadow WHERE woke_by <> 'mode_change';

   -- Would-be sleeps per app and day.
   SELECT app_id, to_timestamp(slept_at / 1000)::date AS day, count(*) AS sleeps
   FROM container_sleep_shadow WHERE woke_by <> 'mode_change' GROUP BY 1, 2 ORDER BY 2, 3 DESC;

   -- Share of app-hours asleep since the shadow started (open sleeps count until now).
   SELECT sum(COALESCE(NULLIF(woke_at, 0), extract(epoch FROM now()) * 1000) - slept_at) / 3600000.0 AS asleep_hours,
          (SELECT count(*) FROM container_services) * (extract(epoch FROM now()) * 1000 - min(slept_at)) / 3600000.0
            AS app_hours
   FROM container_sleep_shadow WHERE woke_by <> 'mode_change';

   -- Median asleep duration (closed sleeps), in minutes.
   SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY (woke_at - slept_at) / 60000.0) AS median_min
   FROM container_sleep_shadow WHERE woke_at > 0 AND woke_by <> 'mode_change';

   -- What ends would-be sleeps.
   SELECT woke_by, woke_class, count(*) FROM container_sleep_shadow WHERE woke_at > 0 GROUP BY 1, 2 ORDER BY 3 DESC;

   -- Live IAPs outside the membership (they would block sleep in step 3).
   SELECT env_id, task_arn, retired_reason, retired_reports, last_retired_report_at
   FROM iap_members WHERE retired_reports > 0;
   ```
2. **Wake path**: route states, the wake endpoint with its limits, the Starting and failed pages, the failed-wake
   retry and cooldown, `container-wake.ts`, and "Run Now"'s wake → wait → POST. Inert until a route says `asleep`.
3. **Sleep**: the `sleep` op with confirmation, `ContainerSleep=enabled` for the smoke account first, then everyone.
   Before any sleep, membership is cross-checked against ECS: every RUNNING task of the IAP service
   (`ListTasks --service-name easier-<env>-iap`) must be a fresh member, and a retired member that still reports
   blocks too. An IAP that serves without reporting must never let an app sleep.
4. **`always_on`** (API, owner only).

**As built (steps 2–4).** `ContainerSleep = disabled | shadow | enabled`; deploys keep `shadow` until it's flipped,
and shadow behaves as in step 1. With `enabled`, only apps of owners in `ContainerSleepAllowlist`
(`EASIER_CONTAINER_SLEEP_ALLOWLIST`: comma-separated emails, `*` everyone, empty nobody; a template rule requires it)
really sleep. The others behave as in shadow, so the smoke account goes first.
- **Sleep** (enabled only). `ContainerSleep` confirms as in step 1, then runs the membership cross-check
  (`membership_mismatch`, `membership_unchecked`, `retired_reporter`). `ContainerRuntime.applySleep` is one
  transaction:
  - it re-checks the op generation, nothing queued or held, the same `last_request_at` and nothing in flight;
  - it writes the sleep fields, op `sleep` (desired 0) and route state `asleep` (route event in the same
    transaction), plus a `container_sleep_shadow` row and `app.slept`.

  The transaction takes the environment's activity lock (`runtime_capacity` row `activity:<env>`) first, as every
  report's ingestion does, so no report commits around it. Under that lock it revalidates every member: fresh,
  verified, `wake_version ≥ 1`, and reported since the confirmation began; no retired member may still report. IAPs
  declare `wake: 1` in their reports; a member without it blocks real sleeps (`member_cannot_wake`).

  The stop waits `SLEEP_ROUTE_GRACE_MS` (5 s), even on an early pass.

  The sleep fields record the effective mode they were decided under (`sleep_mode`; '' from before it counts as
  shadow). When an app's effective mode changes (shadow ↔ enabled, its owner joins or leaves the allowlist), its
  decision starts over: an open would-be sleep closes as `woke_by = 'mode_change'`, and the confirmation runs again
  under the new mode. A real sleep is never reset: an app whose route is `asleep`, or whose sleep was applied under
  `enabled`, keeps its record until a wake closes it. (Found by the production canary of cp-v0.1.30: a would-be sleep
  from shadow kept the app "asleep" in the bookkeeping, and awake in fact.) Confirmed STOPPED ends `idle`/`asleep`, and the
  slot goes at the next clean idle check.
- **Wake.** `POST /v1/dataplane/environments/<env>/apps/<id>/wake` (with the request's class, kept as `wake_class`
  for `app.woke` and the sleep log's `woke_class`) → `requestWake` (`container-wake.ts`). It answers
  `running | starting | refused | failed`:
  - 409 `too_many_awake_apps` and `anonymous_share`, 429 `anonymous_limit`, 503 `failed` during the cooldown;
  - budgets live in `wake_budget` (hourly windows), counted under the environment's capacity lock, and charged only
    for wakes that pass the capacity check (in the transaction that queues the wake; rows older than two hours are
    pruned then);
  - an accepted request-like wake moves `last_request_at`; an operator's or always-on wake doesn't (then the
    10-minute window applies).

  The `wake` op reuses the serving revision when release and `env_gen` are unchanged: no RegisterTaskDefinition, no
  resource ensures, the same token. Its route state is `waking`.
- **Failed wake** (`failWake`):
  - a fresh revision falls back to the last good one (`restore_reason` "Applying the configuration change failed");
  - an infrastructure failure on the serving revision (anything but "failed its health checks" or "stopped twice")
    retries once through confirmed STOPPED;
  - otherwise op `sleep` with `wake_failed_until` (5 → 10 → 20 → 30 min) and `app.wake_failed`.

  A deploy, rollback or resume clears the cooldown, and so does any completed start.
- **IAP** (`internal/proxy/wake.go`):
  - wake answers about the app are cached per app (`starting` 10 s; `failed`, full caps, hold… until `retry_after`);
    anonymous refusals (`anonymous_limit`, `anonymous_share`) only per app and visitor, and never served to an
    authenticated request; at most 10 calls per second;
  - the client key is the rightmost `X-Forwarded-For` entry, IPv6 by /64;
  - the Starting page polls `/__easier/status` every 3 s, then loads the app with a GET; the failed page doesn't
    poll;
  - `X-Easier-Undelivered: 1` is set on every page and error the IAP serves instead of the app, and stripped from
    every app response (container, Lambda, local runtime), so an app can't make Run Now send again;
  - requests to an `asleep` or `waking` route aren't activity.
- **Run Now**: wake (`run_now`) → poll the route until `running` → mint the signature → POST (`redirect: "manual"`:
  a 3xx is the answer; the deadline is checked before every POST). It retries only on
  `X-Easier-Undelivered`, within 120 s; otherwise 504 "…; nothing ran. Try again." It stops early (503 or 409, with
  the reason) once the wake ended without starting the app.
- **Slot release** (`stepIdle`) is conditional on `next_gen` and `capacity_reserved_at`: a wake that reserved the
  slot meanwhile keeps it.
- **`app.woke`** (trigger, `wake_duration_ms`, `path`: `fast` or `forced` (§6.8), and `gate_s` / `stray_wait_s`:
  how much of it was the deployment gate and stray waits) is written by the start's completion when it began from
  `asleep` (`wake_trigger`: request, anonymous, cron, webhook, status, run_now, operator, always_on, or the op:
  deploy, rollback, resume).
- **`always_on`**: `PUT /v1/apps/:id/always-on` (owner, humans only). On, one transaction, under the activity lock
  first (as the sleep and report ingestion take it, then the capacity lock), so a sleep can't commit around it:
  - checks the app is active and not held;
  - reserves a slot (409 `container_capacity_reached`);
  - sets the flag;
  - queues a wake if the app sleeps; the owner's action ends a failed-wake cooldown.

  A refusal leaves it off. It blocks sleep (`always_on`), and an active always-on app keeps
  its slot while idle.
- **Operators**: `scripts/ops/container-wake.ts --all | --app` (the caps apply, the cooldown doesn't; audited).

**Canary additions**:
- time to first response from `asleep` (gate §6.8), the scale-up → PROVISIONING time of each start, and how long
  older deployments stay ACTIVE;
- a request during confirmation (no sleep);
- a request right after apply (queued wake, one cold start);
- a deploy of a sleeping app (wakes, verifies, sleeps after 10 minutes);
- a config change while asleep ("applied at the next start");
- an open WebSocket keeps the app awake;
- a silent IAP whose task still runs blocks sleeps; a replaced IAP is retired after ECS reports it STOPPED;
- CP down (no sleeps; unavailable page for sleeping apps);
- capacity, anonymous-limit and anonymous-share refusals;
- failed wake: one retry, then the cooldown;
- "Run Now" on a sleeping app;
- operator wake-all;
- `always_on`.

### 6.12 Questions resolved in rev 7

1. Anonymous limits: ~6 per app per hour, ~3 per client per hour across apps, ~300 per environment per hour, at most
   10 slots (§6.6).
2. `always_on`: owner only, through the API.
3. Webhook senders that don't retry: documented, with `always_on` recommended; no body queuing.
4. Cancelled-sleep back-off: moot (no handshake; a failed confirmation simply starts over).
5. Scale-up after older deployments drain: done after the wake loop (§6.8); the CP logs how long each wait took.
   Wakes right after a sleep skip it (the wake fast path, §6.8).
6. Dialling the task's IP directly: only if Cloud Map's lag dominates in the canary.

## 7. IAM

**Per-app task role** `easier-<env>-app-<short_id>-ecs`:
- trusts `ecs-tasks.amazonaws.com` (with `aws:SourceAccount`), boundary attached, tagged `easier-app-id`;
- inline policy: `elasticfilesystem:ClientMount` and `ClientWrite` on the env file system, with the condition
  `elasticfilesystem:AccessPointArn = <its access point>`;
- the boundary gains those two actions on the env file system, never `ClientRootAccess`.

**Shared execution role** `EasierAppTaskExecRole-<env>`:
- ECR pull on `apps` (app image) and `runtime-shim` (sidecar);
- `ecr:GetAuthorizationToken`;
- `logs:CreateLogStream` / `PutLogEvents` on `/easier/<env>/apps/*`.

**Env/CP role additions**:

| Actions | Resource | Conditions |
| --- | --- | --- |
| `ecs:RegisterTaskDefinition` | `task-definition/easier-<env>-app-*:*` | `aws:RequestTag/easier-app-id` present; `NumericLessThanEquals ecs:task-cpu 256`, `ecs:task-memory 2048`; `BoolIfExists ecs:privileged false` |
| `ecs:CreateService`, `ecs:UpdateService` | `service/easier-<env>/easier-<env>-app-*` | `ArnEquals ecs:cluster`; `NumericLessThanEqualsIfExists ecs:task-cpu 256`, `ecs:task-memory 2048`; `BoolIfExists ecs:enable-execute-command false`; `ArnLikeIfExists ecs:task-definition …:task-definition/easier-<env>-app-*` |
| `ecs:DescribeServices` | the same service ARNs | `ecs:cluster` |
| `ecs:ListTasks` | `*` | `ArnEquals ecs:cluster` |
| `ecs:DescribeTasks`, `ecs:StopTask` | `task/easier-<env>/*` | `ArnEquals ecs:cluster`; `StringLike aws:ResourceTag/easier-app-id *` (tasks inherit the service tags via `propagateTags`) |
| `ecs:TagResource` | — | `StringEquals ecs:CreateAction` (CreateService, RegisterTaskDefinition) |
| `ecs:DescribeTaskDefinition` | `*` | none possible |
| `iam:PassRole` | the `-ecs` task roles and the shared execution role | `iam:PassedToService = ecs-tasks.amazonaws.com` |
| `elasticfilesystem:CreateAccessPoint` | the env file system | `aws:RequestTag/easier-app-id` present |
| `elasticfilesystem:TagResource` | — | `elasticfilesystem:CreateAction` |
| `elasticfilesystem:DescribeAccessPoints` | — | — |
| `servicediscovery:CreateService`, `GetService`, `TagResource` | — | `servicediscovery:NamespaceArn` = the env namespace |
| `logs:GetLogEvents` | `/easier/<env>/apps/*` | — |

- The `…IfExists` variants let a desired-count-only `UpdateService` (no task definition, CPU or Exec in the request)
  pass.
- `iam:CreateRole` / `PutRolePolicy` are already covered by the boundary-conditioned statement.
- **Canary-tested**:
  - `RegisterTaskDefinition` and `CreateService` with the scoped ARNs and tags (including a refused privileged
    registration);
  - desired-count-only `UpdateService`;
  - `DescribeServices`, `ListTasks`, `DescribeTasks`, `StopTask`.

**IAP**: nothing new.

## 8. Networking, cost, limits

**Networking**:
- Public subnets, public IP. `AppComputeSecurityGroup`: ingress **8088** from the IAP SG only; egress open (as on
  Lambda).
- EFS is reached through `EfsSecurityGroup`.
- The IAP's ALB has a 60 s idle timeout, which bounds IAP-side waits; streaming responses keep the connection active.

**Cost** (eu-west-1, ARM, 0.25 vCPU / 0.5 GB):

| Item | Cost |
| --- | --- |
| Always on (4b.1), including the sidecar (same task) and the public IPv4 | ≈ $0.015/h ≈ **$11 per app-month** |
| EFS | ≈ $0.33/GB-month; backups ≈ $0.06/GB-month |
| Per environment | Route 53 private zone ≈ $0.50/month |

**Limits**: §4. The 64 vCPU quota isn't binding.

## 9. Migration and rollout

- No SQLite release was ever accepted in production, so nothing needs migrating. `db_engine=sqlite` stays sticky.
- **CFN**:
  - control plane: `ContainerRuntime = disabled | ecs` and `ContainerRuntimeAllowlist` (required; empty = nobody,
    `*` = everyone), plus `EASIER_CONTAINER_*` settings;
  - data plane: phase A, then the namespace, roles and phase B (§12).
- **Runtime shim**:
  - `RuntimeShimVersion ≥ 0.2.0` (proxy, healthcheck, writer lock) is a prerequisite. The CP refuses to start with
    `ContainerRuntime=ecs` unless its `EASIER_RUNTIME_SHIM_VERSION` is ≥ 0.2.0.
  - The CP passes that version to every build (CodeBuild `SHIM_IMAGE` override), so the CP config is the one source of
    truth, and records it as `release_builds.shim_version`.
  - Container deploys of builds wrapped with an older shim are refused ("redeploy to rebuild").
  - The sidecar uses the same shim version as the build.
- Disabled, or the owner not allowed: the existing 422.
- Canary on the smoke account, then `*`.

## 10. Canary checklist (4b.1)

- [ ] **Phase A**: the IAP runs without `/data` (static, Lambda, auth, webhooks); EFS `ClientConnections` = 0.
- [ ] **Phase B, before any app task**:
  - [ ] anonymous / userspace NFS mount denied;
  - [ ] mount without an access point denied;
  - [ ] another app's access point denied;
  - [ ] the app's own access point works;
  - [ ] **AWS Backup restore works under phase B** (restore drill).
- [ ] **Routing**:
  - [ ] wrong app → 421;
  - [ ] **stale serving token → sidecar 503 "updating"**;
  - [ ] **the IAP retries only on a pre-forward marker or a dial failure, and only `GET`/`HEAD`/`OPTIONS`**;
  - [ ] a sidecar 502/504 after forwarding carries no marker;
  - [ ] a forged marker from the app is stripped;
  - [ ] a `POST` (with and without `Idempotency-Key`) is never replayed.
- [ ] **Hardening**: `NET_RAW` dropped (a raw socket from the app fails); the app can't reach 8088 from outside the
  task.
- [ ] **Stopping**: forced slow shutdown → `StopTask` after the 5-minute deadline; never started while a task is
  STOPPING.
- [ ] **Starting fast-fail**: a bad image → fails at once on `CannotPullContainerError`; an access point problem → fails
  at once on `ResourceInitializationError`; a crashing app → fails on its second task stopped with a failure stop code. A CP-initiated stop doesn't count.
- [ ] **IAM**:
  - [ ] scoped `RegisterTaskDefinition` / `CreateService` succeed, and a privileged registration is refused;
  - [ ] desired-count-only `UpdateService`, `DescribeServices`, `ListTasks`, `DescribeTasks`, `StopTask` succeed.
- [ ] **Writer lock**:
  - [ ] a forced overlap (`UpdateService` to desired 2 behind the CP's back) → the second task waits;
  - [ ] a heartbeat stall (simulated blocked fsync) → the watchdog kills the process group;
  - [ ] **no false positive** under a burst of large `fsync`s (if it fires, raise the default before GA).
- [ ] **Running but dial fails** → "restarting" page; the state is corrected on the next pass.
- [ ] **Deploy failure** restores the previous release with diagnostics; a first-release failure → stopped with
  `last_error` and its capacity released.
- [ ] **Rollback** to an earlier container release serves a fresh revision (new token, current secrets) after one cold
  start.
- [ ] **Static deploy** of a container app → the task is stopped and the slot released.
- [ ] **Capacity**: the 4th app of one owner gets 409; the reservation is released only after confirmed STOPPED.
- [ ] **WAL investigation** (not supported; result documented). **Cold start** p50/p95.

## 11. Out of scope / follow-ups

- 4b.2 (§6, after re-review).
- Secrets Manager for app secrets.
- Fargate Spot.
- SOCI and `warm_schedule`.
- Platform-coordinated SQLite backups.
- Friendly failure classification.
- Purging after delete.
- SQLite inspector for container apps.
- A restore UI and an admin API for holds.
- More than 0.25 vCPU.
- Private subnets.
- Postgres.
- Cross-runtime rollback.
- Re-registration of missing task definitions.
- WAL support.

## 12. Implementation plan (4b.1, ordered)

1. **EFS phase A**: data-plane template (IAP without EFS, SG rule removed, `/tmp` storage dir). IAP Go test: S3 mode
   never touches `StorageDir`.
2. **Canary phase A**: the IAP works; EFS `ClientConnections` = 0 for 24 h. This gates step 3.
3. **Data-plane step** (one stack update, before any app task):
   - EFS **phase B** policy and backup policy;
   - Cloud Map namespace (SOA TTL 5);
   - shared execution role, boundary EFS statements, env-role statements (§7);
   - `AppComputeSecurityGroup` ingress → 8088;
   - outputs.
   - Validate and cfn-lint. Canary the phase-B denials and the Backup restore drill.
4. **Runtime shim 0.2.0**:
   - `proxy`: token check, 421/503 with the marker, marker stripping, streaming, loopback health;
   - `healthcheck`;
   - writer lock with a versioned format, configurable timeout, independent watchdog and process-group kill.
   - Go tests:
     - token and app mismatch (marker present), a 502 after forwarding (no marker);
     - a forged marker stripped;
     - a WebSocket/SSE stream held open more than 2 minutes;
     - lock contention between two processes;
     - a watchdog kill when the heartbeat write blocks, with the threshold configurable;
     - an old-format lock file read by the new shim and vice versa.
5. **aws-reconciler**: ensure the task role, access point (available), Cloud Map service and ECS service; register
   the task definition (app image plus sidecar at the given shim version); update the service (incl.
   `forceNewDeployment`); list/describe/stop tasks; logs. FakeEcs for tests.
6. **CP store**:
   - `container_services`, `container_task_defs`, `runtime_capacity` tables; `release_builds.shim_version`;
   - generalised `markFailed` fence;
   - tier selection; `routeRecord` `container_host` / `container_state` / `serving_token`, and `lambda_arn` only for
     `serverless`;
   - 413 guard for both runtimes.
7. **CP `ContainerRuntime`**:
   - the transition table (§3);
   - deploy/restore/config/rollback/stop ops;
   - fast-fail and the 10-minute ceiling;
   - diagnostics;
   - capacity (§4), maintenance hold (guarded script), quarantine/delete;
   - allowlist; deploy pipeline branch.
   - FakeEcs tests, one per transition-table row, including:
     - STOPPING ≠ STOPPED;
     - the `StopTask` deadline;
     - a stale `UpdateService` corrected and its token mismatch;
     - **resume with a persisted ARN** (no second registration);
     - **drift re-apply** (same revision and token);
     - **rollback-then-serve** (fresh revision, new token, the route advertises it only after completion);
     - one op at a time (a deploy during a rollout queues; latest wins; `stop` pre-empts);
     - fast-fail ignores CP- and scheduler-initiated stops;
     - leaving the container tier (static deploy → stop → capacity released);
     - refusal of builds with an old shim;
     - force-new after FAILED;
     - the second-stopped-task and `CannotPull` fast-fails;
     - crash/resume, supersession, first-deploy failure;
     - capacity release on any settle at desired 0 after STOPPED (incl. a failed first deploy), kept during a hold.
   - Postgres race tests.
8. **IAP**:
   - `RouteRecord` container fields;
   - `container.go`: per-app transports (keep-alive for `GET`/`HEAD`/`OPTIONS`, no keep-alive for other methods),
     the target header, retry only on the pre-forward marker or a dial failure and only for `GET`/`HEAD`/`OPTIONS`.
     Tests prove a `POST`, with or without `Idempotency-Key`, is delivered at most once;
   - updating/restarting/failed pages;
   - running-but-dial-fails → restarting.
9. **Clients, CP template, operations runbooks, `scripts/ops/container-hold.ts`.** Canary 4b.1 (§10), then `*`.
10. **4b.2**: re-review §6, then implement.
