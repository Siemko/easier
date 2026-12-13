# Quotas and plans

Sign-up is open and every account's apps run on Easier's AWS account, so each account (the owner of the apps) has a
**plan** with limits. The control plane enforces them on every path; people see them in the dashboard (**Settings →
Plan and usage**), with `easier usage` / `easier whoami`, and agents with the MCP tool `get_usage`.

## The limits

One place defines the plans and their limits: [`apps/control-plane/src/plans.ts`](../../apps/control-plane/src/plans.ts).
An account's plan is stored on its user row (`users.plan`, default `free`); billing (issue #7) will set it. An
operator can override single limits of one account (`users.quota_overrides_json`), see below.

| Limit | What counts | Free | Internal | Refusal |
| --- | --- | ---: | ---: | --- |
| `active_apps` | The owner's apps that aren't deleted (paused ones too), PR previews included | 10 | 100 | 402 |
| `deploys_per_day` | Releases created for the owner's apps in the last 24 hours (rolling), by anyone and any channel: dashboard, CLI, MCP, API, GitHub push, PR previews | 50 | 1,000 | 429 + `Retry-After` |
| `build_minutes_per_month` | Builds of server releases (Lambda and ECS) of the owner's apps this calendar month (UTC): from the build's creation until its image was ready (`release_builds.built_at`), else until it ended; a running build counts until now; at most 60 minutes per build. Checked before a server release is created (static deploys don't need minutes). | 120 | 3,000 | 402 |
| `storage_bytes` | Bytes of every release (all files, as uploaded) of the owner's apps that aren't deleted. Releases are kept for rollback, so this only goes down when an app is deleted. | 1 GiB | 50 GiB | 402 |
| `public_apps` | The owner's apps with `visibility = public` (not deleted). PR previews mirror their parent and don't count. Organization-wide and per-person sharing don't count (wording for org sharing on consumer domains comes with issue #4). | 3 | 100 | 402 |
| `awake_containers` | The owner's apps with persistent storage holding a capacity slot (running, starting, or always on; sleeping apps don't count) | 3 | 10 | 402 |

**Free-plan rationale** (costs on the hosted account, to be reviewed by the owner):

- `active_apps` 10: an idle app costs next to nothing (S3 objects, an idle Lambda function or ECS service at 0 tasks, a
  log group, a Cloud Map entry: well under $0.10/month each); the cap bounds clutter and abuse.
- `deploys_per_day` 50: a static deploy is a few S3 PUTs; server deploys are also bounded by build minutes. 50 is far
  above a person's pace and stops an agent stuck in a deploy loop within the hour.
- `build_minutes_per_month` 120: CodeBuild ARM small is about $0.0034/min, ~$0.40/month per account at the cap;
  1–3 minutes per build is 40–100 server deploys a month.
- `storage_bytes` 1 GiB: S3 at $0.023/GB-month (~$0.02 at the cap); ~20 releases at the 50 MB release cap, hundreds
  of typical ones.
- `public_apps` 3: public apps are reachable by anyone (egress ~$0.09/GB, phishing and spam hosting risk).
- `awake_containers` 3 (the cap that existed before plans): an awake container costs ~$0.36–1.07/day. Apps sleep after
  60 idle minutes, so the typical cost is far lower, but 3 always-on apps on the largest size is ~$3/day, the free
  plan's biggest exposure.

`internal` is for service accounts (the production smoke test deploys every 30 minutes and is moved to it at control
plane start, `smoke-account.ts`) and the operators' own accounts.

**Not counted yet.** Data in apps' SQLite databases on EFS: EFS reports usage per file system, not per access point,
and measuring an app's directory would mean running a task in its access point. Releases (the 50 MB release cap and
`storage_bytes`) and `awake_containers` bound it meanwhile. Container images in ECR aren't counted either. Releases
from before quotas have size 0 (`releases.bytes`) until their app is deleted.

## Who counts as the account

The **app's owner**. A deploy by an editor, an agent token or a GitHub push counts against the owner of the app, and
a pull request's preview app is an app of its parent's owner (created and deployed under the owner's quotas). A
preview refused for a quota isn't created or deployed; the webhook answers GitHub at once (202), so the refusal is
recorded in the parent app's log (`quota.exceeded`, with the limit and usage) instead.

## Where they're enforced

Server-side, in the store, so every channel (dashboard, CLI, MCP and the API itself go through the same code):

- **Creating an app** (`POST /v1/apps`, a PR preview's first deploy) and **restoring** a reopened PR's preview:
  `active_apps`. Reusing an existing slug you can edit isn't a new app.
- **Every deploy** (files, zip, GitHub, GitHub push, PR previews): `deploys_per_day`, `storage_bytes`, and for server
  releases `build_minutes_per_month`. Checked early in the deploy pipeline (a refused deploy reserves no container
  slot) and again when the release row is created. Rollbacks and cron "Run now" create no release and count nothing.
- **Making an app public** (`PUT /v1/apps/:id/shares`, an approved agent request): `public_apps`. An agent asking to
  make an app public over the limit is refused at once (no approval is created); a human approving one over the limit
  gets the refusal and the request stays pending.
- **Waking or starting a container app** (deploy, rollback, resume, always on, a visitor's wake, `container-wake.ts`):
  `awake_containers`, from the owner's plan. `EASIER_CONTAINER_CAP_PER_OWNER`, when set, is a ceiling on every plan's
  cap (unset: the plan alone). The environment's own cap (`EASIER_CONTAINER_CAP_PER_ENV`, 25) still answers 409
  `container_capacity_reached`.

**Concurrency.** Each check runs in the transaction that commits what it allows, after locking the account's user row
(`UPDATE users SET quota_seq = quota_seq + 1`: a row lock on Postgres; SQLite serializes transactions), so two
requests at the boundary can't both pass (tests: `store/quotas.cases.ts`, on SQLite and Postgres). The exception is
`build_minutes_per_month`: minutes are only known once builds run, so builds started while under the limit may go over
it (by at most their duration); the next server deploy is refused.

## The refusal

```json
{
  "error": "quota_exceeded",
  "limit": "deploys_per_day",
  "used": 50,
  "max": 50,
  "plan": "free",
  "message": "You deployed 50 times in the last 24 hours, the most the Free plan allows. You can deploy again after 2026-12-11T09:30:00.000Z. To raise the limit, ask the Easier team.",
  "retry_after_s": 3600,
  "resets_at": "2026-12-11T09:30:00.000Z",
  "upgrade_url": "https://…"
}
```

- **429** for `deploys_per_day` (rate-like: it frees up by itself; `Retry-After` and `retry_after_s` say when).
- **402 Payment Required** for the plan caps: they only go away by freeing something or a higher plan (billing, issue
  #7). Not 403: the caller is allowed to do this, just not this much.
- `upgrade_url` is set when `EASIER_UPGRADE_URL` is configured on the control plane (until billing exists the message
  says to ask the Easier team). `storage_bytes` adds `requested` (the release's bytes), `build_minutes_per_month`
  `resets_at`, `awake_containers` `scope: "owner"`.

## Showing and changing an account

`scripts/ops/quota.ts` reads and writes the control plane's database directly (there is no admin API for plans). Every
change is recorded in the audit log under `account:<user id>` (`account.plan.changed`,
`account.quota_overrides.changed`) with the operator and the reason.

```bash
bun scripts/ops/quota.ts --plans                                     # every plan's limits
bun scripts/ops/quota.ts --account alice@acme.com                    # plan, usage and overrides
# Grant an exception (an override of single limits; the others keep the plan's value):
bun scripts/ops/quota.ts --account alice@acme.com --set active_apps=25 --set deploys_per_day=200 \
  --operator you@example.com --reason "workshop on 2026-12-15"
# Remove it again (one limit, or all overrides):
bun scripts/ops/quota.ts --account alice@acme.com --clear active_apps --operator you@example.com --reason "workshop over"
bun scripts/ops/quota.ts --account alice@acme.com --clear-all --operator you@example.com --reason "workshop over"
# Move an account to another plan:
bun scripts/ops/quota.ts --account ci@acme.com --plan internal --operator you@example.com --reason "CI service account"
```

Locally it uses `EASIER_DEV_DIR` (default `.easier-dev`). In production, run it as a one-off task of the control
plane's task definition (it has `DATABASE_URL`), e.g. with the `ops` helper from
[Data-plane tokens](dataplane-tokens.md): `ops bun scripts/ops/quota.ts --account alice@acme.com`. The audit trail:
`ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql\`SELECT created_at, actor_email, event_type, message FROM audit_events WHERE app_id LIKE ${"account:%"} ORDER BY created_at DESC LIMIT 50\`); process.exit(0)'`.

Lowering a limit below current usage refuses only new things (no app is deleted, stopped or made private).

## Changing a plan's limits

1. Edit the plan in `PLANS` in [`plans.ts`](../../apps/control-plane/src/plans.ts) (keep the rationale comment in step
   with this page), and the tables here.
2. A new plan is a new key in `PLANS` (billing will set `users.plan` to it). An account whose stored plan no longer
   exists falls back to `free`.
3. Deploy the control plane; limits apply to the next request. Nothing is migrated: usage is counted from the records
   (apps, releases, builds, container slots) each time.
