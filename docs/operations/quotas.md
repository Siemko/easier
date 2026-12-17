# Quotas and plans

Sign-up is open and every account's apps run on Easier's AWS account, so each account (the owner of the apps) has a
**plan** with limits. The control plane enforces them on every path; people see them in the dashboard (**Settings →
Usage**, each limit's note behind its ⓘ), with `easier usage` / `easier whoami`, and agents with the MCP tool `get_usage`.

## The limits

One place defines the plans and their limits: [`apps/control-plane/src/plans.ts`](../../apps/control-plane/src/plans.ts).
An account's plan is stored on its user row (`users.plan`, default `free`). Billing ([Billing with Polar](billing.md))
moves accounts between `free` and `pro` ($12/month) as their Polar subscriptions change; operators set any plan
(`internal`), which billing leaves alone. An operator can override single limits of one account
(`users.quota_overrides_json`), see below.

| Limit | What counts | Free | Pro | Internal | Refusal |
| --- | --- | ---: | ---: | ---: | --- |
| `active_apps` | The owner's apps that aren't deleted (paused ones too), PR previews excepted | 10 | 100 | 100 | 402 |
| `previews` | The owner's open pull request previews (a PR's close deletes its preview) | 5 | 20 | 50 | 402 |
| `deploys_per_day` | Releases created for the owner's apps in the last 24 hours (rolling), by anyone and any channel: dashboard, CLI, MCP, API, GitHub push, PR previews | 50 | 200 | 1,000 | 429 + `Retry-After` |
| `build_minutes_per_month` | Builds of the owner's apps in the calendar month (UTC): server releases (Lambda and ECS) and static sites with a build script, see below | 300 | 3,000 | 3,000 | 402 |
| `storage_bytes` | Bytes of the owner's releases whose files are kept (each app keeps its last 10 releases), see below | 1 GiB | 20 GiB | 50 GiB | 402 |
| `public_apps` | The owner's apps with `visibility = public` (not deleted); a PR preview mirroring a public parent doesn't count; one made public on its own (only possible before [#24](https://github.com/Siemko/easier/issues/24) refused sharing changes on previews) does. Previews mirror their parent: narrowing or deleting the parent narrows them with it. Organization-wide and per-person sharing don't count (wording for org sharing on consumer domains comes with issue #4). | 3 | 100 | 100 | 402 |
| `awake_containers` | "Apps on containers awake at once": the owner's container apps (a database, Streamlit or Gradio) holding a capacity slot (running, starting, or always on; sleeping apps don't count), across every environment | 3 | 10 | 10 | 402 |
| `always_on_apps` | The owner's apps kept always on (not deleted), grandfathered ones included, see below | 0 | 1 | 10 | 402 |
| `scheduled_crons` | `[[crons]]` in the live releases of the owner's apps that aren't deleted (paused ones too), PR previews excepted (their crons aren't scheduled); only checked while crons are scheduled ([Scheduled crons](crons.md)) | 5 | 50 | 100 | 402 |
| `cron_min_interval_minutes` | A floor, not counted: the shortest time allowed between two runs of one cron; the refusal's `used` is the cron's interval, `max` the floor | 15 | 5 | 1 | 402 |

**Free-plan rationale** (costs on the hosted account; reviewed by the owner):

- `active_apps` 10: an idle app costs next to nothing (S3 objects, an idle Lambda function or ECS service at 0 tasks, a
  log group, a Cloud Map entry: well under $0.10/month each); the cap bounds clutter and abuse.
- `previews` 5: previews are short-lived apps of the parent's owner; their own allowance keeps them from crowding out
  real apps, and from piling up on a busy repository.
- `deploys_per_day` 50: a static deploy is a few S3 PUTs; server deploys are also bounded by build minutes. 50 is far
  above a person's pace and stops an agent stuck in a deploy loop within the hour.
- `build_minutes_per_month` 300 (the owner's decision; 120 was proposed): CodeBuild ARM small is about $0.0034/min,
  ~$1/month per account at the cap; 1–3 minutes per build is 100–300 server deploys a month.
- `storage_bytes` 1 GiB: S3 at $0.023/GB-month (~$0.02 at the cap); ~20 releases at the 50 MB release cap, hundreds of
  typical ones.
- `public_apps` 3: public apps are reachable by anyone (egress ~$0.09/GB, phishing and spam hosting risk).
- `awake_containers` 3 (the cap that existed before plans): an awake container costs ~$0.36–1.07/day. Apps sleep after
  60 idle minutes, so the typical cost is far lower.
- `always_on_apps` 0: an always-on app holds a container all day (~$11–32/month), the free plan's biggest exposure
  before this limit. Free apps sleep when idle and wake on the next visit.
- `scheduled_crons` 5, `cron_min_interval_minutes` 15 (proposed, to be reviewed by the owner): a run is an EventBridge
  Scheduler invocation and an SQS message (~$1.40 per million together), so 5 crons every 15 minutes (~14,400
  runs/month) cost ~$0.02. The real exposure is on the app's side: a run wakes a sleeping database app (bounded by
  `awake_containers`), and the floor keeps one cron from becoming a load test on the app and the IAP.

**Pro** (the owner's decision, $12/month): ten times Free's apps and build minutes, 4× the previews and daily deploys,
20 GiB, 100 public apps, 10 database apps awake at once, **one** always-on app (at most ~$32/month of container time
on the largest size; typically far less), 50 scheduled crons running at most every 5 minutes (proposed with the
merge of scheduled crons, #41: to be reviewed by the owner).

### Always-on apps

`always_on_apps` is checked when the owner turns always on on (`PUT /v1/apps/:id/always-on`, the dashboard switch,
`easier always-on <app> on`), under the owner's lock after the capacity slot is reserved (a refusal rolls the
reservation back): 402 `quota_exceeded`. Turning it on again for an app that has it doesn't count against itself.

**Grandfathering.** The limit came with billing. Apps that were always on when it was deployed were marked
`apps.always_on_grandfathered = 1` by the migration (once, on the database that predates the column) and keep it:
they count (so a Free account with one can't turn on another), but no downgrade turns them off. Turning one off ends
it: turning it on again is checked against the limit like any other.

**Downgrades.** When billing moves an account to a plan with fewer always-on apps, the ones over the limit that
aren't grandfathered go back to sleeping when idle, the most recently turned on first (`apps.always_on_at`; audited
per app as `app.always_on.off` by `billing`).

`internal` is for service accounts (the production smoke test deploys every 30 minutes and is moved to it at control
plane start, `smoke-account.ts`) and the operators' own accounts: put yours on it once
(`bun scripts/ops/quota.ts --account you@example.com --plan internal --operator you@example.com --reason "operator"`).

### Build minutes

A build counts from its creation until its image was ready (`release_builds.built_at`), else until it ended; at most
60 minutes per build. **Months:** a build counts in each calendar month (UTC) for the part of it that falls in that
month (a build from 23:55 on the 31st to 00:02 counts 5 minutes in the old month and 2 in the new one); the check and
the usage report count the same way. **Reservation:** admitting a server deploy reserves the 10 minutes from now:
it's refused unless, in each month that reservation falls in, the minutes used there plus its part there fit (at
23:59 on the 31st, 1 minute counts in the old month and 9 in the new one; a refusal about the new month says so and
carries `month`). A build that hasn't started yet or is still running counts at least its 10 minutes until it ends. So concurrent deploys see each other, and together they can only go over the month's
minutes by what a build runs past its 10 minutes (builds take 1–3 minutes; 60 at most). A static site with a build script is built in CodeBuild ([Static sites with a build script](lambda.md#static-sites-with-a-build-script)) and counts the same way, from its creation until its build ended (the output is published after that, outside the count); static files deployed without a build use none. Where no static builder is configured, a build script is refused and nothing is counted.

### Storage and release pruning

Each app keeps its **last 10 releases**: the live one always, and the 9 most recent other published ones (its rollback
targets). Also kept: a release created in the last hour that isn't published yet (its files being uploaded, its build
being started), and any release a build, the Lambda function or the ECS service still uses or a queued op targets; an
older release that never went live is pruned. After every deploy that went live, or whose build started, the control
plane prunes the rest (`release-pruning.ts`, in the background; never for a refused deploy): a pruned release leaves the app's release list (dashboard, CLI, API), can't
be rolled back to (409 `release_pruned`), and its files are removed from the bucket (`apps/<app>/static|releases/
<release>/`) and the control plane's storage. A deleted app keeps none: its releases are pruned when it's deleted.

`storage_bytes` counts a release until its files are removed (`releases.artifacts_removed_at`), so deleting an app
frees its storage once the pruner removed its files (seconds later), not before. A removal that failed (S3 down) is
retried at the app's next deploy, by every control-plane task's hourly pruning pass (so a deleted app's files go
without anything deployed again), and by `scripts/ops/releases.ts --prune`; the release counts until then. The pass
covers every app with something to do: more than 10 kept releases, a deleted app's files, unfinished removals,
unpublished releases past their hour (on any app, however few releases it has), and removed prefixes to check again.

**Uploads in flight.** A release whose files go to the bucket is recorded as uploading (`releases.upload`) from its
creation until its upload finished (`settled`) or failed (`failed`). An upload has a deadline: 15 minutes for all of
its files and 2 minutes per file's request; past it the deploy fails (504 `upload_timed_out`, nothing published) and
the upload is marked failed. The attempt still counts toward that day's deploys, and its release counts as storage
until it's pruned. Its files are never removed while it's uploading (a file still arriving would outlive the
cleanup): the pruner waits until the upload settled, or an hour after the release was created (a control plane that
stopped mid-upload; well past the deadline). Defence in depth: once that hour has passed, the next pass lists a
removed release's prefix again (`releases.artifacts_verified_at`). Any object listed there (a PUT that S3 completed
after it was aborted), empty ones included, counts as storage again and is removed; the prefix is marked verified only
when a listing comes back empty. A deploy that fails after its upload started (its app deleted meanwhile, an
activation error) doesn't delete the release row: the row stays, pruned, as the record of its files until the pruner
removed them, and counts as storage until then (it also counts as that day's deploy). A release refused before any
upload leaves no row.

What isn't counted or removed: data in apps' SQLite databases on EFS (out of scope: storage is release bytes only;
EFS reports usage per file system, not per access point), server releases' container images in ECR and their Lambda
versions (ECR's lifecycle only expires untagged images), and build sources (the data bucket expires `_staging/` after
a day). Releases from before sizes were recorded have `bytes = -1` and count 0 until
`scripts/ops/releases.ts --backfill-bytes` measures them from the bucket (else from local files; ones found in neither
stay unknown).

## Who counts as the account

The **app's owner**. A deploy by an editor, an agent token or a GitHub push counts against the owner of the app; the
refusal then speaks of "this app's owner" instead of "you". A pull request's preview app is an app of its parent's
owner, counted in `previews` (not `active_apps`) and in the owner's deploys, build minutes and storage. The webhook
answers GitHub at once (202), so a preview or push refused for a quota is recorded in the parent app's log
(`quota.exceeded`, with the limit and usage) instead.

## Where they're enforced

Server-side, in the store, so every channel (dashboard, CLI, MCP and the API itself go through the same code):

- **Creating an app** (`POST /v1/apps`): `active_apps`. Reusing an existing slug you can edit isn't a new app.
- **Every deploy** (files, zip, GitHub, GitHub push, PR previews): the app must be within the plan's apps (below),
  then `deploys_per_day`, `storage_bytes`, and for server releases `build_minutes_per_month`, when the release row is
  created. That comes first: a container app's capacity
  slot is only reserved for an admitted deploy, and a deploy then refused for capacity discards its release.
  Rollbacks and cron "Run now" create no release and count nothing.
- **PR previews**: the push is cloned first; the preview is created (or a reopened PR's preview restored) only within
  `previews` and once its deploy is admitted, in one transaction; a restored preview comes back with its parent's
  sharing as it is now (never what it had when it was deleted). A preview this work added whose publish is then
  refused anyway (a concurrent deploy used the last of a quota) is deleted again, so the PR's next event can bring it
  back; only while that event is still the PR's latest (a newer event's work owns the preview, and may have published
  into it).
- **Pausing or resuming an app**: only from the state it was read in, under the owner's lock: an app deleted meanwhile
  is never brought back (404).
- **Making an app public** (`PUT /v1/apps/:id/shares`, an approved agent request): `public_apps`. An agent asking to
  make an app public over the limit is refused at once (no approval is created); an approval's decision and the change
  commit together, so one refused for the limit stays pending. Every visibility change takes the owner's lock: a
  narrowed parent narrows its live previews in the same transaction (audited on each preview, `app.share.updated`,
  their ACL events committed with it), as does deleting the parent (to private); a preview copying its parent's
  visibility (each deploy) reads the parent under the same lock.
- **Turning always on on**: `always_on_apps` (above).
- **Every deploy, while crons are scheduled** (`CronScheduler=enabled`): its crons against `cron_min_interval_minutes`
  and, with the owner's other apps' crons, `scheduled_crons`, in the same transaction as the other deploy quotas
  (`store.releases.create`). PR previews' releases aren't checked (their crons aren't scheduled). This is early
  feedback: what is actually scheduled is decided by the scheduler's pass, which applies both limits again to the live
  apps (a rollback, a downgrade, apps deployed before the limits or two deploys at once can't exceed them; the crons
  over the plan show "Not scheduled: over plan"). See [Scheduled crons](crons.md#limits).
- **Waking or starting a database app** (deploy, rollback, resume, always on, a visitor's wake, `container-wake.ts`):
  `awake_containers`, from the owner's plan, across environments. `EASIER_CONTAINER_CAP_PER_OWNER`, when set, is a
  ceiling on every plan's cap (unset: the plan alone). The environment's own cap (`EASIER_CONTAINER_CAP_PER_ENV`, 25)
  still answers 409 `container_capacity_reached`.

**Concurrency.** Each check runs in the transaction that commits what it allows, after locking the account's user row
(`UPDATE users SET quota_seq = quota_seq + 1`: a row lock on Postgres; SQLite serializes transactions), and reads the
state it checks after taking the lock. Awake database apps take the environment's capacity lock, then the owner's.
Tests: `store/quotas.cases.ts` and `release-pruning.cases.ts`, on SQLite and Postgres, including concurrent requests at
each boundary, with the interleavings that matter forced deterministically (`testing/pause.ts` stops a statement
until the test lets it go). Narrowing never refuses.

## The refusal

```json
{
  "error": "quota_exceeded",
  "limit": "deploys_per_day",
  "used": 50,
  "max": 50,
  "plan": "free",
  "message": "You deployed 50 times in the last 24 hours, the most the Free plan allows. You can deploy again in about 40 minutes. To raise the limit, request a higher one: https://github.com/Siemko/easier/issues/new?template=limit-increase.yml",
  "retry_after_s": 2400,
  "resets_at": "2026-12-11T09:30:00.000Z",
  "upgrade_url": "https://github.com/Siemko/easier/issues/new?template=limit-increase.yml"
}
```

- **429** for `deploys_per_day` (rate-like: it frees up by itself; `Retry-After` and `retry_after_s` say when, the
  message says it in words).
- **402 Payment Required** for the plan caps: they only go away by freeing something or a higher limit. Not 403: the
  caller is allowed to do this, just not this much.
- `upgrade_url`: on the Free plan with billing on, the dashboard's upgrade (`WEB_ORIGIN/settings#plan`), with
  `upgrade_plan: "pro"`; the message ends "Pro has higher limits: upgrade in Settings, <url>", and the dashboard's
  toast offers an **Upgrade to Pro** link. Only the account's owner gets that: someone refused on another account's
  app (an editor deploying) gets neither field, and the message ends "Pro has higher limits: ask the app's owner to
  upgrade." Otherwise (Pro, `internal`, or billing off) it's `EASIER_UPGRADE_URL`, set
  from the control-plane stack's `UpgradeUrl` parameter. Its default (also when the variable is unset) is the public
  **"Request a higher limit"** GitHub issue form,
  [`.github/ISSUE_TEMPLATE/limit-increase.yml`](../../.github/ISSUE_TEMPLATE/limit-increase.yml): no email needed, and
  it asks people not to post private details. An empty value means none (the message says to ask the Easier team).
- Extras: `storage_bytes` adds `requested` (the release's bytes); `build_minutes_per_month` `resets_at` and
  `reservation`; `awake_containers` `scope: "owner"`; `scheduled_crons` and `cron_min_interval_minutes` `requested`
  (the release's crons, or the cron's interval in minutes).
- `cron_min_interval_minutes` is a floor: it isn't in the usage report (`GET /v1/me/usage`); `scheduled_crons`' note
  there says it.

## Showing and changing an account

`scripts/ops/quota.ts` reads and writes the control plane's database directly (there is no admin API for plans). Every
change is recorded in the audit log under `account:<user id>` (`account.plan.changed`,
`account.quota_overrides.changed`) with the operator and the reason.

```bash
bun scripts/ops/quota.ts --plans                                     # every plan's limits
bun scripts/ops/quota.ts --account alice@acme.com                    # plan, usage and overrides
# Grant an exception (an override of single limits; the others keep the plan's value), e.g. for a "Request a higher
# limit" issue (find the account from the app named in it):
bun scripts/ops/quota.ts --account alice@acme.com --set active_apps=25 --set deploys_per_day=200 \
  --operator you@example.com --reason "workshop on 2026-12-15 (issue #123)"
# Remove it again (one limit, or all overrides):
bun scripts/ops/quota.ts --account alice@acme.com --clear active_apps --operator you@example.com --reason "workshop over"
bun scripts/ops/quota.ts --account alice@acme.com --clear-all --operator you@example.com --reason "workshop over"
# Move an account to another plan (your own operator account: internal):
bun scripts/ops/quota.ts --account ci@acme.com --plan internal --operator you@example.com --reason "CI service account"
```

`scripts/ops/releases.ts` is the release maintenance: `--backfill-bytes` measures releases of unknown size, `--prune`
prunes every app (the backlog from before pruning, and retries); both are idempotent and the pruning is audited per
app (`app.releases.pruned`). Run `--backfill-bytes --prune` once after deploying this.

Locally they use `EASIER_DEV_DIR` (default `.easier-dev`). In production, run them as one-off tasks of the control
plane's task definition (it has `DATABASE_URL` and `EASIER_S3_BUCKET`), e.g. with the `ops` helper from
[Data-plane tokens](dataplane-tokens.md): `ops bun scripts/ops/quota.ts --account alice@acme.com`. The audit trail:
`ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql\`SELECT created_at, actor_email, event_type, message FROM audit_events WHERE app_id LIKE ${"account:%"} ORDER BY created_at DESC LIMIT 50\`); process.exit(0)'`.

Lowering a limit below current usage (an override, a plan change, a downgrade when a subscription ends) deletes,
stops and makes private nothing. It refuses new things, and **deploys to the apps beyond the limit**: of the
account's apps (`active_apps`) or open previews (`previews`), the oldest up to the limit stay deployable and newer
ones are refused (402, `scope: "app"`, saying only the oldest can be deployed and to delete apps first); they keep
serving their current release, and deleting apps brings them back within the limit. Always-on apps over a lowered
`always_on_apps` go back to sleeping when idle when billing changes the plan (grandfathered ones excepted).

## Changing a plan's limits

1. Edit the plan in `PLANS` in [`plans.ts`](../../apps/control-plane/src/plans.ts) (keep the rationale comment in step
   with this page), and the tables here.
2. A new plan is a new key in `PLANS`; billing sets only `free` and `pro` (`BILLED_PLANS`), and a new self-serve plan
   also needs its Polar product (billing.ts). An account whose stored plan no longer exists falls back to `free`.
3. Deploy the control plane; limits apply to the next request. Nothing is migrated: usage is counted from the records
   (apps, releases, builds, container slots) each time.
