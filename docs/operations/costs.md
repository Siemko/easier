# Costs

Usage by anyone with an account is billed to Easier's AWS account. Three guardrails, from coarse to fine:

1. **The monthly budget** on the whole account alerts the alerts topic at 80% and 100% of actual spend and 100% of
   the forecast: see [Deploys and alerts](deploys-and-alerts.md), "Budget", for the default, how to change the
   threshold and how to test-fire it.
2. **Cost allocation tags** on every per-app resource, so Cost Explorer can split the bill by app and by account.
3. **`scripts/ops/usage-estimate.ts`**, a per-account estimate from the control plane's own records, for operators
   (not shown to users yet).

## Cost allocation tags

| Tag | Value |
| --- | --- |
| `easier:app` | the app's id (`app_…`) |
| `easier:account` | the app owner's **user id** (`usr_…`), never the email: tags end up in billing data and exports |
| `easier:env` | the environment (`hosted-dev`) |

They are billing-only. Authorization keeps using `easier-app-id` (the permissions boundary, task and Cloud Map
access), which the environment role can't add or change on existing resources.

What gets them, and when:

| Resource | At creation | Existing ones |
| --- | --- | --- |
| Lambda function (server app) | right after the first rollout | at every rollout: deploy, config or secrets change |
| Lambda execution role, its log group | right after the first rollout | same |
| ECS service (container app) | `CreateService` tags; `propagateTags: SERVICE` copies them to every task it starts | at every prepared op: deploy, rollback, config change, restart (not a wake that reuses the serving revision) |
| ECS task definition revision | `RegisterTaskDefinition` tags | new revisions only (old ones cost nothing) |
| EFS access point | `CreateAccessPoint` tags | at every prepared op |
| ECS task role, the app's log group | at the first prepared op | same |

Tagging is best effort: a failure never fails a rollout or an op. It is logged as
`[lambda-runtime] cost tags of <app> incomplete: …` or `[container-runtime] cost tags of <app> incomplete: …`.
Running tasks keep the tags they started with; a task started before its service was tagged gets them at its next
start (a wake, deploy or restart). Not tagged: Cloud Map services (their tagging permission allows only the
authorization tags; Cloud Map's per-instance charge is cents a month), images in ECR, and S3 objects (static releases
share the data bucket).

What the tags can and can't split:

- Fargate (vCPU, memory) and Lambda (requests, duration) per app and account: yes, from the task's and function's
  tags. The task's public IPv4 address is billed under Amazon Virtual Private Cloud, by its network interface, which
  doesn't carry the task's tags.
- CloudWatch Logs ingestion and storage: yes, by log group.
- EFS: no. EFS bills per file system, so the access point tags don't split storage; per-app storage would need the
  bytes under `/app-data/<app_id>` (not measured yet).
- Shared costs (load balancers, Aurora, the IAP and control-plane tasks, NAT/VPC, Route 53) have no app.

### Permissions (admin deploy)

Tags at creation use the environment role's existing create-time permissions. Tagging existing resources needs two
statements in `ControlPlaneRole` (`infra/byoc/cloudformation/easier-dataplane.yaml`): `CostTagAppResources`
(`lambda:TagResource`, `logs:TagResource`, `ecs:TagResource`, `iam:TagRole` on the environment's app functions, app
log groups, app services and app roles) and `CostTagAppAccessPoints` (`elasticfilesystem:TagResource` on access
points carrying `easier-app-id`), both limited to the three keys above by `aws:TagKeys`.

It is an IAM change, so CI refuses it: an admin deploys the data-plane template with the admin service role, as in
[Data-plane tokens](dataplane-tokens.md), step 2 (`aws cloudformation deploy … --s3-bucket
easier-cfn-artifacts-378529104742-euw1 --s3-prefix templates/admin --no-execute-changeset --role-arn
arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin`, review, execute). This change modifies only
`ControlPlaneRole` (its inline policy grows by about 860 characters, to about 8,500 of IAM's 10,240 for a role's
inline policies); anything else in the change set is another pending template change. The control plane can ship before or
after it: until the role is updated, the tagging calls on existing resources fail with AccessDenied and are logged,
and nothing else changes.

### Activating the tags (account owner, once)

Cost Explorer shows only activated tags. Activation needs billing access in the management (payer) account; this
account is standalone, so it is its own. A tag key can be activated once AWS has seen it on a resource (about 24 hours
after the first tagged rollout), takes up to 24 hours to show in Cost Explorer, and is not retroactive: costs before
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

`scripts/ops/usage-estimate.ts` estimates a month's usage per account from the control plane's database, read-only.
Run it as a one-off task of the control plane's task definition like the other `scripts/ops` tools (it needs
`DATABASE_URL`; see the `ops` helper in [Data-plane tokens](dataplane-tokens.md)):

```bash
ops bun scripts/ops/usage-estimate.ts --env hosted-dev                      # this month so far, and projected
ops bun scripts/ops/usage-estimate.ts --env hosted-dev --month 2026-11 --apps
ops bun scripts/ops/usage-estimate.ts --env hosted-dev --json
```

One row per account (owner user id and email), with each owner's container apps' running hours and their estimated
cost so far and projected for the month, plus how many server and static apps the owner has. `--apps` lists every
app. The code is `apps/control-plane/src/usage-estimate.ts`, so the control plane can serve it later.

**How it's estimated** (everything here is an estimate):

- **Container apps, measured.** The task's running time is rebuilt from the app's audit events: `app.deployed`,
  `app.rolled_back`, `app.woke`, `app.restored`, `app.maintenance_hold.off` and a resume (`app.state.changed` to
  `active`) start it; `app.slept`, `app.wake_failed`, `app.maintenance_hold.on`, `app.deleted` and a quarantine stop
  it. The state before the month comes from the last such event before it. Each running hour costs the live
  release's task size at Fargate ARM prices plus one public IPv4 address (`PRICES`, eu-west-1, as billed in
  December 2026: $0.03238 per vCPU-hour, $0.00356 per GB-hour, $0.005 per address-hour). Known gaps: the events are
  recorded when a start completes, so image pull and start-up (about a minute per start) are missing, and a task
  stopping after a sleep runs a few seconds longer; a task size changed during the month is priced at the current
  size; a crash-looping app counts as running. "Projected" adds the rest of the month for apps running now. An app
  whose rebuilt state disagrees with its service's desired count now is flagged `MISMATCH` (e.g. audit rows
  missing).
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
