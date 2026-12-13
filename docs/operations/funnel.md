# Activation funnel

Do people get from signing up to a shared app that someone else opens? The activation funnel answers from what the
control plane already records: users, releases and the audit log. There is no third-party tracking, and the report is
aggregate (counts, percentages, durations). Emails appear only in the operator-only drill-down.

Where to read it:

- **`GET /v1/ops/funnel?weeks=8`**: operators only (see [Operators](#operators)). JSON by default;
  `&format=text` returns the table the script prints; `&drilldown=1` adds each cohort user's milestones, with emails.
- **`scripts/ops/funnel.ts`**: the same report, run as a one-off task (see [The script](#the-script)).
- **The weekly email**: last week against the week before, sent to the operators on Monday morning (see
  [Weekly email](#weekly-email)).

The code is in `apps/control-plane/src/funnel.ts` (definitions and report), `funnel-email.ts` (the weekly email) and
`routes/ops.ts`.

## Definitions

Weeks run from Monday 00:00 UTC to the next Monday. A report covers the `weeks` complete weeks before the week
containing its "as of" time (default: now). Events after "as of" are ignored, so a report for a past moment can be
reproduced.

**Who counts.** Every user except the smoke account (`smoke@smoke.invalid`), service accounts (`service_accounts`) and
operators (`EASIER_OPERATOR_EMAILS` when the report runs). The report gives only how many accounts were left out.

Each user's milestones (all times are the first one, by "as of"):

| Milestone | Definition | Source |
| --- | --- | --- |
| **Sign-up** | The user's first sign-in: when their account was created. A magic link, including one to sign in to someone else's app, creates the account. | `users.created_at` |
| **First deploy** | The first time a release of an app they own went live (whoever deployed it). | `releases.activated_at`, by `apps.owner_user_id` |
| **First share** | The first sharing change on an app they own that widens access: visibility set to `org` or `public`, or a grant to someone other than the owner (including an approved access request or agent widening). Setting `restricted` or removing a grant doesn't count. | `app.share.updated` audit events |
| **First shared URL** | The first moment one of their apps was both live and shared: for each app, the later of its first deploy and its first share; the earliest over their apps. | the two above |
| **First viewer visit** | The first sign-in at the IAP to one of their apps by someone other than the owner (operators' visits don't count). | `app.viewer.first_visit` audit events |
| **Active on day 7** | Any activity of their own in **[sign-up + 7 days, sign-up + 14 days)** (exact milliseconds: day 7's first millisecond counts, day 14's doesn't). Activity: an authenticated request to the API (dashboard, CLI or agent), a sign-in to an app at its IAP, a deploy started (a release created) or any audited action they took. | `users.active_d7_at`, `releases.created_at`, audit events by the user |

**Time to the first shared URL** (target: under 30 s from deploy start), as the median (p50) and p90, nearest-rank
(the smallest value with at least p% of the values at or below it):

- **sign-up → URL**: first shared URL minus sign-up.
- **deploy start → URL**: first shared URL minus the start of that app's first live deploy (when its release was
  created). Sharing before deploying gives the deploy's own duration; sharing later gives the time until the share.

**Channel**: how the user's first deploy came in, by the credential of the request that created its release:

| Channel | Meaning |
| --- | --- |
| `dashboard` | the dashboard's cookie session |
| `cli` | a CLI token |
| `agent` | an agent token (the MCP server); also older releases created by an agent |
| `git` | a GitHub push or PR preview (no request credential) |
| `unknown` | a person, before channels were recorded (`releases.channel` is empty) |
| `none` | hasn't deployed yet |

### The two views

- **Week by week**: each user's milestone counted in the week it happened. Sign-ups, first deploys, first shares, first
  viewer visits and first shared URLs (with their durations) that week; "day-7 active" is the users whose day-7 window
  *closed* that week and how many of them were active in it.
- **By sign-up cohort**: the users who signed up that week, and how many of them reached each milestone by "as of".
  Day 7 counts only users whose window has closed ("pending": still open). Recent cohorts are still maturing: compare
  cohorts of the same age.

Both have the same rows split by channel in the JSON (`byChannel`); the text shows the channel split over all the
report's cohorts (`totals`).

## What it records

Everything above comes from existing records, except three small additions:

- **`releases.channel`**: `dashboard`, `cli` or `agent` (or empty outside a request), from the request's credential
  (`request-channel.ts`).
- **`app.viewer.first_visit`**: one audit event per app, at its first IAP sign-in (the code exchange,
  `POST /v1/auth/exchange`) by a non-owner. It doesn't say who: the actor is `system`. It appears in the app's
  activity log.
- **`users.active_d7_at`**: one timestamp per user, the first authenticated request or app sign-in inside their day-7
  window; written at most once, and never outside the window.

Not covered: visitors of a public app who never sign in (the IAP doesn't tell the control plane about anonymous
visitors), and API reads before these records existed (older day-7 activity comes from deploys and audited actions
only).

## Operators

An operator is a person listed in `EASIER_OPERATOR_EMAILS` (comma-separated, case-insensitive). Operators can read
`/v1/ops/*` and get the weekly email; they are left out of the funnel. Agent and service tokens are refused (`403
agents_cannot_read_ops`) even for an operator's account; anyone else gets `403 operator_only`.

To add or remove one, set the control-plane stack's **`OperatorEmails`** parameter (empty by default: no operators, no
email) with the whole new list. As an admin, use a change set that keeps every other parameter, with the
control-plane template of the live deploy (it must already have `OperatorEmails`). It's a parameter-only change: the
tasks restart with the new list.

```bash
AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev-cp \
  --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn \
  --template-url https://easier-cfn-artifacts-378529104742-euw1.s3.eu-west-1.amazonaws.com/templates/ci/<live commit sha>/easier-control-plane.yaml \
  --set OperatorEmails=you@example.com,colleague@example.com
```

An operator signs in to the dashboard as usual (a person's session or CLI token).

## The script

`scripts/ops/funnel.ts` prints the report. It only reads: no migrations, and the database refuses writes (a `READ
ONLY` transaction on Postgres; a SQLite file is opened read-only and never created). Run it as a one-off task of the
control plane's task definition like the other `scripts/ops` tools (it needs `DATABASE_URL` and reads
`EASIER_OPERATOR_EMAILS` from the task definition; see the `ops` helper in [Data-plane tokens](dataplane-tokens.md)):

```bash
ops bun scripts/ops/funnel.ts                         # the last 8 complete weeks
ops bun scripts/ops/funnel.ts --weeks 12 --json
ops bun scripts/ops/funnel.ts --as-of 2026-12-07T08:00:00Z
ops bun scripts/ops/funnel.ts --drilldown             # each cohort user's milestones, with emails (operators only)
ops bun scripts/ops/funnel.ts --email-preview         # the weekly email as it would be sent now; nothing is sent
```

Locally it reads `.easier-dev/control-plane.db` (or `EASIER_DEV_DIR`).

## Weekly email

From Monday 07:00 UTC, the control plane emails the operators the funnel of the week that just ended against the week
before: sign-ups, first deploys, first shares, first viewer visits, day-7 active, first shared URLs and their times
(median, p90), and last week's first deploys by channel. Plain text and simple HTML, through the magic-link mailer
(SES), one email to all operators. It holds no emails or other per-user data.

Every control-plane task runs the timer (a minute after start, then every 15 minutes); the week's row in
`scheduled_reports` (`kind = 'funnel_weekly'`, `period` = the week's Monday) is claimed by one task for 10 minutes, so
one task sends it. A failed send is retried an hour later, up to 5 attempts (`last_error` says why). A task that dies
after sending but before recording it can cause a second email once its claim expires. A week the control plane missed
entirely (down from Monday to the next Monday) is not sent late. It is off while `EASIER_OPERATOR_EMAILS` is empty.

To check: `SELECT * FROM scheduled_reports WHERE kind = 'funnel_weekly' ORDER BY period DESC`; the task logs
`[funnel] weekly email for the week of … sent`.

## Checking the numbers by hand

The report's week-by-week counts match these queries (Postgres; on SQLite drop the `::jsonb` part). Replace the
excluded emails with the smoke account and the operators, and the week's bounds:

```sql
-- Sign-ups in the week
SELECT COUNT(*) FROM users
WHERE created_at >= '2026-11-30T00:00:00.000Z' AND created_at < '2026-12-07T00:00:00.000Z'
  AND email NOT IN ('smoke@smoke.invalid', 'op@example.com')
  AND email NOT IN (SELECT email FROM service_accounts);

-- First deploys in the week
SELECT COUNT(*) FROM (
  SELECT a.owner_user_id, MIN(r.activated_at) AS first_deploy
  FROM releases r JOIN apps a ON a.id = r.app_id JOIN users u ON u.id = a.owner_user_id
  WHERE r.activated_at IS NOT NULL
    AND u.email NOT IN ('smoke@smoke.invalid', 'op@example.com')
    AND u.email NOT IN (SELECT email FROM service_accounts)
  GROUP BY a.owner_user_id
) f WHERE first_deploy >= '2026-11-30T00:00:00.000Z' AND first_deploy < '2026-12-07T00:00:00.000Z';

-- First viewer visits in the week: the same with
--   FROM audit_events e … WHERE e.event_type = 'app.viewer.first_visit', MIN(e.created_at)

-- First shares in the week
SELECT COUNT(*) FROM (
  SELECT a.owner_user_id, MIN(e.created_at) AS first_share
  FROM audit_events e JOIN apps a ON a.id = e.app_id JOIN users u ON u.id = a.owner_user_id
  WHERE e.event_type = 'app.share.updated'
    AND (e.metadata_json::jsonb ->> 'visibility' IN ('org', 'public')
         OR lower(e.metadata_json::jsonb -> 'grant' ->> 'email') <> lower(a.owner_email))
    AND u.email NOT IN ('smoke@smoke.invalid', 'op@example.com')
    AND u.email NOT IN (SELECT email FROM service_accounts)
  GROUP BY a.owner_user_id
) f WHERE first_share >= '2026-11-30T00:00:00.000Z' AND first_share < '2026-12-07T00:00:00.000Z';
```

`apps/control-plane/src/funnel.test.ts` runs the sign-up, first-deploy and viewer-visit queries against a seeded
history and compares them with the report.
