# Scheduled crons

An app's `[[crons]]` (in `easier.toml`) run on their schedules once the control-plane stack has
`CronScheduler=enabled`. Without it they only run when someone presses **Run now** in the dashboard's Jobs tab, as
before. Issue [#12](https://github.com/Siemko/easier/issues/12).

```toml
[[crons]]
name = "monday-digest"
schedule = "0 9 * * 1"          # or "cron(0 9 ? * MON *)", "rate(1 hour)", "@daily"
timezone = "Europe/Warsaw"      # IANA time zone; default UTC
path = "/__cron/monday-digest"  # POSTed on the app's own URL
```

## How it works

```
EventBridge Scheduler                     SQS                        control plane (every task)              app
schedule easier-<env>-crons/<app>.<h> ─► easier-<env>-cron-runs ─► wake if asleep → wait → signed POST ─► IAP ─► /__cron/…
   (cron's time zone, retries 5 min)      (visibility 300 s)          record the run (cron_runs)
         │ undeliverable                     │ 5 failed receives
         └──────────► easier-<env>-cron-runs-dlq ◄┘  → recorded as missed runs
```

- **One schedule per cron** in the control plane's account, group `easier-<EnvId>-crons`, named
  `<app id>.<16 hex of the cron name's SHA-256>`, in the cron's time zone, at its exact time (no flexible window).
  Schedules target the queue, not the app: EventBridge Scheduler can't call HTTPS, and a run may need to wake a
  sleeping database app and wait for it (up to 120 s), which only the control plane can do. Each firing is one message:
  `{ v, schedule, app_id, cron, token, scheduled_at, execution_id }`.
- **Who can start a run.** The queue's policy denies `sqs:SendMessage` to everyone but `EasierCronSchedulerRole-<EnvId>`,
  which only EventBridge Scheduler can assume, for schedules of this account's group. On top of that, every message
  carries a token (HMAC-SHA256 under the cron secret, of the schedule's name, app and cron) that the control plane
  checks; a message failing it is logged (`[crons] refused a run of …: its token doesn't match`) and dropped.
- **The run** is exactly a "Run now" (`apps/control-plane/src/cron-runner.ts`): a sleeping container app is woken
  (wake trigger `cron`, counted like any wake against `awake_containers`), the control plane waits until it runs, then
  POSTs to the cron's path on the app's URL with `X-Easier-Cron-Signature` (minted right before the POST; the IAP
  accepts ±60 s). The IAP checks it against the app's declared crons and passes the request on with
  `X-Easier-Actor-Type: cron`. Everything within 120 s. Static and serverless apps get the POST right away.
- **What is scheduled follows the database** (`cron-scheduler.ts`): every minute, and right after a deploy, rollback,
  pause, resume or delete, each control-plane task takes a pass over the apps that should run crons (state `active`,
  not a pull request preview) and their **live** release's crons, and makes EventBridge match: new or changed crons
  are written (`UpdateSchedule`, else `CreateSchedule`), crons no longer wanted are deleted. Each schedule is recorded
  in `cron_schedules` before it's written, under a per-schedule claim (two tasks never write the same schedule at
  once), with a backoff after failures (1 minute doubling to an hour; a changed cron is written at once). Every hour a
  pass lists the group: a recorded schedule EventBridge lost is written again, one no record knows is deleted.
- **Pull request previews** don't run crons on a schedule (they would run the parent's jobs a second time); Run now
  works on them.
- **Paused (quarantined), budget-paused and deleted apps** have their schedules deleted by the next pass; a firing that
  arrives before that is dropped (not recorded). Resuming brings them back.

## Runs and their outcomes

Each run is recorded in `cron_runs` (kept 30 days) and shown in the Jobs tab: the cron's schedule state
(Scheduled, Scheduling…, Not scheduled with the reason), its last run, and its recent runs.

| Status | Meaning |
| --- | --- |
| `succeeded` | The app answered below 400. |
| `failed` | The app answered 400 or above, or the request failed on the way (the app may have seen it). |
| `missed` | Nothing ran: the app couldn't start (capacity, a failed wake, not running within 120 s), the firing was taken more than 15 minutes after its time (the control plane wasn't taking runs), a later firing of the cron had already started, EventBridge couldn't deliver it (dead-letter queue), or the control-plane task stopped mid-run. |

A scheduled time runs at most once (`cron_runs.run_key`), however often SQS delivers it, and a run cut short is never
run again (it may have done part of its work). The app's log notes when a cron **starts** failing or missing runs
(`cron.failing`) and when it recovers (`cron.recovered`), not every run.

## Limits

Per plan ([Quotas and plans](quotas.md)): `scheduled_crons` (crons across the owner's apps that aren't deleted, PR
previews excepted; Free 5) and `cron_min_interval_minutes` (the shortest time between two runs of one cron; Free 15).
While scheduling is on, every deploy checks its crons: schedules EventBridge can't take, duplicate names, or paths
that aren't a plain absolute path are refused with 422 `invalid_cron` (every problem listed); a cron running more
often than the plan allows, or one too many, with 402 `quota_exceeded`. Rollbacks aren't checked (like other quotas).
A stored manifest's cron that can't be scheduled (deployed before scheduling was on) is skipped and shown as "Not
scheduled" with the reason.

Schedules: five-field Unix cron (days of the week 0-7 from Sunday; restricting both the day of the month and the day
of the week is refused, as EventBridge can't express "either"), `@hourly`, `@daily`, `@weekly`, `@monthly`,
`@yearly`, EventBridge `cron(…)` (six fields) and `rate(…)`; one-time `at(…)` is refused. The shortest interval is
computed from a cron's minutes and hours as if it ran every day, so day restrictions never make a cron look more
frequent than it is.

## Enabling it in production

Needs: the data-plane stack with the IAPs (its cron secret), and an admin (the change adds IAM roles and policies,
which CI's service role can't make; [Which service role](deploys-and-alerts.md)).

1. **Deploy this release** normally (CI, `cp`). The new parameters default to off: `CronSecretArn=""` and
   `CronScheduler=disabled` create nothing and change no IAM; the control plane logs `scheduled crons are off`. The
   migration creates the new tables (`cron_schedules`, `cron_runs`); "Run now" records its runs from now on.
2. **Find the cron secret's ARN**: the data-plane stack's output `IapCronSecretArn` (once a data-plane stack with that
   output is deployed), or `aws secretsmanager describe-secret --secret-id easier/hosted-dev/iap-cron-secret --query
   ARN --output text` (the full ARN, with its 6-character suffix).
3. **Admin change set** with both parameters, keeping every other one (as for [Google sign-in](google-sign-in.md)):

   ```bash
   export AWS_PROFILE=private AWS_REGION=eu-west-1
   export ARN=arn:aws:secretsmanager:eu-west-1:378529104742:secret:easier/hosted-dev/iap-cron-secret-AbCdEf
   aws cloudformation describe-stacks --stack-name easier-hosted-dev-cp \
     --query 'Stacks[0].Parameters[].ParameterKey' --output json \
     | python3 -c 'import json,os,sys; keys = json.load(sys.stdin); new = {"CronSecretArn": os.environ["ARN"], "CronScheduler": "enabled"}
   print(json.dumps([{"ParameterKey": k, "ParameterValue": v} for k, v in new.items()]
                    + [{"ParameterKey": k, "UsePreviousValue": True} for k in keys if k not in new]))' \
     > /tmp/cp-params.json
   aws cloudformation create-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-cron-scheduler \
     --use-previous-template --capabilities CAPABILITY_NAMED_IAM --parameters file:///tmp/cp-params.json \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   aws cloudformation wait change-set-create-complete --stack-name easier-hosted-dev-cp --change-set-name admin-cron-scheduler
   aws cloudformation describe-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-cron-scheduler \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   # Expect exactly: Add CronRunsDeadLetterQueue, CronRunsQueue, CronRunsQueuePolicy, CronScheduleGroup,
   # CronSchedulerRole; Modify CpExecutionRole, CpTaskRole, CpTaskDefinition (a new revision), CpService.
   aws cloudformation execute-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-cron-scheduler
   aws cloudformation wait stack-update-complete --stack-name easier-hosted-dev-cp
   ```

   For a more cautious rollout, do it in two change sets: first only `CronSecretArn` (Run now starts working in
   production; until then it answers 503 `cron_secret_not_configured` there), then `CronScheduler=enabled`.
4. **Check**: the control-plane log says `scheduled crons are on`. Within a minute of a deploy with `[[crons]]` the
   Jobs tab shows **Scheduled**, and `aws scheduler list-schedules --group-name easier-hosted-dev-crons` lists
   `<app id>.<hash>`. A `rate(15 minutes)` test cron shows a succeeded run in the Jobs tab within 15 minutes; its
   requests reach the app with `X-Easier-Actor-Type: cron`. Existing apps with crons are scheduled at the first pass:
   check the control-plane log for `[crons] writing schedule … failed` and the Jobs tab for "Not scheduled".

The control plane refuses to start with `EASIER_CRON_SCHEDULER=enabled` and no cron secret, or without one of the
`EASIER_CRON_*` variables the stack sets.

## Turning it off

Set `CronScheduler=disabled` (the same hand-made admin change set). **Delete the schedules first**, or they keep
firing into a queue that's about to be deleted:

```bash
aws scheduler list-schedules --group-name easier-hosted-dev-crons --query 'Schedules[].Name' --output text \
  | tr '\t' '\n' | xargs -I{} aws scheduler delete-schedule --group-name easier-hosted-dev-crons --name {}
```

Deleting the stack's `CronScheduleGroup` also deletes its schedules. `cron_schedules` rows left behind are harmless:
a control plane with scheduling on again finds their schedules missing from the group and writes them again. Run now
keeps working as long as `CronSecretArn` is set.

## When something's wrong

- **A cron shows "Not scheduled" with an error.** The write to EventBridge failed (the message is EventBridge's); it's
  retried with a backoff. `AccessDenied`: the task role's `EasierCpCronScheduler` policy, or `iam:PassRole` on the
  scheduler role. `ValidationException`: an expression EventBridge rejects though the deploy check passed: fix the
  cron and redeploy (a changed cron is written at once).
- **Runs are missed with "The app didn't start"**: the app's wake failed or capacity was full: see
  [SQLite apps on ECS](containers.md) and [Wake alarms](wake-alarms.md).
- **Runs are missed with "after its time"**: the control plane wasn't taking messages (down, or every task busy with
  8 runs at once). Check the control plane's health and `ApproximateAgeOfOldestMessage` on `easier-<env>-cron-runs`.
- **Missed with "couldn't deliver"**: EventBridge couldn't send to the queue for 5 minutes (the scheduler role's
  policy, the queue policy, SQS). The dead-letter queue's messages carry EventBridge's error in their attributes;
  read them in the console before the next pass drains them (each minute).
- **Messages pile up on the runs queue** while the control plane runs: look for `[crons] reading the runs queue
  failed` in its log (the task role's SQS permissions).
