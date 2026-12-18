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
**A hold also pauses a purge that already began.** The condition is checked when the purge is claimed and again before
every step (each deletes something), so evidence put under review after the first step stays where it is: the pass stops
at once, records **no** failure (no attempt, no backoff, no `app.purge.failed`), lets go of its lease and logs
`[app-purge] paused purging <slug>`. `purge_started_at` stays set, so the app is still unrestorable; the steps done are
kept, and the next pass after the release carries on from them. A held app is never selected.

**The purge's steps**, in this order, each idempotent (what is gone already counts as done) and recorded in
`app_purges.done_json`, so a retry resumes after the last one done:

| Step | What | When |
| --- | --- | --- |
| `ecs-service` | `DeleteService` (forced), then fails until none of its tasks is still running | container apps |
| `release-capacity` | gives the app's container capacity slot back (`container_services.capacity_reserved = 0`): a deleted app under a maintenance hold keeps its slot otherwise, and it counts against the environment's and the owner's limits for good (in a small environment it blocks other apps' reservations). Done only once the step above confirmed the tasks stopped | container apps |
| `wipe-access-point` | a one-off Fargate task (family `easier-<env>-app-<id>-wipe`, busybox) mounts the app's own access point as its own task role and empties it; EFS can't be emptied through its API. The command is `find /data -type d ! -perm -u+rwx -exec chmod u+rwx {} \; ; find /data -mindepth 1 -delete; out=$(ls -A /data) \|\| exit 1; [ -z "$out" ]`: only **directories** are made writable (a read-only one, a Go module cache say, blocks deleting what is in it; a read-only file doesn't, and a `chmod -R` would send a SETATTR for every entry before anything is deleted, which on a volume of about 150k entries is slower than the wipe's time limit on every retry), then everything is deleted, and the last test makes the task exit non-zero if anything is left (BusyBox `find -delete` can exit 0 after failing to remove something) **or if `ls` itself fails** (an EFS I/O error prints nothing, which is not "empty"). The task is stopped when it hasn't finished **30 minutes after `RunTask`** (the lease is 45 minutes, so no other task takes the app meanwhile); what it deleted stays deleted, so a retry continues. A wipe that failed or timed out has its `-wipe` task definition revision deregistered at once (best effort, a failure is logged), so retries don't pile up ACTIVE revisions | container apps with an access point |
| `access-point` | `DeleteAccessPoint` (only after the wipe task exited 0; the empty directory `/app-data/<app id>` stays) | same |
| `discovery-service` | Cloud Map service `app-<short id>`: looked up first (`GetService`) and **refused unless its `NamespaceId` is this environment's namespace** (`EASIER_CONTAINER_NAMESPACE_ID`; the error says `refusing to delete the Cloud Map service …`); a service that is gone is done | container apps |
| `task-definitions` | **every** revision of the app's task definition families, `easier-<env>-app-<short id>` and its `-wipe` (found with `ListTaskDefinitions`, ACTIVE then INACTIVE, the family name matched exactly, not the revisions recorded in the database): ACTIVE ones are deregistered, then everything INACTIVE is deleted, 10 at a time. A revision registered just before a crash and never recorded still holds the app's secrets, and is found; one already deleted (a retry) isn't listed any more | container apps |
| `task-role` | the role `easier-<env>-app-<short id>-ecs` and its inline policy | container apps |
| `lambda-function` | `DeleteFunction` without a qualifier: the function, all its versions and aliases | apps that had a function |
| `lambda-role` | the role `easier-<env>-app-<short id>` and its inline policy | same |
| `log-group` | `/easier/<env>/apps/<app id>` | either of the above |
| `images` | the app's images in the apps repository, by exact tag: those of the releases recorded (`<app id>-<release id>`, server releases only) **and** every tag the repository lists (`ListImages`, all pages) that starts with `<app id>-`. The second finds an image no release records: when CodeBuild accepts a build but its response is lost, `deploy.ts` discards the release and the build pushes `<app id>-<release id>` anyway. The dash is part of the prefix, so `app_1-` never matches `app_12-`. The step is in every app's plan where the AWS runtime and the repository are configured | the AWS runtime |
| `objects`, `control-documents` | `apps/<app id>/` (files, database backups, releases) and `control/apps/<app id>/` (secrets and configuration) in the data bucket (`EASIER_S3_BUCKET`, whether or not the AWS runtime is configured) | with a data bucket |
| `local-storage` | `<storage dir>/apps/<app id>` of the control plane: everything of a local runtime (its `data/app.db`, logs, releases, secrets and configuration without a bucket) | always |
| `database` | the control plane's own copies of what the app printed or was configured with are emptied, the rows kept: `apps.env_config_json`, `container_services.log_tail`, `diagnostics_json` and `last_error`, `lambda_functions.last_error`, `release_builds.log_tail` and `error`, `cron_runs.detail`, `cron_schedules.last_error`, the sidecar token in `container_task_defs` **and `apps.container_token`** (the same serving token), and the stored **default values** in `env_schema_json` on the app and on each of its releases (the schema stays: names, types, sensitivity flags, descriptions). Other per-app columns were checked and hold no token, credential, configuration value or app output: `env_keys_set_json` (key names), the manifests, `git_repo_url`, `github_app_links`, `approval_requests.payload_json` (emails and roles), `release_builds.output_key` (an S3 key). `abuse_reports` and `apps.content_flag_summary` are evidence of a report and kept | always |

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

**One task at a time, enforced on every write.** A task takes the app's lease (45 minutes: the wipe's 30 plus 15; renewed before every step) and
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
| `PurgeAppImages` | `ecr:BatchDeleteImage`, `ecr:ListImages` | the apps repository (not the runtime shim's) |
| *(the role's own `ReadAppDiscoveryServices`)* | `servicediscovery:GetService` | Cloud Map services tagged with an `easier-app-id`: the purge's namespace check needs nothing new |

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

**The tagging grant is not creation-only.** `servicediscovery:TagResource` has no resource type and no condition key that
tells a new service from an existing one, so `TagAppDiscoveryServicesWithEnv` also lets the role tag (and so retag the
`easier:env` of) an existing service, which would defeat the deny above. That is why the purge doesn't rely on the deny
alone for Cloud Map: it calls `GetService` first and deletes only a service whose `NamespaceId` is this environment's
namespace. The namespace is set at creation and can't be changed, so it is the check that holds.

Nothing else is new: registering the wipe task definition, passing the app's roles to it, describing and stopping its
task and deleting the app's S3 objects are covered by `RegisterAppTaskDefinitions`, `PassAppRolesToEcsTasks`,
`InspectAndStopAppTasks` and `ManageEnvDataBucket`, and the Cloud Map namespace check by the role's existing
`ReadAppDiscoveryServices`. The control-plane stack's task role gets nothing. The wipe task pulls
`public.ecr.aws/docker/library/busybox:1.37.0` (public subnet, public IP, like every app task); another image can be set
with `EASIER_APP_PURGE_WIPE_IMAGE` in the task definition.

Because the data-plane change is IAM, an admin makes it (CI's service role can't). The purge **degrades safely until
then, for the AWS steps**: with the control plane's `AppDataPurge=enabled` and the permissions missing, AWS answers
AccessDenied, the control plane logs `… apply the data plane's AppDataPurge change set of this release`, the app stays
unpurged, and the purge retries (growing delays, up to every 6 hours) until the permissions are in.

**What is and isn't lost in the meantime.** The plan runs the AWS steps (service, wipe, task definitions, roles, log group,
images) **before** the S3 steps, so the first AccessDenied stops an app's purge with its S3 objects untouched. In an
environment with the AWS runtime configured (the hosted one) every app's plan has at least the `images` step, and
`ecr:ListImages` is one of the new permissions, so **no** app loses S3 data before the data-plane change. S3 data
(`apps/<id>/`, `control/apps/<id>/`: files, backups, secrets, configuration) is deleted without any new permission only
for an app whose plan has no AWS step: a deployment with a data bucket and **no** AWS runtime or no apps repository
configured. What every claimed app does lose is its restorability: the purge's claim sets `purge_started_at` (10 apps per
pass, then the same ones retried), so each becomes unrestorable at once even though its resources are still there. That is
why the data plane comes first, below.

### Enabling it

1. **Take a database snapshot first, then deploy the release normally** (the Deploy workflow, `both`). The snapshot goes
   before the deploy, not later: the audit retention starts with the new control plane, 5 minutes after the rollout, and
   deletes every event older than a year (the first pass can be a large backlog, 100 batches of 1,000), and deleted events
   are recoverable only from the database's own snapshots ([Control-plane database](database.md)). Both templates gain
   `AppDataPurge` defaulting to `disabled`: the change sets contain no IAM change and CI accepts them. The migration adds `apps.purge_started_at`,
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
   step 2, every app it claims (10 per pass) is marked purge-begun, hence **unrestorable**, and stops at its first AWS step
   with AccessDenied, S3 untouched (see above: only a deployment without the AWS runtime deletes S3 data at once); it is
   retried for hours, and a PR preview whose PR reopens meanwhile gets a new preview instead of its old data. Enabled after
   step 2, each app is purged in the order above with nothing refused. Also with step 3, new Cloud Map services get the `easier:env` tag the deny needs; if new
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

**Rolling back.** In this order: **first** set the control-plane stack's `AppDataPurge=disabled` and **wait for its rollout
to finish** (the old tasks stop, `EASIER_APP_PURGE` is gone): nothing more is purged, and new Cloud Map services are no
longer tagged `easier:env`. **Only then**, if wanted, set the data plane's `AppDataPurge=disabled` with another admin
change set (it detaches and deletes the policy). The other way round, while `EASIER_APP_PURGE` is still on, creating a
Cloud Map service fails with AccessDenied on `servicediscovery:TagResource` (the control plane still sends the
`easier:env` tag, which only the detached policy allowed) and container apps can't start. Apps already purged stay purged
(nothing restores them), as do apps whose purge began.

### Purging or checking one app by hand

```bash
# Why is a deleted app not purged yet?
ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT a.slug, a.state, a.deleted_at, a.purge_started_at, a.purged_at, a.operator_quarantined, a.content_flagged_at, p.attempts, p.retry_at, p.last_error, p.done_json FROM apps a LEFT JOIN app_purges p ON p.app_id = a.id WHERE a.id = ${"<id>"}`); process.exit(0)'
```

An app deleted before deletion times were recorded (`deleted_at = 0`) is never selected; if its deletion time is known,
set `deleted_at` to it (the next pass takes it); `deleted_at` is also what moves the purge for any app, so to purge one now
set `deleted_at` to a date more than 30 days ago (this is what the drill does). A failure's retry can be hastened with
`UPDATE app_purges SET retry_at = 0 WHERE app_id = '<id>'`.

**A step that can never succeed** (an access point someone deleted whose wipe task can't mount it, a role an admin
tagged differently, a function in another account) keeps the app at that step for good, retried every 6 hours. Once you
have checked by hand that its resource is gone, or decided it is to stay, skip the step by adding its key (the first
column of the steps' table, as in `done_json`: `ecs-service`, `release-capacity`, `wipe-access-point`, `access-point`,
`discovery-service`, `task-definitions`, `task-role`, `lambda-function`, `lambda-role`, `log-group`, `images`, `objects`,
`control-documents`, `local-storage`, `database`) to the app's `done_json`:

```sql
-- add one key; keep the others (read done_json first, as above). Not while a pass may be working on the app (its lease).
UPDATE app_purges SET done_json = '["ecs-service","wipe-access-point","access-point"]', retry_at = 0
 WHERE app_id = '<id>' AND lease_until < <now in ms>;
```

**This is dangerous.** A skipped step is recorded as done, and `app.purged` lists it as done: the resource and its data
stay, and nothing will ever look at them again. Never skip `wipe-access-point` while the access point still exists (the
`access-point` step then deletes it over the data), nor `objects` / `control-documents` / `database` for the sake of
getting past an unrelated failure. Note the skip in the incident record.

**A deleted app held by an operator.** A hold keeps a deleted app out of the purge until it is released, including one whose
purge had begun. `scripts/ops/abuse.ts resume` (the API's `operatorResumeApp`) answers 404 for a deleted app, so the
operator hold is released by hand, from a one-off task, as [abuse.md](abuse.md#a-deleted-apps-held-name) describes (a
content flag and an open report are closed with `clear-flag` and `resolve` there):

```sql
UPDATE apps SET operator_quarantined = 0, quarantine_reason = ''
 WHERE id = '<app-id>' AND state = 'deleted' AND operator_quarantined = 1;
```

Check that exactly one row changed. `state` stays `deleted` (this is not a resume: nothing is started). The next pass (within
the hour; `UPDATE app_purges SET retry_at = 0 …` if it is in a backoff) purges it, or carries on after the steps it had
done. The release is not audited by itself: note it in the incident record.

| Log line / `last_error` | Cause and fix |
| --- | --- |
| `… AccessDenied … not authorized to perform: <action>` and "apply the data plane's AppDataPurge change set of this release" | the data-plane stack's `AppDataPurge` isn't enabled yet, or its policy comes from an older template than the control plane runs and lacks the action named (`ecs:DeregisterTaskDefinition` and `ecs:ListTaskDefinitions` are granted on `*` since this release: before, a task-definition ARN could never match them): step 2 again, with the template of the running release |
| `the app has AWS runtime resources (…) but the AWS runtime isn't configured here` | the control plane has a data bucket but no Lambda runtime configuration, and the app has a function, a container service or images in AWS: configure the runtime, or the data stays (the app isn't marked purged) |
| `the purge's lease … taken over by another task` (`[app-purge] stopped purging …`) | not an error: a step ran longer than the lease and another task carried on; nothing was recorded by this one |
| `N task(s) of … are still stopping` | ECS is still stopping the service's tasks; retried in 10+ minutes, no action needed |
| `the wipe task failed (exit N): …`, `ECS did not start the wipe task: …`, `the wipe task did not finish in time` | the one-off task couldn't mount or empty the access point (exit 1 with files left: something it couldn't remove), or pull its image (check egress to `public.ecr.aws`, or set `EASIER_APP_PURGE_WIPE_IMAGE`); its stopped task shows the reason (`aws ecs list-tasks --cluster easier-<env> --desired-status STOPPED`, then `describe-tasks`) |
| `the app has a container service but the container runtime isn't configured here` | this control plane has `ContainerRuntime` off but the app has a container service: enable it, or the data stays |
| `ECS could not delete N task definition revision(s): <reason>` | ECS refused to delete a revision that is neither gone nor being deleted (only the reasons `MISSING`, `DELETE_IN_PROGRESS` and the messages `does not exist` / `unable to describe` / `already being deleted` count as gone: `… must be deregistered before it can be deleted` is a refusal); the next attempt lists the family again and deregisters what is still ACTIVE |
| `N revision(s) of the task definition family … are still there after deleting them` | after its deletes the step lists the family's ACTIVE and INACTIVE revisions again and is done only when none is left: one was refused or registered meanwhile; retried, no action needed (a revision that stays means ECS keeps refusing it: look at `aws ecs list-task-definitions --family-prefix …`) |
| `refusing to delete the Cloud Map service …: it is in the namespace X, not this environment's Y` | the service the app's row names belongs to another namespace (another environment's, or retagged): nothing was deleted. Find out why the row points at it; skip the step by hand only when you are sure it is not this app's |
| `S3 refused to delete N object(s) under …: <Code> (<message>)` | DeleteObjects answered 200 with errors; the first error's code is kept (`AccessDenied` logs the permission hint and sets `access_denied` in the `app.purge.failed` audit event) |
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
IAM change, so no admin service role is needed. Change it from 365 only together with the privacy policy. The task takes it
at its next start, so a change set for it rolls the control plane out.

**The off switch is a hand-made change set.** The Deploy workflow has no input for template parameters (it keeps every
parameter's previous value), so `AuditRetentionDays=0` is not something it can apply. Make a parameter-only change set
with `scripts/deploy/cfn-update.ts` from an admin's machine. It needs **an admin's own AWS credentials** (the `private`
profile), not CI's role: `--use-previous-template`, which changes parameters only, is refused to the GitHub deploy role
(its `CreateChangeSet` requires a template URL in the artifact bucket). The service role it passes is the ordinary
`easier-hosted-dev-cfn`, not the admin one, because nothing in IAM changes (`cfn-update.ts` refuses a change set that
touches IAM). The stack must already run a template with the parameter (this release's):

```bash
AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev-cp \
  --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn \
  --use-previous-template --set AuditRetentionDays=0
```

Every other parameter keeps its value; the control plane restarts with `EASIER_AUDIT_RETENTION_DAYS=0` (check the log line
`audit retention is off`). Setting it back is the same command with `--set AuditRetentionDays=365`.
The other runbooks pass `--template-url …/templates/ci/<live commit sha>/easier-control-plane.yaml` instead of
`--use-previous-template`; it works the same, with the same admin credentials.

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

Deleted events are not recoverable except from the database's own snapshots. Take one **before the deploy of the release
that adds this** (step 1 of "Enabling it"): the first pass runs 5 minutes after the rollout, not at a time you choose
([Control-plane database](database.md)).
