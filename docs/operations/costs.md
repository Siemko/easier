# Costs

Usage by anyone with an account is billed to Easier's AWS account. Three guardrails, from coarse to fine:

1. **The monthly budget** on the whole account alerts the alerts topic at 80% and 100% of actual spend and 100% of
   the forecast: see [Deploys and alerts](deploys-and-alerts.md), "Budget", for the default, how to change the
   threshold and how to test-fire it.
2. **Cost allocation tags** on every per-app resource, so Cost Explorer can split the bill by app and by account.
3. **`scripts/ops/usage-estimate.ts`**, a per-account estimate from the control plane's own records, for operators
   (not shown to users yet).

Each account's usage is also capped by its plan's limits: see [Quotas and plans](quotas.md).

## Baseline

What the hosted environment costs before any user app (eu-west-1, before tax; VAT 23% on top), and what
[#18](https://github.com/Siemko/easier/issues/18) changes. "Before" is a measured day of December 2026 (Cost Explorer);
"after" is expected from list prices until a day is measured with both changes in place.

| Item | Before, per month | After, per month | Change |
| --- | --- | --- | --- |
| Control-plane database | Aurora Serverless v2 at the 0.5 ACU floor ≈ $73–76 ($2.50 a day) | RDS `db.t4g.micro` single-AZ ≈ $13, gp3 20 GB ≈ $2.50 (backups up to the database's size are free), its password's secret in Secrets Manager $0.40 | [Control-plane database](database.md) |
| Load balancers | two ALBs ≈ $37 | one ALB ≈ $18 (the API is a rule on the IAP's) | [One load balancer](load-balancer.md) |
| Public IPv4 | ≈ $23, of which the control plane's ALB ≈ $7 (two addresses) | ≈ $16 | follows the ALB |
| ECS (Fargate: control plane, IAP) | ≈ $24 | ≈ $24 | |
| S3 | ≈ $10 | ≈ $10 | |
| KMS, Secrets Manager | ≈ $3 | ≈ $3 | |
| **Total** | **≈ $173 (≈ $5.70 a day)** | **≈ $90 (≈ $3 a day; ≈ $110 with VAT)** | −$18 ALB, −$7 addresses, −$57 database (with its secret): ≈ −$82 |

While the migrations run, both databases (step 1 to step 6 of the database runbook, about a week: +$16 prorated)
and, briefly, both ALBs exist. Cutting the control plane's polling (LISTEN/NOTIFY) doesn't change an instance's
price; it would have mattered only for Aurora, which never paused.

## Cost allocation tags

| Tag | Value |
| --- | --- |
| `easier:app` | the app's id (`app_…`) |
| `easier:account` | the app owner's **user id** (`usr_…`), never the email: tags end up in billing data and exports |
| `easier:env` | the environment (`hosted-dev`) |

They are billing-only. Authorization keeps using `easier-app-id` (the permissions boundary, task and Cloud Map
access), which the environment role can't add or change on existing resources.

What gets them, and when:

- **At creation, inline:** the ECS service (`CreateService`; `propagateTags: SERVICE` copies its tags to every task it
  starts), each task definition revision (`RegisterTaskDefinition`) and the EFS access point (`CreateAccessPoint`).
  The environment role already allows any tag on these creates (checked against the live `ControlPlaneRole` with
  `aws iam simulate-principal-policy`, December 2026), so creates don't depend on the permissions below.
- **Everything that exists, by the CostTagger** (`apps/control-plane/src/cost-tagger.ts`): a low-priority pass in
  every control-plane task, a minute after start and then every 5 minutes, separate from the runtimes (it never holds
  a deploy's lease or delays one). It goes by what the runtimes recorded for each app, not by the app's tier or state
  now: a published Lambda version (`lambda_functions`) means its function, execution role and log group exist; a
  recorded ECS service (`container_services`) means the service, task role, log group and access point do. So an app
  that moved to a static release, switched runtimes or was deleted keeps its retained resources tagged (its log group
  still costs). A resource deleted since (outside Easier) answers NotFound and counts as done, but is looked for
  again at the app's next rollout and 24 hours later (a release can recreate a log group or role under the same
  name), until it's found and tagged.
  The table `cost_tags` records what was last tagged completely: the tags, the targets and the app's latest rollout
  (published release and configuration, serving container revision). An app is tagged again when that changes: an
  app from before cost tags, a new access point, an owner change, a deploy or config change (a few calls each). One
  app at a time is claimed in the database for 2 minutes; under the claim the app is read again and that read is
  what is written. The previous record is cleared under the claim before the first write, and the run is recorded
  only if what it wrote still holds once the writes are done. When it doesn't (it changed meanwhile, even back to what
  was recorded before, Alice → Bob → Alice), a run fails partway, or the worker dies or loses the database after its
  writes, the record stays cleared: AWS may hold a mix, so the next pass (for a dead worker, once its claim expired)
  rewrites whatever is current. Writes stop after 60 s (the call in
  flight is aborted), and a failure is retried after 10 minutes, doubling up to 6 hours (a change doesn't skip the
  backoff). Failures are logged as `[cost-tags] <app>: …` and kept in `cost_tags.last_error`: until the admin deploy
  below, every app shows AccessDenied there. Targets found missing are noted there too
  (`not found (rechecked in 24 h): …`, with `attempts` 0). To see them (a one-off task, or `psql` on the database):

  ```sql
  SELECT a.slug, c.app_id, c.attempts, to_timestamp(c.retry_at / 1000) AS retry_at, c.last_error
  FROM cost_tags c JOIN apps a ON a.id = c.app_id
  WHERE c.last_error != '' ORDER BY c.attempts DESC, c.retry_at;
  ```

  `SELECT COUNT(*) FROM cost_tags WHERE signature != '' AND attempts = 0` counts the apps whose tags are current.
  To retry the failed ones now (after the admin deploy): `UPDATE cost_tags SET retry_at = 0 WHERE attempts > 0`.

`easier:account` is the owner when the resource was last tagged: after an ownership change, the next pass re-tags
(the costs before stay under the previous owner). Running tasks keep the tags they started with; a task started
before its service had the tags gets them at its next start (a wake, deploy or restart). Task definition revisions
registered before cost tags keep none (they cost nothing). Not tagged: Cloud Map services (their tagging permission
allows only the authorization tags; Cloud Map's per-instance charge is cents a month), images in ECR, and S3 objects
(static releases share the data bucket).

What the tags can and can't split:

- Fargate (vCPU, memory) and Lambda (requests, duration) per app and account: yes, from the task's and function's
  tags. The task's public IPv4 address is billed under Amazon Virtual Private Cloud, by its network interface, which
  doesn't carry the task's tags.
- CloudWatch Logs ingestion and storage: yes, by log group.
- EFS: no. EFS bills per file system, so the access point tags don't split storage; per-app storage would need the
  bytes under `/app-data/<app_id>` (not measured yet).
- Shared costs (the load balancer, the control-plane database, the IAP and control-plane tasks, NAT/VPC, Route 53)
  have no app.

### Permissions (admin deploy)

Tags at creation use the environment role's existing create-time permissions. Tagging existing resources needs two
statements in `ControlPlaneRole` (`infra/byoc/cloudformation/easier-dataplane.yaml`): `CostTagAppResources`
(`lambda:TagResource`, `logs:TagResource`, `ecs:TagResource`, `iam:TagRole` on the environment's app functions, app
log groups, app services and app roles) and `CostTagAppAccessPoints` (`elasticfilesystem:TagResource` on access
points carrying `easier-app-id`), both limited to the three keys above by `aws:TagKeys`. The access point statement
can't be narrowed to the environment's file system: EFS has no condition key for an access point's file system, and
access points created before cost tags carry no environment tag. With one environment per account (the setup the
CI role already assumes) that is the same set.

It is an IAM change, so CI refuses it: an admin deploys the data-plane template with the admin service role, as in
[Data-plane tokens](dataplane-tokens.md), step 2 (`aws cloudformation deploy … --s3-bucket
easier-cfn-artifacts-378529104742-euw1 --s3-prefix templates/admin --no-execute-changeset --role-arn
arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin`, review, execute). This change modifies only
`ControlPlaneRole`; anything else in the change set is another pending template change. Its inline policy grows by
about 860 characters, to about 8,500 of the 10,240 IAM allows for a role's inline policies: about 1.7 KB left, so a
larger addition there should go into a managed policy. The control plane can ship before or after it: until the role
is updated, the CostTagger's writes fail with AccessDenied, are logged and retried with backoff, and nothing else
changes.

### Activating the tags (account owner, once)

Cost Explorer shows only activated tags. Activation needs billing access in the management (payer) account; this
account is standalone, so it is its own. A tag key can be activated once AWS has seen it on a resource (about 24 hours
after the CostTagger's first pass with the new role), takes up to 24 hours to show in Cost Explorer, and is not retroactive: costs before
activation stay untagged.

```bash
aws ce list-cost-allocation-tags --profile private --region us-east-1 \
  --tag-keys easier:app easier:account easier:env --query 'CostAllocationTags[].[TagKey,Status,LastUsedDate]'
aws ce update-cost-allocation-tags-status --profile private --region us-east-1 --cost-allocation-tags-status \
  TagKey=easier:app,Status=Active TagKey=easier:account,Status=Active TagKey=easier:env,Status=Active
```

`easier-app-id` and the AWS-generated `aws:ecs:serviceName` are already known (seen since 1 December 2026) and can be
activated the same way today for a per-app split of ECS while the new keys arrive.

Then, per account for a month:

```bash
aws ce get-cost-and-usage --profile private --region us-east-1 --time-period Start=2026-12-01,End=2027-01-01 \
  --granularity MONTHLY --metrics UnblendedCost --group-by Type=TAG,Key=easier:account
```

Untagged spend shows as `easier:account$` (empty value): the shared costs above.

## Usage estimate

`scripts/ops/usage-estimate.ts` estimates a month's usage per account from the control plane's database. It only
reads: it runs no migrations, and the database refuses writes (on Postgres every query runs in a `READ ONLY`
transaction; a SQLite file is opened read-only and never created). Run it as a one-off task of the control plane's
task definition like the other `scripts/ops` tools (it needs `DATABASE_URL`; see the `ops` helper in
[Data-plane tokens](dataplane-tokens.md)):

```bash
ops bun scripts/ops/usage-estimate.ts --env hosted-dev                      # this month so far, and projected
ops bun scripts/ops/usage-estimate.ts --env hosted-dev --month 2026-11 --apps
ops bun scripts/ops/usage-estimate.ts --env hosted-dev --json
```

One row per account (owner user id and email), with each owner's container apps' running hours and their estimated
cost so far and projected for the month, plus how many server and static apps the owner has. `--apps` lists every
app. Always printed: an **Uncertainty** line (hours from inferred starts, inferred and unexplained events, mismatches)
and **Needs a look**, every app whose history doesn't fully explain its figure. The code is
`apps/control-plane/src/usage-estimate.ts`, so the control plane can serve it later.

**How it's estimated** (everything here is an estimate):

- **Container apps, measured.** The task's running time is replayed from the app's audit events
  (`replayContainer`), with the app's state (tier, quarantined, deleted) carried along:
  - `app.deployed` / `app.rolled_back` start the task when the release that went live is a container release (the
    event's `runtime_tier`) and stop it otherwise: moving an app to a static or Lambda release ends its container
    time. Events without a tier take their release's, or the app's current tier: counted as inferred.
  - `app.woke` and `app.restored` (recorded once the task serves) start it; `app.slept`, `app.wake_failed`,
    `app.maintenance_hold.on`, a quarantine (`app.state.changed` to anything but `active`) and `app.deleted` stop it.
  - `app.maintenance_hold.off` starts it again, inferred (no event confirms the start).
  - `app.state.changed` to `active` restarts it only after a quarantine; resuming an app that wasn't quarantined (a
    sleeping one, say) doesn't wake it. After `app.deleted` it reactivates the app (a PR's reopening restores its
    deleted preview, `pr-previews.ts` `claim`) without starting anything: the next deploy or start begins a new
    interval.
  - Events in the same millisecond apply starts first, then stops, then a deletion (then by audit id), whatever order
    the database returns them in.

  **Unexplained** events contradict the replayed state: a wake while running, a sleep while asleep, a failed wake
  while running, anything after a deletion other than a reactivation, opposite transitions in the same millisecond. **Inferred** events are
  those whose effect was assumed (above), and "hours from inferred starts" is the running time of intervals that
  began with one. For the current month, an app whose replayed state disagrees with its service's desired count now is
  a **MISMATCH**. Only events within the month are counted; earlier ones only set the state the month starts in.

  Each running hour costs the live release's task size at Fargate ARM prices plus one public IPv4 address (`PRICES`,
  eu-west-1, as billed in December 2026: $0.03238 per vCPU-hour, $0.00356 per GB-hour, $0.005 per address-hour).
  Known gaps: the events are recorded when a start completes, so image pull and start-up (about a minute per start)
  are missing, and a task stopping after a sleep runs a few seconds longer; a task size changed during the month is
  priced at the current size; a crash-looping app counts as running. "Projected" adds the rest of the month for apps
  running now.
- **Server apps (Lambda), not measured.** The control plane records no invocations or durations; use Cost Explorer by
  `easier:account` once the tags are active. Next step: read `AWS/Lambda` `Invocations` and `Duration` per function
  from CloudWatch (needs `cloudwatch:GetMetricData` for the control plane and the CloudWatch SDK client).
- **Storage, not measured.** EFS bills per file system and S3 per bucket. Next step: per-app bytes under
  `/app-data/<app_id>` (a periodic `du` from a task mounting the file system) and per-app S3 prefixes (S3 Storage Lens
  or a periodic listing of `apps/<app_id>/`).
- **Shared platform costs** are not split.

To check it against the bill: once the tags are active, take a finished month's container figure for one account
(e.g. the smoke account), subtract its public IPv4 share ($0.005 × running hours, untagged in the bill), and compare
it with Cost Explorer filtered to `easier:account=<user id>` and the service `Amazon Elastic Container Service`.
