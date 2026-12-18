# SQLite, Streamlit and Gradio apps on ECS Fargate + EFS

Design: [`docs/design/4b-ecs-efs.md`](../design/4b-ecs-efs.md) (4b.1, always on). With `ContainerRuntime=ecs` on the control-plane stack, server
apps go to the container tier when they use SQLite, or are Streamlit or Gradio apps (they need WebSockets, which Lambda
can't serve), and are built like Lambda apps and run as one ECS Fargate task each (public subnet, ingress only from
the IAP on 8088), with `/data` on the app's own EFS access point (`/app-data/<app_id>`, uid/gid 1000, IAM + TLS). The
task is 0.25 vCPU / 512 MiB, or 0.5 vCPU / 1 GB and 1 vCPU / 2 GB with `resources.memory = "1gb"` / `"2gb"` in
`easier.toml`. The app gets `EASIER_DATA_DIR=/data` and `EASIER_DB_PATH=/data/app.db`, and **must listen on `$PORT`
(8080)**: the task's health check calls it there (after a 3-minute start period), and an app that fails its health
checks once, or exits twice, while starting fails the deploy.
`apps/control-plane/src/container-runtime.ts` converges each app's service from `container_services`:

- every change (deploy, config/secret change, rollback, restore, resume) registers a fresh task definition revision
  and goes stop → confirmed STOPPED → start, so the app is down for one cold start (the IAP shows an auto-refreshing
  "Updating" page, 503). A deploy or rollback goes live (becomes the app's active release) only once its task is
  healthy; one that fails to start restores the previous release with a fresh revision, and the status says
  "Deploy of release #N failed. Restored release #M; the app was unavailable from t1 to t2", with the raw ECS
  diagnostics and the app's redacted log tail for editors;
- the task's proxy sidecar (`runtime-shim proxy`) only serves requests the IAP addressed to the revision the route
  advertises (`X-Easier-Target: <app_id>.<serving_token>`); the shim takes the writer lock `/data/.easier/writer.lock`
  before starting the app (defence in depth against two tasks writing at once; its watchdog kills the app when
  heartbeats stall for `EASIER_CONTAINER_WRITER_LOCK_STALL`, default 30 s);
- the shim is PID 1 of the app container (the task definition doesn't set `initProcessEnabled`: the restart's stray
  detection needs the app's orphans to land on the shim). From shim 0.3.1 it also reaps them: an orphan (a process
  whose parent exited, like `sh -c 'cmd &'` or a helper that daemonises) is collected as soon as it exits, so a
  long-running app that shells out no longer fills the task's PID limit with `<defunct>` processes. A child whose own
  parent is still running is that parent's to wait for, as everywhere. Details in [the runtime shim's
  restart and reaping notes](lambda.md#how-python-apps-start);
- one op at a time per app: ops arriving meanwhile queue (the latest deploy/rollback/resume wins; a config change only
  fills an empty slot); quarantine, delete and a static deploy stop the task at once;
- caps: 25 container apps (a database, Streamlit or Gradio) per environment (409 `container_capacity_reached`) and the owner's plan's
  `awake_containers` across environments (3 on the free plan; 402 `quota_exceeded`, see [quotas.md](quotas.md)); a
  slot is reserved before the first boot and released once the task is confirmed STOPPED at desired 0 (and the
  reservation is at least 2 minutes old);
- a wake right after a sleep (the same revision; the service's deployment the only one, at 0, every task STOPPED)
  scales that deployment 0 → 1 with one count-only call (the wake fast path; `app.woke` records `path: fast`). Its
  earlier tasks don't count (only those created after the confirmed STOPPED), and it completes once its task is
  HEALTHY in ECS and Cloud Map's DNS answers it (below; in ECS alone when Cloud Map can't be read). A failed fast
  wake's retry forces a new deployment;
- every other start creates exactly one ECS deployment and one task: a forced new deployment of the target revision at
  desired 0, marked in the database before it is sent (if its outcome is lost, the app goes back through confirmed
  STOPPED instead of being started again blind), then a desired-count-only scale of that deployment to 1 once every
  task of other deployments is down (STOPPED or DEPROVISIONING, whatever ECS's desired status for it; StopTask after
  5 minutes), and once no older deployment is ACTIVE (up to 2 minutes, then anyway: a scale-up next to one makes ECS
  launch the task from that deployment, as every wake did in the cp-v0.1.31 canary). After the scale-up, a task of
  another deployment whose app container never started, and that ECS is stopping or an older deployment launched, is
  waited out for up to 90 s, within the start's 10-minute ceiling; any other (one whose app ran, even while ECS
  replaces it), one that comes to run, or one still meant to run after 90 s sends the start back through confirmed
  STOPPED. The completion log and `app.woke` report the gate and stray waits (`gate_s`, `stray_wait_s`). Only the
  deployment's own tasks count for fast-fail: the first stop for failed health checks fails the start, as does a
  second crash or any image pull / EFS setup error. The service counts as changed behind the control plane's back only
  when seen on two passes in a row. AWS rejecting the start (a 4xx, throttling included) is reported and retried with
  backoff, and fails the start after 5 attempts; every start attempt is bounded by 10 minutes, round trips through
  stopping included. A start completes once the deployment's only task is RUNNING and HEALTHY and Cloud Map's DNS
  answers it, which is what the IAP dials: the task is HEALTHY in Cloud Map, or it is the service's only registered
  instance (Route 53 answers a MULTIVALUE name's records even when none is healthy; Cloud Map's HEALTHY trails ECS's by
  ~40–55 s). Env role: `servicediscovery:GetInstancesHealthStatus`; without it, once ECS calls the deployment
  COMPLETED. A deployment ECS fails after that restores the app through confirmed STOPPED.
  Pending starts are polled every 3 s ± 0.5 s (at most 8 at once per control-plane task, others every 5 s); the
  scale-up follows the new deployment in the same pass when nothing else runs and no older deployment is ACTIVE.
  ECS is also checked while an app is stopped, deleted apps included (every 1 to 10 minutes): a late or stale change
  that starts it again is undone and reported. Every phase transition and ECS write is logged at info level
  (`[container-runtime] <app>: …`) in the control plane's log group.

**Which releases run here.** `deploy.ts` (`publish`) puts a server release on the container tier when it uses SQLite
(`releaseDbEngine`), or needs WebSockets (`releaseNeedsWebSockets`, `store/releases.ts`): a Python release that
lists `streamlit` or `gradio` in `requirements.txt` or as a dependency in `pyproject.toml`, or imports either from a
top-level `.py` file. For `pyproject.toml`, only dependency entries count: `[project].dependencies`,
`[project.optional-dependencies]`, `[dependency-groups]`, Poetry's `[tool.poetry.dependencies]` and
`[tool.poetry.group.*.dependencies]`, and uv's and PDM's dev dependencies; a project name, description, keywords or
tool setting that merely mentions them doesn't. Imports are read from code only, so a docstring, string or comment
that says `import streamlit` doesn't count. Known gap: `uv.lock`, `Pipfile` and `setup.py` aren't read.

Both need the container runtime and the owner on `ContainerRuntimeAllowlist`; otherwise the deploy is refused before
anything is created (422 `persistent_storage_unavailable` for SQLite, 422 `websocket_runtime_unavailable` for
Streamlit and Gradio). **An app already on the container tier stays on it for every server release**: a Lambda
release would leave its task (and its capacity slot) running, because only a static deploy stops it. So when the app's
owner can no longer use containers (off the allowlist, a new owner, or the container runtime off), a server release
that would have gone to Lambda (no SQLite, no Streamlit or Gradio) is refused with 422 `container_runtime_unavailable`
instead of being moved silently; a static deploy still works and stops the task. A rollback from a container app to a
Lambda release is refused (409 `cross_runtime_rollback`: redeploy it).

Apps without SQLite are container apps like the others: `db_engine` stays `none` (so the IAP's per-app SQLite request
queue doesn't apply), they get the same `/data` access point and environment (unused), the health check GETs `/` on
`$PORT` (Streamlit answers 200), and they hold a capacity slot, count against the plan's `awake_containers` while
awake (409 `container_capacity_reached`, 402 `quota_exceeded` when none is left) and sleep after 60 idle minutes like
the rest. An existing Lambda app redeployed with Streamlit moves to containers: the capacity is reserved at deploy
time and the Lambda release keeps serving until the new one is live; if the reservation is refused, the app stays on
Lambda. Streamlit must start with `--server.port $PORT --server.address 0.0.0.0` (the builder's job).

**Sleep and wake (4b.2).** The control-plane parameter `ContainerSleep` sets the mode:
- `shadow`: the control plane only records when each app would sleep;
- `enabled`: it puts apps to sleep, but only those of the owners in `ContainerSleepAllowlist` (comma-separated
  emails, `*` for everyone; required). Other owners' apps behave as in shadow.

The IAPs on ECS register on their stream connection and report per-app activity every minute
(`POST /v1/dataplane/environments/<env>/activity`).

- **Sleep.** After 60 minutes without requests (10 after a deploy, rollback, resume or operator wake of a sleeping
  app, until its first request), every IAP's next report must confirm it. One transaction then turns the route
  `asleep` and starts a `sleep` op, which stops the task 5 s later. Failed and restarting apps sleep too.
  - Before any sleep, every running task of the IAP service must be a fresh, verified member, and no retired member
    may still report.
  - `always_on` apps never sleep. Config and secret changes don't wake an app; they apply at its next start.
- **Wake.** A request the IAP would serve asks the control plane to wake the app
  (`POST /v1/dataplane/environments/<env>/apps/<id>/wake`). The control plane reserves a capacity slot (409
  `too_many_awake_apps` when the caps are full) and queues a `wake` op. The op reuses the revision the app served
  before it slept, unless its release or environment changed.
  - **Anonymous visitors** of public apps have budgets: 6 wakes per app, 3 per visitor address across apps, 300 per
    environment, per hour each, and at most 10 awake slots in total.
  - **No request is held.** Browsers get a Starting page that polls `/__easier/status`, then loads the app with a
    GET. A browser form POST is therefore not sent again; the visitor submits it once more. Everything else gets 503
    `{"error":"app_starting"}` with `Retry-After` (15 s; WebSockets 10 s, webhooks 30 s). Every response the IAP
    makes for a request the app never saw carries `X-Easier-Undelivered: 1`; it's stripped from
    every app response.
  - **A failed wake** is retried once if the infrastructure failed (image pull, task setup, ECS, timeouts). Then the
    app goes back to sleep, and wakes are refused for 5 minutes, doubling up to 30. A deploy, rollback or resume ends
    the cooldown.
- **Run Now** wakes the app, waits until it runs, then sends the cron, all within 120 s. Otherwise it answers 504
  and nothing ran.
- **Always on.** The owner keeps an app awake from the app's Settings in the dashboard, with
  `easier always-on <app> on|off`, or with `PUT /v1/apps/<id>/always-on {"always_on": true}` (agents are refused): it
  never sleeps and holds one of the owner's slots (402 `quota_exceeded` when the plan's are used up, 409 when the
  environment's are).
- **Observability.** The editor status shows `runtime.sleep` (decision, `blocked_by`, `sleeps_in_s`, `asleep_since`)
  and `wake_failed_until`. Decision changes are logged as `[container-sleep] <app>: …`, and the audit log records
  `app.slept`, `app.woke` (trigger and wake duration), `app.wake_failed` and `app.wake_refused`. Every sleep, or
  would-be sleep in shadow mode, is a `container_sleep_shadow` row, closed by the first request or start after it.
  When an app's effective mode changes (shadow ↔ enabled, or the allowlist), an open would-be sleep closes as
  `mode_change` and the decision starts over; a real sleep is never reset.
- **Alarms.** Failed and slow wakes alarm the alerts topic: see [Wake alarms](wake-alarms.md).

SQLite's default rollback journal is supported; WAL is not (4b.1). Migrations must be backward-compatible: a failed
deploy or a rollback runs the previous release against a possibly newer schema.

Enabling it (after the IAP stopped using EFS, i.e. EFS `ClientConnections` = 0):

1. Publish `runtime-shim-0.3.2` ([Server apps on AWS Lambda](lambda.md)) and the control-plane and IAP images with container support.
2. Update the data-plane stack (EFS policy without Allow, backups, Cloud Map namespace `easier-<env>.internal`, the
   shared task execution role, env-role permissions, SG port 8088, `IapImageUri` with the new IAP). Check that a mount
   without an access point, or through another app's, is denied, and do the restore drill below once.
3. Update the control-plane stack with `RuntimeShimVersion=0.3.2`, `ContainerRuntime=ecs`,
   `ContainerRuntimeAllowlist` (owner emails or `*`; empty is refused) and the data plane's outputs
   `AppComputeSecurityGroupId`, `AppServiceNamespaceId`, `EfsFileSystemId`. The control plane refuses to start with
   `ContainerRuntime=ecs` unless the shim version is at least 0.2.0; releases built with an older shim can't be
   deployed to or rolled back on ECS ("redeploy to rebuild").

## Maintenance hold and restoring an app's data

`scripts/ops/container-hold.ts` sets an app's maintenance hold directly in the control plane's database (there is no
admin API): the app is stopped once its current op settles, keeps its capacity slot, and deploys wait until the hold
is cleared. It refuses apps that aren't container apps and records `app.maintenance_hold.on|off` in the app's audit
log. In production, run it as a one-off task of the control plane's task definition (it has `DATABASE_URL` and can
reach the database):

```bash
hold() {  # hold <app id or slug> --on|--off|--status
  aws ecs run-task --profile private --region eu-west-1 --cluster easier-hosted-dev --launch-type FARGATE \
    --task-definition easier-hosted-dev-cp \
    --network-configuration "awsvpcConfiguration={subnets=[subnet-0a6971c6e8d872095],securityGroups=[<CpTaskSecurityGroup id>],assignPublicIp=ENABLED}" \
    --overrides "{\"containerOverrides\":[{\"name\":\"control-plane\",\"command\":[\"bun\",\"scripts/ops/container-hold.ts\",\"--app\",\"$1\",\"$2\",\"--operator\",\"$(git config user.email)\"]}]}"
}  # output: the control plane's log group, stream cp/control-plane/<task id>
```

**Sleep modes.** Flip `ContainerSleep` on the control-plane stack (`shadow` → `enabled`) together with
`ContainerSleepAllowlist`: the smoke account's email first, then `*`. The default stays `shadow` in deploys. **Production state (2026-12-12): `enabled` with `*`**, after the wake canaries and the wake alarms
([wake-alarms.md](wake-alarms.md)); to stop new sleeps without leaving enabled, set the allowlist back to an email. Every IAP
must run a version that wakes apps (reports `wake: 1`); until then sleep stays blocked (`member_cannot_wake`).

As an admin, use a change set that keeps every other parameter. Pass the control-plane template of the live deploy
(the commit the Deploy workflow uploaded it for); it must already have `ContainerSleepAllowlist`. It's a parameter-only
change, inside the CI service role's limits:

```bash
AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev-cp \
  --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn \
  --template-url https://easier-cfn-artifacts-378529104742-euw1.s3.eu-west-1.amazonaws.com/templates/ci/<live commit sha>/easier-control-plane.yaml \
  --set ContainerSleep=enabled --set ContainerSleepAllowlist=smoke@smoke.invalid
```

Before going back from `enabled`, wake every sleeping app: `scripts/ops/container-wake.ts --all --operator <email>`,
run the same way as `hold` above. Each wake is audited (`app.wake.requested`).
- The caps apply and the failed-wake cooldown doesn't. An app it can't wake past the caps is reported, and the script
  exits non-zero.
- The script only queues the wakes. The running control plane's loop starts them within about 5 s, so its stack must
  still run.
- An app left asleep still wakes on its next request: the wake endpoint works in every mode.

**Wake fast path kill switch.** `--set WakeFastPath=disabled` (same command, with `--use-previous-template` once the
live template has the parameter) makes every wake force a new deployment again (`EASIER_WAKE_FAST_PATH=0`).

**Cloud Map only-instance kill switch.** `--set CloudMapOnlyInstance=disabled` (same command and conditions; default
`enabled`, which a CI deploy introducing the parameter takes) makes every start wait for Cloud Map's HEALTHY again,
~40–55 s after ECS's (`EASIER_CLOUDMAP_ONLY_INSTANCE=0`), instead of completing once the task is Cloud Map's only
instance. Independent of `WakeFastPath`. Use it when the symptom below shows. `app.woke` records how each wake
completed (`via`: `only_instance`, `cloud_map_healthy`, `deployment_completed`, `ecs_health_cloud_map_unreadable`;
`after_ecs_healthy_s`).
- **Symptom**: right after a wake the app answers with the IAP's "<app> is restarting" page, and the IAP's log group
  has `[iap] container dial to <app> (<host>) failed N s after the route became running; served the restarting page`.
- **Cloud Map DNS check** (from inside the VPC, as a one-off task like `hold` above): resolves the app's name every 2 s
  for 3 minutes. Start it, wake the app once the task runs, and meanwhile poll `aws servicediscovery
  get-instances-health-status --service-id <the app's Cloud Map service id>`. While the new task's instance is still
  UNHEALTHY (or Cloud Map answers `InstanceNotFound` before it registers), the name should already answer the task's
  IP once it is registered; ENOTFOUND/ENODATA after registration means the rule is wrong for this environment.

```bash
dnscheck() {  # dnscheck <app short id, e.g. 82da5d>
  local script="const d=require('node:dns').promises;for(let i=0;i<90;i++){const t=new Date().toISOString();await d.resolve4('app-$1.easier-hosted-dev.internal').then(a=>console.log(t,a.join()),e=>console.log(t,e.code));await Bun.sleep(2000)}"
  aws ecs run-task --profile private --region eu-west-1 --cluster easier-hosted-dev --launch-type FARGATE \
    --task-definition easier-hosted-dev-cp \
    --network-configuration "awsvpcConfiguration={subnets=[subnet-0a6971c6e8d872095],securityGroups=[<CpTaskSecurityGroup id>],assignPublicIp=ENABLED}" \
    --overrides "$(jq -nc --arg s "$script" '{containerOverrides:[{name:"control-plane",command:["bun","-e",$s]}]}')"
}  # output: the control plane's log group, stream cp/control-plane/<task id>
```

**Ghost IAP member** (sleep, shadow mode or later). Apps stay `sleep_blocked_by=stale_report`, and the control plane
logs `IAP <task id>: silent, and ECS lookup failed (…AccessDenied…); kept` for an IAP task that is gone. ECS forgets
stopped tasks after about an hour, and `DescribeTasks` on a forgotten task is denied by the tag condition instead of
answering MISSING, so the member is never retired. Check that the IAP service no longer runs it (`aws ecs list-tasks
--service-name easier-<env>-iap`), then run `scripts/ops/iap-retire.ts --task <arn> --retire --operator <email>
--reason "<why>"` the same way as `hold` above. It refuses a member that reported in the last 2 minutes, and records
`iap.member.retired` in the audit log under `env:<env>`.

**Deleting an app.** The app stops at once (its service goes to 0) and everything stays for 30 days, so a PR preview
deleted by its PR's closing comes back with its data when the PR reopens. After 30 days the control plane purges it
([Data retention](data-retention.md)): it deletes the service, empties the app's access point with a one-off task and
deletes the access point, the Cloud Map service, all task definition revisions, the task role and the log group, and
the app can no longer be restored. Until the data plane's `AppDataPurge` is enabled (an admin change set) the purge is
refused by AWS and retried, and the resources stay. The data can still sit in AWS Backup (35 days, below) after the wipe.

Restoring an app's data from AWS Backup (daily, kept 35 days):

1. `hold <app> --on`, then `hold <app> --status` until it reports `(confirmed STOPPED)`.
2. Start a partial restore of `/app-data/<app_id>` from the file system's recovery point into the same file system
   (`aws backup list-recovery-points-by-resource --resource-arn <file system ARN>`, then `aws backup
   start-restore-job` with `newFileSystem=false` and `ItemsToRestore=["/app-data/<app_id>"]`); it lands under
   `/aws-backup-restore_<timestamp>/`.
3. Create a temporary ops access point rooted at `/` with POSIX user uid/gid 0 (renaming entries under the
   root-owned `/app-data` needs it), and a role that may `ClientMount`/`ClientWrite`/`ClientRootAccess` only through
   that access point (app roles never get `ClientRootAccess`). Run a one-off task in `AppComputeSecurityGroup` (public
   subnet) with that role and the shared `EasierAppTaskExecRole-<env>`, logging to a group under
   `/easier/<env>/apps/` (the only prefix the execution role may write). In it: check
   `sqlite3 <restored>/app.db 'PRAGMA integrity_check'`, move `/app-data/<app_id>` aside, `cp -a` the restored tree into
   place (ownership stays 1000:1000), and remove the `/aws-backup-restore_<timestamp>` tree.
   Drill (2026-12-10): an AWS Backup partial restore into the same file system works under the access-point-only
   file-system policy; the restored database passed `integrity_check` and the app served the restored rows.
4. Delete the ops access point (and its role and task definition), `hold <app> --off`, and check the app.

Always on (4b.1), a container app costs about $11 per month at 0.25 vCPU / 512 MiB, $20 at 0.5 vCPU / 1 GB and $35 at
1 vCPU / 2 GB (eu-west-1, ARM, including the sidecar and the public IPv4 address), plus EFS storage.

Follow-ups (known gaps): apps never sleep yet (4b.2); secrets are task
definition environment variables (readable with `ecs:DescribeTaskDefinition` in the account, 4 KB in total); task
definition revisions of a live app are never deregistered (one per deploy, config change, rollback and restore);
a steady app's pass lists the service's STOPPED tasks too (it could skip that call while steady, halving its ECS
reads); a live SQLite backup is crash-consistent at best.
