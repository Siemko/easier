# Data retention: purging deleted apps, and the audit log's retention

Two promises the privacy policy makes, and the numbers it states (change them only together with it):

| | Retention |
| --- | --- |
| A **deleted app's runtime data** (code, files, SQLite data, secrets, logs, images) | removed **30 days** after the app was deleted |
| The **audit log** (`audit_events`: who did what to an app or account) | kept **1 year** (365 days), then deleted |

Until the 30 days are over a deleted app is only hidden: a PR preview deleted by its PR's closing is restored when the PR
reopens, with its data. After the purge it can never be restored.

## Purging a deleted app

`app-purge.ts` (`AppPurger`), once an hour (first pass 5 minutes after a task starts; every task runs it, the claims
in the database keep them apart). It takes the apps with `state = 'deleted'`, `deleted_at` at least 30 days old and
`purged_at = 0`, the longest deleted first, 10 per pass. Apps deleted before deletion times were recorded
(`deleted_at = 0`, no `app.deleted` event) are never selected: their age is unknown (purge one by hand, below).

**Not purged:** an app under review: an operator's hold (`operator_quarantined`), an unresolved content flag or an open
abuse report (the same holds that keep a deleted app's name, `Apps.nameHold`). It is purged after the hold is released.
A purge that already began carries on.

**The purge's steps**, in this order, each idempotent (what is gone already counts as done) and recorded in
`app_purges.done_json`, so a retry resumes after the last one done:

| Step | What | When |
| --- | --- | --- |
| `ecs-service` | `DeleteService` (forced), then fails until none of its tasks is still running | container apps |
| `wipe-access-point` | a one-off Fargate task (family `easier-<env>-app-<id>-wipe`, busybox `find /data -mindepth 1 -delete`) mounts the app's own access point as its own task role and empties it; EFS can't be emptied through its API | container apps with an access point |
| `access-point` | `DeleteAccessPoint` (only after the wipe succeeded; the empty directory `/app-data/<app id>` stays) | same |
| `discovery-service` | Cloud Map service `app-<short id>` | container apps |
| `task-definitions` | every recorded revision is deregistered, then deleted (a revision's environment holds the app's secrets) | container apps |
| `task-role` | the role `easier-<env>-app-<short id>-ecs` and its inline policy | container apps |
| `lambda-function` | `DeleteFunction` without a qualifier: the function, all its versions and aliases | apps that had a function |
| `lambda-role` | the role `easier-<env>-app-<short id>` and its inline policy | same |
| `log-group` | `/easier/<env>/apps/<app id>` | either of the above |
| `images` | the app's images `<app id>-<release id>` in the apps repository (server releases only) | |
| `objects`, `control-documents` | `apps/<app id>/` (files, database backups, releases) and `control/apps/<app id>/` (secrets and configuration) in the data bucket | with a data bucket |
| `local-storage` | `<storage dir>/apps/<app id>` of the control plane: everything of a local runtime (its `data/app.db`, logs, releases, secrets and configuration without a bucket) | always |

Then `apps.purged_at` is set, `app.purged` is audited (with the steps) and the progress row is deleted. The app's own row
stays (id, owner, name tombstone, release metadata, the audit events until they expire): billing and abuse handling need
it.

**Restoring after the purge is impossible.** The purge's first step sets `apps.purge_started_at` in the same statement
that checks the app is still deleted with its grace period over, under the row's lock. From then on `Apps.setState`
(the only way out of `deleted`, used by a reopened PR's claim) refuses the app, its name is free
(`Apps.nameHold`), and a reopened PR gets a **new** preview (`PrPreviews.claim`). A restore that commits first leaves
the purge nothing to claim (it logs nothing and the app is simply not purged).

**Failures never crash the pass and never lose data.** A step that throws (a denied permission, ECS still stopping the
tasks, AWS unavailable) leaves the app unpurged and unrestorable, records `attempts`, `last_error` and `retry_at`
(10 minutes, doubling per failure up to 6 hours), logs `[app-purge] purging <slug> (<id>) failed …` and audits
`app.purge.failed` (once per distinct error). The access point is never deleted before the wipe succeeded.

### What the AWS side needs

The deletes are made as the data plane's `ControlPlaneRole` (the role the runtimes already use), through the
aws-reconciler (`purgeAppResource`). The data-plane stack's **`AppDataPurge=enabled`** attaches the managed policy
`EasierControlPlaneAppDataPurge-<env>` to it:

| Statement | Action | Scope |
| --- | --- | --- |
| `PurgeAppFunctions` | `lambda:DeleteFunction` | `function:easier-<env>-app-*` |
| `PurgeAppRoles` | `iam:DeleteRolePolicy`, `iam:DeleteRole` | `role/easier-<env>-app-*` tagged `easier:managed=true` |
| `PurgeAppLogGroups` | `logs:DeleteLogGroup` | `/easier/<env>/apps/*` |
| `PurgeAppServices` | `ecs:DeleteService` | the environment's cluster, `easier-<env>-app-*` |
| `PurgeAppTaskDefinitions` | `ecs:DeregisterTaskDefinition`, `ecs:DeleteTaskDefinitions` | `task-definition/easier-<env>-app-*:*` |
| `RunAppWipeTasks` | `ecs:RunTask` | only `task-definition/easier-<env>-app-*-wipe:*`, in the environment's cluster |
| `TagAppWipeTasksOnCreate` | `ecs:TagResource` | `task/easier-<env>/*`, only as `RunTask` creates it |
| `PurgeAppAccessPoints` | `elasticfilesystem:DeleteAccessPoint` | access points tagged with an `easier-app-id` |
| `PurgeAppDiscoveryServices` | `servicediscovery:DeleteService` | Cloud Map services tagged with an `easier-app-id` |
| `PurgeAppImages` | `ecr:BatchDeleteImage` | the apps repository |

Nothing else is new: registering the wipe task definition, passing the app's roles to it, describing and stopping its
task and deleting the app's S3 objects are covered by `RegisterAppTaskDefinitions`, `PassAppRolesToEcsTasks`,
`InspectAndStopAppTasks` and `ManageEnvDataBucket`. The control-plane stack's task role gets nothing. The wipe task pulls
`public.ecr.aws/docker/library/busybox:1.37.0` (public subnet, public IP, like every app task); another image can be set
with `EASIER_APP_PURGE_WIPE_IMAGE` in the task definition.

Because the data-plane change is IAM, an admin makes it (CI's service role can't). The purge **degrades safely until
then**: with the control plane's `AppDataPurge=enabled` and the permissions missing, AWS answers AccessDenied, the
control plane logs `… apply the data plane's AppDataPurge change set`, the app stays unpurged, and the purge retries
(growing delays, up to every 6 hours) until the permissions are in.

### Enabling it

1. **Deploy the release normally** (the Deploy workflow, `both`). Both templates gain `AppDataPurge` defaulting to
   `disabled`: the change sets contain no IAM change and CI accepts them. The migration adds `apps.purge_started_at`,
   `apps.purged_at`, the `app_purges` table and an index on `audit_events.created_at`. **The audit retention starts with
   the new control plane** (first pass 5 minutes after it starts; below). Purging stays off.
2. **Admin change set on the data-plane stack** with `AppDataPurge=enabled`, keeping every other parameter, with the admin
   service role ([Which service role](deploys-and-alerts.md)):

   ```bash
   export AWS_PROFILE=private AWS_REGION=eu-west-1
   aws cloudformation describe-stacks --stack-name easier-hosted-dev \
     --query 'Stacks[0].Parameters[].ParameterKey' --output json \
     | python3 -c 'import json,sys; keys = json.load(sys.stdin)
   print(json.dumps([{"ParameterKey": "AppDataPurge", "ParameterValue": "enabled"}]
                    + [{"ParameterKey": k, "UsePreviousValue": True} for k in keys if k != "AppDataPurge"]))' \
     > /tmp/dp-params.json
   aws cloudformation create-change-set --stack-name easier-hosted-dev --change-set-name admin-app-data-purge \
     --use-previous-template --capabilities CAPABILITY_NAMED_IAM --parameters file:///tmp/dp-params.json \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   aws cloudformation wait change-set-create-complete --stack-name easier-hosted-dev --change-set-name admin-app-data-purge
   aws cloudformation describe-change-set --stack-name easier-hosted-dev --change-set-name admin-app-data-purge \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   # Expect exactly: Add AppDataPurgePolicy; Modify ControlPlaneRole (ManagedPolicyArns).
   aws cloudformation execute-change-set --stack-name easier-hosted-dev --change-set-name admin-app-data-purge
   aws cloudformation wait stack-update-complete --stack-name easier-hosted-dev
   ```

   (Substitute the data-plane stack's real name if it differs.)
3. **Change set on the control-plane stack** with `AppDataPurge=enabled` (any parameter-only change set: it adds one
   environment variable, `EASIER_APP_PURGE=enabled`, so a new task definition and service rollout, no IAM), keeping every
   other parameter. Do it **after** step 2: before it the purge just fails with AccessDenied and retries.

   Apps deleted more than 30 days ago (the backlog) are then purged, 10 per pass, oldest first: they are what the
   30 days promise, but count them first
   (`SELECT COUNT(*) FROM apps WHERE state = 'deleted' AND deleted_at > 0 AND deleted_at < <now - 30 days in ms>`).

4. **Check it on one app** (the wipe task has not run against real AWS before this runbook; the unit tests fake AWS).
   Deploy a small SQLite app, write a row, delete it, back-date its deletion so the next pass takes it:

   ```bash
   # <id>: the app's id; backdates the deletion by 31 days (the grace period is 30)
   ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); await sql`UPDATE apps SET deleted_at = ${Date.now() - 31*86400000} WHERE id = ${"<id>"} AND state = ${"deleted"}`; process.exit(0)'
   ```

   The pass runs within the hour (5 minutes after a task starts). Check `[app-purge] purged <slug>` in the control
   plane's log, the audit event `app.purged` (`GET /v1/apps/<id>/logs`), no function, service, access point, task roles
   or log group left (`aws ecs describe-services`, `aws efs describe-access-points --query
   "AccessPoints[?Tags[?Value=='<id>']]"`, `aws logs describe-log-groups --log-group-name-prefix
   /easier/<env>/apps/<id>`), and the wipe task's run ended with exit code 0 (`aws ecs list-tasks --cluster easier-<env>
   --desired-status STOPPED --started-by easier-purge`, then `describe-tasks`; ECS forgets stopped tasks after about an
   hour). `[app-purge] … failed` and
   `app.purge.failed` say what to fix (below). If the first apps purged were the backlog, look at one of them the same way.

**Rolling back.** Set the control-plane stack's `AppDataPurge=disabled`: nothing more is purged. Apps already purged stay
purged (nothing restores them). The data-plane parameter can stay enabled, or be set to `disabled` by another admin change
set (it detaches and deletes the policy).

### Purging or checking one app by hand

```bash
# Why is a deleted app not purged yet?
ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT a.slug, a.state, a.deleted_at, a.purge_started_at, a.purged_at, a.operator_quarantined, a.content_flagged_at, p.attempts, p.retry_at, p.last_error, p.done_json FROM apps a LEFT JOIN app_purges p ON p.app_id = a.id WHERE a.id = ${"<id>"}`); process.exit(0)'
```

An app deleted before deletion times were recorded (`deleted_at = 0`) is never selected; if its deletion time is known,
set `deleted_at` to it (the next pass takes it); `deleted_at` is also what moves the purge for any app, so to purge one now
set `deleted_at` to a date more than 30 days ago (this is what the drill does). A failure's retry can be hastened with
`UPDATE app_purges SET retry_at = 0 WHERE app_id = '<id>'`.

| Log line / `last_error` | Cause and fix |
| --- | --- |
| `… AccessDenied … not authorized to perform: <action>` and "apply the data plane's AppDataPurge change set" | the data-plane stack's `AppDataPurge` isn't enabled yet, or the policy lacks the action named: step 2 |
| `N task(s) of … are still stopping` | ECS is still stopping the service's tasks; retried in 10+ minutes, no action needed |
| `the wipe task failed (exit N): …`, `ECS did not start the wipe task: …`, `the wipe task did not finish in time` | the one-off task couldn't mount or empty the access point, or pull its image (check egress to `public.ecr.aws`, or set `EASIER_APP_PURGE_WIPE_IMAGE`); its stopped task shows the reason (`aws ecs list-tasks --cluster easier-<env> --desired-status STOPPED --started-by easier-purge`) |
| `the app has a container service but the container runtime isn't configured here` | this control plane has `ContainerRuntime` off but the app has a container service: enable it, or the data stays |
| `refusing to delete objects under …` | a bug: the prefix guard refused an app's prefix; nothing was deleted |

### What a purge does not remove

- **AWS Backup copies of the EFS file system** (daily, kept 35 days): a purged container app's data can still be in a
  backup for up to 35 days after the wipe. They are not restored for anyone but an operator ([containers.md](containers.md)).
  State this in the privacy policy as "within 35 days".
- The app row, its release metadata and its audit events (until they expire, below), and billing records.
- Apps under review, apps with no recorded deletion time, and (in the purge's code) apps of other environments.
- S3 versions: the data bucket is not versioned, so deleting the objects removes them.

## Audit retention

`audit-retention.ts` (`AuditRetention`), once an hour (first pass 5 minutes after a task starts), deletes every
`audit_events` row with `created_at` older than **365 days**: `DELETE … WHERE id IN (SELECT id … ORDER BY created_at
LIMIT 1000)`, at most 100 batches per pass (a big backlog is worked off over several passes), on SQLite and Postgres,
through an index on `created_at`. Events of an app under review (above) are kept until it is released. The period is
`AUDIT_RETENTION_DAYS` (365) in the code; `EASIER_AUDIT_RETENTION_DAYS` overrides it in the task definition (`0` or `off`
turns retention off). It is not a stack parameter: the privacy policy promises the year.

What reads `audit_events`, and what it loses once events are gone:

| Reader | Effect of deleting events older than a year |
| --- | --- |
| `GET /v1/apps/:id/logs`, the dashboard's activity | shows the last 200 events: nothing older than a year |
| Activation funnel (`funnel.ts`, `funnel.md`) | replays sharing, state, deletion and rollback events for sign-up cohorts of at most 52 weeks: a cohort's events are all younger than a year, so the report is unchanged |
| `Activation.firstRun` (a user's first share, in the template checklist) | for an account older than a year the first share is missing, so the checklist may show "not shared yet" |
| Container usage estimate (`usage-estimate.ts`, `scripts/ops/usage-estimate.ts`) | replays an app's lifecycle events up to the month's end: a container app with no lifecycle event for a year is estimated as not running before its next one (the container runtime is newer than that: this starts to matter in 2027) |
| `scripts/ops/dataplane-token.ts` status | "Last recorded secret write" is missing when the token wasn't rotated for a year |
| Abuse handling (`abuse.md`) | an app under review keeps its events; the events of one released earlier are gone after a year |
| `apps.deleted_at` | its own column (backfilled once from `app.deleted` events by the migration): nothing reads the event for it |

To see what the next pass takes:

```bash
ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT COUNT(*) FROM audit_events WHERE created_at < ${new Date(Date.now() - 365*86400000).toISOString()}`); process.exit(0)'
```

Deleted events are not recoverable except from the database's own snapshots: take one before the first pass on an
environment with a long history if the events might be needed ([Control-plane database](database.md)).
