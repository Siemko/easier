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
| `wipe-access-point` | a one-off Fargate task (family `easier-<env>-app-<id>-wipe`, busybox: `chmod -R u+rwX /data; find /data -mindepth 1 -delete; [ -z "$(ls -A /data)" ]`) mounts the app's own access point as its own task role and empties it; EFS can't be emptied through its API. The `chmod` makes read-only directories (a Go module cache, say) deletable, and the last test makes the task exit non-zero if anything is left (BusyBox `find -delete` can exit 0 after failing to remove something) | container apps with an access point |
| `access-point` | `DeleteAccessPoint` (only after the wipe task exited 0; the empty directory `/app-data/<app id>` stays) | same |
| `discovery-service` | Cloud Map service `app-<short id>` | container apps |
| `task-definitions` | **every** revision of the app's task definition families, `easier-<env>-app-<short id>` and its `-wipe` (found with `ListTaskDefinitions`, ACTIVE then INACTIVE, the family name matched exactly, not the revisions recorded in the database): ACTIVE ones are deregistered, then everything INACTIVE is deleted, 10 at a time. A revision registered just before a crash and never recorded still holds the app's secrets, and is found; one already deleted (a retry) isn't listed any more | container apps |
| `task-role` | the role `easier-<env>-app-<short id>-ecs` and its inline policy | container apps |
| `lambda-function` | `DeleteFunction` without a qualifier: the function, all its versions and aliases | apps that had a function |
| `lambda-role` | the role `easier-<env>-app-<short id>` and its inline policy | same |
| `log-group` | `/easier/<env>/apps/<app id>` | either of the above |
| `images` | the app's images `<app id>-<release id>` in the apps repository (server releases only) | |
| `objects`, `control-documents` | `apps/<app id>/` (files, database backups, releases) and `control/apps/<app id>/` (secrets and configuration) in the data bucket (`EASIER_S3_BUCKET`, whether or not the AWS runtime is configured) | with a data bucket |
| `local-storage` | `<storage dir>/apps/<app id>` of the control plane: everything of a local runtime (its `data/app.db`, logs, releases, secrets and configuration without a bucket) | always |
| `database` | the control plane's own copies of what the app printed or was configured with are emptied, the rows kept: `apps.env_config_json`, `container_services.log_tail`, `diagnostics_json` and `last_error`, `lambda_functions.last_error`, `release_builds.log_tail` and `error`, `cron_runs.detail`, `cron_schedules.last_error`, and the sidecar token in `container_task_defs` | always |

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
`app.purge.failed` (once per distinct error). The access point is never deleted before the wipe task exited 0.

**One task at a time, enforced on every write.** A task takes the app's lease (15 minutes, renewed before every AWS step) and
every write of its progress (`done_json`, a failure, the completion that sets `purged_at` and audits `app.purged`) is
conditioned on the lease still being its own. A task that finds it was taken over (a step ran longer than the lease)
stops at once and records nothing (`[app-purge] stopped purging …`); the other carries on after the steps recorded, so
`app.purged` is written exactly once.

**An app with resources in AWS is never marked purged without reaching them.** Where the AWS runtime (Lambda configuration)
isn't set but the data bucket is, the bucket's prefixes are purged with the control plane's own credentials, and an app
that has a function, a container service or images fails with `the app has AWS runtime resources (…) but the AWS runtime
isn't configured here` instead.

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
| `PurgeAppTaskDefinitions` | `ecs:DeleteTaskDefinitions` | `task-definition/easier-<env>-app-*:*` |
| `PurgeAppTaskDefinitionsUnscoped` | `ecs:DeregisterTaskDefinition`, `ecs:ListTaskDefinitions` | `*`: neither action has resource types or condition keys (AWS Service Authorization Reference), so IAM never matches a task-definition ARN for them and no narrower resource can work |
| `RunAppWipeTasks` | `ecs:RunTask` | only `task-definition/easier-<env>-app-*-wipe:*`, in the environment's cluster |
| `TagAppWipeTasksOnCreate` | `ecs:TagResource` | `task/easier-<env>/*`, only as `RunTask` creates it |
| `PurgeAppAccessPoints` | `elasticfilesystem:DeleteAccessPoint` | access points tagged with an `easier-app-id` |
| `PurgeAppDiscoveryServices` | `servicediscovery:DeleteService` | Cloud Map services tagged with an `easier-app-id` |
| `TagAppDiscoveryServicesWithEnv` | `servicediscovery:TagResource` | new services, only with the tags `easier-app-id`, `easier:managed` and `easier:env=<env>` (the role's own policy allows the first two) |
| `DenyPurgeOfOtherEnvironments` | **Deny** both deletes above | access points and Cloud Map services tagged `easier:env` with another environment's id |
| `PurgeAppImages` | `ecr:BatchDeleteImage` | the apps repository |

**What scopes the access point and Cloud Map deletes.** Neither action can be scoped by name, file system or namespace (an
access point's ARN has no file system, a Cloud Map service's no namespace, and `DeleteAccessPoint` and `DeleteService`
support only `aws:ResourceTag`), so the allows only require an `easier-app-id` tag, which another environment in the same
account and region has too. The deny closes that where a resource says whose it is: access points are tagged `easier:env`
when created (with the cost allocation tags; the CostTagger adds them to older ones), and Cloud Map services are tagged
`easier:env` when created from this release on (only while `EASIER_APP_PURGE` is on, because that tag key needs the
`TagAppDiscoveryServicesWithEnv` statement). **A resource without an `easier:env` tag is scoped by `easier-app-id` alone**:
Cloud Map services made before, and an access point the CostTagger hasn't reached, can't be told apart. There is no way
to add the tag to an existing Cloud Map service with the role's permissions (its tag permission requires the tags of a
creation), so those stay tag-scoped only. The tag is also writable by the environment role (`CostTagAppAccessPoints`), so
it guards against mistakes and misconfigured environments, not against a compromised role.

Nothing else is new: registering the wipe task definition, passing the app's roles to it, describing and stopping its
task and deleting the app's S3 objects are covered by `RegisterAppTaskDefinitions`, `PassAppRolesToEcsTasks`,
`InspectAndStopAppTasks` and `ManageEnvDataBucket`. The control-plane stack's task role gets nothing. The wipe task pulls
`public.ecr.aws/docker/library/busybox:1.37.0` (public subnet, public IP, like every app task); another image can be set
with `EASIER_APP_PURGE_WIPE_IMAGE` in the task definition.

Because the data-plane change is IAM, an admin makes it (CI's service role can't). The purge **degrades safely until
then, for the AWS steps**: with the control plane's `AppDataPurge=enabled` and the permissions missing, AWS answers
AccessDenied, the control plane logs `… apply the data plane's AppDataPurge change set of this release`, the app stays
unpurged, and the purge retries (growing delays, up to every 6 hours) until the permissions are in. **Not every step is
refused**: deleting the app's S3 objects (`apps/<id>/`, `control/apps/<id>/`) needs nothing new, so a purge that starts
before the data-plane change deletes a static app's files and secrets at once, and a container or Lambda app's S3 data
(its AWS steps follow and fail), and from then on that app can no longer be restored (the purge has begun). That is why
the data plane comes first, below.

### Enabling it

1. **Deploy the release normally** (the Deploy workflow, `both`). Both templates gain `AppDataPurge` defaulting to
   `disabled`: the change sets contain no IAM change and CI accepts them. The migration adds `apps.purge_started_at`,
   `apps.purged_at`, the `app_purges` table and an index on `audit_events.created_at`. **The audit retention starts with
   the new control plane** (first pass 5 minutes after it starts; below). Purging stays off.
2. **Admin change set on the data-plane stack, first**, with `AppDataPurge=enabled`, keeping every other parameter, with the
   admin service role ([Which service role](deploys-and-alerts.md)). **Pass this release's template; don't use
   `--use-previous-template`.** The Deploy workflow uploads both templates to the artifact bucket for every deploy
   (`templates/ci/<commit sha>/`), but the data-plane change set of step 1 can be empty (a conditional policy that is off adds
   nothing), so the stack may still hold the template from before this release, which has no `AppDataPurge` parameter: a
   change set on the previous template would reject the parameter. The URL is the artifact bucket's, for the commit
   the step 1 deploy ran for:

   ```bash
   export AWS_PROFILE=private AWS_REGION=eu-west-1
   TEMPLATE=https://easier-cfn-artifacts-378529104742-euw1.s3.eu-west-1.amazonaws.com/templates/ci/<deployed commit sha>/easier-dataplane.yaml
   # Every parameter both the stack and this template have keeps its value (no secret is read or printed); AppDataPurge is set.
   aws cloudformation describe-stacks --stack-name easier-hosted-dev \
     --query 'Stacks[0].Parameters[].ParameterKey' --output json > /tmp/dp-stack-keys.json
   aws cloudformation get-template-summary --template-url "$TEMPLATE" \
     --query 'Parameters[].ParameterKey' --output json > /tmp/dp-template-keys.json
   python3 -c 'import json
   stack = set(json.load(open("/tmp/dp-stack-keys.json"))); template = json.load(open("/tmp/dp-template-keys.json"))
   assert "AppDataPurge" in template, "this is not the release template (no AppDataPurge)"
   print(json.dumps([{"ParameterKey": "AppDataPurge", "ParameterValue": "enabled"}]
                    + [{"ParameterKey": k, "UsePreviousValue": True} for k in template if k != "AppDataPurge" and k in stack]))' \
     > /tmp/dp-params.json
   aws cloudformation create-change-set --stack-name easier-hosted-dev --change-set-name admin-app-data-purge \
     --template-url "$TEMPLATE" --capabilities CAPABILITY_NAMED_IAM --parameters file:///tmp/dp-params.json \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   aws cloudformation wait change-set-create-complete --stack-name easier-hosted-dev --change-set-name admin-app-data-purge
   aws cloudformation describe-change-set --stack-name easier-hosted-dev --change-set-name admin-app-data-purge \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   # Expect exactly: Add AppDataPurgePolicy; Modify ControlPlaneRole (ManagedPolicyArns), and nothing else.
   aws cloudformation execute-change-set --stack-name easier-hosted-dev --change-set-name admin-app-data-purge
   aws cloudformation wait stack-update-complete --stack-name easier-hosted-dev
   ```

   (Substitute the data-plane stack's real name if it differs. The same change set, with the commit of a later release,
   brings an already enabled policy up to date.)
3. **Then the change set on the control-plane stack** with `AppDataPurge=enabled` (any parameter-only change set: it adds one
   environment variable, `EASIER_APP_PURGE=enabled`, so a new task definition and service rollout, no IAM), keeping every
   other parameter. **The order matters**: the control plane's purge starts within minutes of its rollout. Enabled before
   step 2, it already deletes the S3 data (files, backups, secrets and configuration) of the apps due, through the permissions
   it has had all along, and marks each as purged-in-progress (unrestorable), while every AWS step answers AccessDenied
   until step 2 is applied: apps half purged, retried for hours. Enabled after step 2, each app is purged in the order
   above with nothing refused. Also with step 3, new Cloud Map services get the `easier:env` tag the deny needs; if new
   container apps stop starting with `AccessDenied … servicediscovery:TagResource`, step 2 isn't applied.

   Apps deleted more than 30 days ago (the backlog) are then purged, 10 per pass, oldest first: they are what the
   30 days promise, but count them first
   (`SELECT COUNT(*) FROM apps WHERE state = 'deleted' AND deleted_at > 0 AND deleted_at < <now - 30 days in ms>`).

4. **Check it on one app** (the wipe task has not run against real AWS before this runbook; the unit tests fake AWS).
   Deploy a small SQLite app, write a row, and before deleting it note what it has in AWS:

   ```bash
   ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT a.id, a.slug, a.short_id, c.access_point_id, c.discovery_service_arn FROM apps a LEFT JOIN container_services c ON c.app_id = a.id WHERE a.slug = ${"<slug>"}`); process.exit(0)'
   ```

   Delete the app, then back-date its deletion so the next pass takes it:

   ```bash
   # <id>: the app's id; backdates the deletion by 31 days (the grace period is 30)
   ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); await sql`UPDATE apps SET deleted_at = ${Date.now() - 31*86400000} WHERE id = ${"<id>"} AND state = ${"deleted"}`; process.exit(0)'
   ```

   The pass runs within the hour (5 minutes after a task starts). Then check, with commands that work for a deleted app
   (`GET /v1/apps/<id>/logs` answers 404 for one):

   - The control plane's log has `[app-purge] purged <slug>`, and the audit events in the database say how it went:
     `ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT event_type, message, metadata_json, created_at FROM audit_events WHERE app_id = ${"<id>"} ORDER BY created_at DESC LIMIT 5`); process.exit(0)'`.
     Expect `app.purged`, whose `steps` list the steps done (a wipe step is done only after its task exited 0), and no
     `app.purge.failed` after it. The app's `purged_at` is set and its `app_purges` row is gone.
   - Nothing left in AWS (`<short id>` and the ids are from the query above):

     ```bash
     aws ecs describe-services --cluster easier-<env> --services easier-<env>-app-<short id> --query 'services[].status'   # INACTIVE, or no service (failures: MISSING)
     aws efs describe-access-points --access-point-id <access point id>                                                    # AccessPointNotFound
     aws servicediscovery get-service --id <service id from the discovery ARN>                                              # ServiceNotFound
     for status in ACTIVE INACTIVE; do aws ecs list-task-definitions --family-prefix easier-<env>-app-<short id> --status $status --query taskDefinitionArns; done   # [] both times (the -wipe family has the same prefix)
     aws logs describe-log-groups --log-group-name-prefix /easier/<env>/apps/<id> --query 'logGroups[].logGroupName'         # []
     aws iam get-role --role-name easier-<env>-app-<short id>-ecs                                                           # NoSuchEntity
     aws s3 ls s3://easier-<env>-<account>-data/apps/<id>/ ; aws s3 ls s3://easier-<env>-<account>-data/control/apps/<id>/   # no output
     ```

   - The wipe task, if you want to see it: ECS keeps stopped tasks for about an hour, so within that
     `aws ecs list-tasks --cluster easier-<env> --desired-status STOPPED`, then `aws ecs describe-tasks --cluster
     easier-<env> --tasks <arns> --query "tasks[?group=='family:easier-<env>-app-<short id>-wipe'].[stoppedAt,containers[0].exitCode]"`
     shows exit code 0. (Don't filter the list by `--started-by`: it can't be combined with the other filters used here.)
     After the hour the `app.purged` event is the record.

   `[app-purge] … failed` and `app.purge.failed` say what to fix (below). If the first apps purged were the backlog, look
   at one of them the same way.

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
| `… AccessDenied … not authorized to perform: <action>` and "apply the data plane's AppDataPurge change set of this release" | the data-plane stack's `AppDataPurge` isn't enabled yet, or its policy comes from an older template than the control plane runs and lacks the action named (`ecs:DeregisterTaskDefinition` and `ecs:ListTaskDefinitions` are granted on `*` since this release: before, a task-definition ARN could never match them): step 2 again, with the template of the running release |
| `the app has AWS runtime resources (…) but the AWS runtime isn't configured here` | the control plane has a data bucket but no Lambda runtime configuration, and the app has a function, a container service or images in AWS: configure the runtime, or the data stays (the app isn't marked purged) |
| `the purge's lease … taken over by another task` (`[app-purge] stopped purging …`) | not an error: a step ran longer than the lease and another task carried on; nothing was recorded by this one |
| `N task(s) of … are still stopping` | ECS is still stopping the service's tasks; retried in 10+ minutes, no action needed |
| `the wipe task failed (exit N): …`, `ECS did not start the wipe task: …`, `the wipe task did not finish in time` | the one-off task couldn't mount or empty the access point (exit 1 with files left: something it couldn't remove), or pull its image (check egress to `public.ecr.aws`, or set `EASIER_APP_PURGE_WIPE_IMAGE`); its stopped task shows the reason (`aws ecs list-tasks --cluster easier-<env> --desired-status STOPPED`, then `describe-tasks`) |
| `the app has a container service but the container runtime isn't configured here` | this control plane has `ContainerRuntime` off but the app has a container service: enable it, or the data stays |
| `ECS could not delete N task definition revision(s): <reason>` | ECS refused to delete a revision that is neither gone nor being deleted; the next attempt lists the family again and deregisters what is still ACTIVE |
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
`AUDIT_RETENTION_DAYS` (365) in the code, set by the **control-plane stack's `AuditRetentionDays` parameter** (default `365`,
passed as `EASIER_AUDIT_RETENTION_DAYS`; `0` turns retention off: nothing more is deleted, the emergency brake). It is not an
IAM change, so CI applies it (a parameter-only change set); change it from 365 only together with the privacy policy. The
task takes it at its next start, so a change set for it rolls the control plane out.

What reads `audit_events`, and what it loses once events are gone:

| Reader | Effect of deleting events older than a year |
| --- | --- |
| `GET /v1/apps/:id/logs`, the dashboard's activity | shows the last 200 events: nothing older than a year |
| Activation funnel (`funnel.ts`, `funnel.md`) | **affected.** It replays sharing, state, deletion and rollback events for sign-up cohorts of up to 52 weeks, so a 52-week report reads events up to about 378 days back (the oldest cohort's sign-up, plus its week), older than the retention period: **the oldest week or two of such a report can undercount**, since their events are already deleted. Shorter reports (the default is 8 weeks) are unchanged |
| `Activation.firstRun` (a user's first share, in the template checklist) | for an account older than a year the first share is missing, so the checklist may show "not shared yet"; and **a repeat share can be read as a "first share"** once the original event is deleted (the next share becomes the earliest one left) |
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
