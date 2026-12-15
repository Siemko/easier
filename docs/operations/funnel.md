# Activation funnel

Do people get from signing up to a shared app that someone else opens? The activation funnel answers from what the
control plane already records (users, releases, the audit log) and the IAPs' activity reports. There is no
third-party tracking, and the report is aggregate (counts, percentages, durations). Emails appear only in the
operator-only drill-down.

Where to read it:

- **The dashboard's Activation funnel page** (`/ops/funnel`, under "Operators" in the navigation, shown to operators
  only): the week-by-week, cohort and channel tables for the last 4 to 26 weeks.
- **`GET /v1/ops/funnel?weeks=8`**: operators only (see [Operators](#operators)). JSON by default;
  `&format=text` returns the table the script prints; `&drilldown=1` adds each cohort user's milestones, with emails.
- **`scripts/ops/funnel.ts`**: the same report, run as a one-off task (see [The script](#the-script)).
- **The weekly email**: last week against the week before, sent to the operators on Monday morning (see
  [Weekly email](#weekly-email)).

The code is in `apps/control-plane/src/funnel.ts` (definitions and report), `funnel-email.ts` (the weekly email),
`routes/ops.ts` and `apps/web/src/dashboard/OpsFunnelPage.tsx`.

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
| **First shared URL** | The first moment one of their apps was live and shared *at the same time* (see below); the earliest over their apps. | releases, `app.share.updated`, `app.state.changed`, `app.deleted` |
| **First viewer visit** | The first visit to one of their apps by someone else: a request by a signed-in user other than the owner (with a new or an existing IAP session), or a page load by a visitor who isn't signed in (a public app). | `app_first_visits` (from the IAPs' activity reports) |
| **Active on day 7** | Any activity of their own in **[sign-up + 7 days, sign-up + 14 days)** (exact milliseconds: day 7's first millisecond counts, day 14's doesn't). Activity: an authenticated request to the API (dashboard, CLI or agent), a sign-in to an app at its IAP, a deploy they started (a release created, not by GitHub) or any audited action they took. Not theirs: GitHub's deploys (`git`), and activations a runtime records later on the deployer's behalf (`app.deployed`, `app.rolled_back`; the deploy's start counts instead). | `users.active_d7_at`, `releases.created_at`, audit events by the user |

**Live and shared.** Each app's history is replayed in time order. It is *live* from its first release's activation
on, except while its state is anything but `active` (quarantined, suspended: `app.state.changed`) or it is deleted
(`app.deleted`; a later `app.state.changed` to `active` brings it back). It is *shared* while its visibility is `org`
or `public` or someone other than the owner has a grant: `app.share.updated` events set the visibility, add a grant
(`grant`) or remove one (`removed`). An app shared, unshared, then deployed has no shared URL until it is shared again.

**Time to the first shared URL** (target: under 30 s from deploy start), as the median (p50) and p90, nearest-rank
(the smallest value with at least p% of the values at or below it):

- **sign-up → URL**: first shared URL minus sign-up.
- **deploy start → URL**: first shared URL minus the start of the deploy the app was serving at that moment (when its
  release was created; after a rollback (`app.rolled_back`), the release rolled back to). Sharing before deploying gives the deploy's own duration; sharing later gives the time until
  the share.

The templates and the dashboard's first-run checklist aim at under 60 s from sign-up to a shared URL; how to read that
for template users from this report: [Templates](templates.md#reading-the-60-second-goal).

**Step conversions** (cohort view): *deploy → share*, of the cohort's users who deployed, how many shared; *share →
view*, of those who shared, how many got a viewer visit.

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
- **By sign-up cohort**: the users who signed up that week, how many of them reached each milestone by "as of", and
  the step conversions. Day 7 counts only users whose window has closed ("pending": still open). Recent cohorts are
  still maturing: compare cohorts of the same age.

Both have the same rows split by channel in the JSON (`byChannel`); the text shows the channel split over all the
report's cohorts (`totals`).

## What it records

Everything above comes from existing records, except three small additions:

- **`releases.channel`**: `dashboard`, `cli` or `agent` (or empty outside a request), from the request's credential
  (`request-channel.ts`).
- **`app_first_visits`**: one row per app (its primary key), at its first visit by someone other than the owner, with
  its kind (`viewer` or `anonymous`), plus an `app.viewer.first_visit` audit event (actor `system`) in the app's
  activity log. Never who. The IAP counts visits per app (`visits` in its activity report, every minute, for every
  kind of app; docs/design/4b-ecs-efs.md §6.4): requests by signed-in users other than the owner (by the route's owner
  grant and email), and page loads (`GET`/`HEAD` asking for HTML) by visitors who aren't signed in. `/__easier/*`
  paths don't count. Its time is the IAP's (see [Where a visit's time comes from](#where-a-visits-time-comes-from)).
  The control plane records an app's first one whatever the sleep mode, keeping the earliest reported time: a report
  that arrives later (a delayed IAP) but carries an earlier visit moves the row's time earlier
  (a conditional update), whichever task receives it. Two tasks recording it at once insert one row (`ON CONFLICT DO
  NOTHING`); only the insert writes the audit event, whose time is when it was first recorded (the funnel reads the
  row). Each task remembers each app's recorded time, so a report no earlier than it costs no query. An IAP sign-in (the code exchange) is not a visit: the request that follows it
  is, in the IAP's next report.
- **`users.active_d7_at`**: one timestamp per user, the first authenticated request or app sign-in inside their day-7
  window; written at most once, and never outside the window (an app sign-in reads the user's row first and writes
  only inside the window).

Not covered: an owner visiting their own public app while signed out counts as an anonymous visit (the IAP can't tell
them apart), as does an operator signed in to someone's app as a viewer (support); IAPs report only on ECS (not in a
local `bun run dev`); API reads before these records existed (older day-7 activity comes from deploys and audited
actions only).

### Where a visit's time comes from

The IAP's clock: each app's line in a report carries `first_at_ms`, when the first visit since the previous report
came (Unix ms, UTC), so a report received after Monday 00:00 UTC keeps a Sunday visit in Sunday's week. An older IAP
sends only the visit's age at the report (`first_ms_since`); the control plane records the receipt time minus it, with
the age counted up to 24 h. `first_at_ms` is bounded by the receipt time:

- Up to 30 s after the receipt (clock skew): recorded at the receipt, silently.
- More than 30 s after it, or earlier than receipt − max(60 s, reported age) − 5 min, with the reported age counted up
  to 24 h: clamped to that bound (the receipt, or the earliest time) and logged. The reported age extends the lookback
  for visits carried over from reports that weren't delivered (a control-plane outage), so an IAP can move a first
  visit back about a day at most.
- A `first_at_ms` no date can hold (beyond 8.64e15) refuses the report (400 `invalid_report`).

The log line, in `/easier/hosted-dev/control-plane`, starts with `[funnel] clamped an IAP's first visit time`
(followed by the environment, the app, and the reported, received and recorded times). It's logged once per
environment per control-plane task, so several tasks, or a restart, log it again. The visit lands at the bound:
usually minutes off its real time, which rarely changes a weekly count, but after a long outage (visits carried over
for hours) it can be hours off and land in the next week. If you see it, check the clock of
the environment's IAP tasks; a line that repeats every few minutes (across tasks and restarts) needs a look.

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

An operator signs in to the dashboard as usual (a person's session or CLI token); `GET /v1/me` says `is_operator:
true`, and the dashboard shows the Activation funnel page.

## The script

`scripts/ops/funnel.ts` prints the report (`--help` for the options). It only reads, except `--send`: no migrations,
and the database refuses writes (a `READ ONLY` transaction on Postgres; a SQLite file is opened read-only and never
created). `--send` writes only the week's delivery record. Run it as a one-off task of the
control plane's task definition like the other `scripts/ops` tools (it needs `DATABASE_URL` and reads
`EASIER_OPERATOR_EMAILS` from the task definition; see the `ops` helper in [Data-plane tokens](dataplane-tokens.md)):

```bash
ops bun scripts/ops/funnel.ts                         # the last 8 complete weeks
ops bun scripts/ops/funnel.ts --weeks 12 --json
ops bun scripts/ops/funnel.ts --as-of 2026-12-07T08:00:00Z
ops bun scripts/ops/funnel.ts --drilldown             # each cohort user's milestones, with emails (operators only)
ops bun scripts/ops/funnel.ts --email-preview         # the weekly email as it would be sent now, and its status
ops bun scripts/ops/funnel.ts --send                  # send last week's email now (refused if sent or uncertain)
ops bun scripts/ops/funnel.ts --send --force          # send it anyway: check the operators didn't get it first
```

Locally it reads `.easier-dev/control-plane.db` (or `EASIER_DEV_DIR`).

## Weekly email

From Monday 07:00 UTC, the control plane emails the operators the funnel of the week that just ended against the week
before: sign-ups, first deploys, first shares, first viewer visits, day-7 active, first shared URLs and their times
(median, p90), and last week's first deploys by channel. Plain text and simple HTML, through the magic-link mailer
(SES), one email to all operators. It holds no emails or other per-user data.

Every control-plane task runs the timer (a minute after start, then every 15 minutes). Delivery is **at most once**:
the week's row in `scheduled_reports` (`kind = 'funnel_weekly'`, `period` = the week's Monday) moves through these
states (`state`, `claimed_by`):

| State | Meaning | Next |
| --- | --- | --- |
| `''` | due | a task claims it: `sending`, *before* the email goes to SES |
| `sending` | one task is sending it (or stopped while sending) | `sent`, `retry` or `uncertain`; no other task claims it, however long it takes |
| `sent` | SES accepted it | done |
| `retry` | SES refused it (a 4xx answer: throttling, a rejected address; nothing went out) | claimable again an hour later, up to 5 attempts |
| `uncertain` | it may have gone: the send timed out (30 s), the connection dropped, SES answered 5xx, or it went out but recording that failed | never sent again automatically |

The send makes one attempt (no SDK retry, which could deliver twice). A week sent by a version without these states
(`sent_at` set, `state` empty) is marked `sent` by the migration, and both send paths also refuse a week with
`sent_at` set (an older task may still write such rows during a rolling deploy). An `uncertain` week (or one stuck in `sending`
because its task died) is logged (`[funnel] WARNING: … may or may not have been sent`) and left to an operator: ask
the operators whether it arrived, and if not, `scripts/ops/funnel.ts --send --force`. A week the control plane missed
entirely (down from Monday to the next Monday) is not sent late. It is off while `EASIER_OPERATOR_EMAILS` is empty.

To check: `scripts/ops/funnel.ts --email-preview` prints the week's status, or
`SELECT period, state, attempts, last_error, sent_at FROM scheduled_reports WHERE kind = 'funnel_weekly' ORDER BY
period DESC`; the task logs `[funnel] weekly email for the week of …: sent to N operator(s)`.

## The "Shared with Easier" line

A visitor who has to sign in to a shared app, or wake a sleeping one, passes through a page of ours: the sign-in
page, "Check your inbox", the magic link's confirmation (on the way to an app), "You need access", and the Starting
page of a sleeping app. (A running public app is served directly, so its visitors see none of these.) Each
carries a muted line at the bottom, "Shared with Easier · Deploy and share your own app →", opening a new tab so the
visitor keeps their sign-in. App responses are never modified (see `services/iap/internal/proxy/report.go`).

Every link goes to `GET /go/easier?from=<placement>` on the control plane (`signin`, `inbox`, `confirm`,
`request-access`, `starting`; anything else is `unknown`), which logs one line and redirects to the web app's landing
page with `utm_source=easier-app&utm_medium=share&utm_content=<placement>`, with `Referrer-Policy: no-referrer`. Nothing
about the visitor or the app is recorded. Clicks per placement, from the control plane's log group:

```
fields from | filter event = "share_promo_click" | stats count() by from
```

`EASIER_SHARE_PROMO=off` (or `false`, `0`) turns the line off. The control plane (its pages) and the IAP (the Starting
page) each read it, so set it on both task definitions; neither stack template sets it, so the default is on.
`/go/easier` keeps redirecting either way. Link prefetchers and bots can add a few
clicks. The code is in `apps/control-plane/src/share-promo.ts` and `routes/share-promo.ts`.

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

-- First viewer visits in the week (app_first_visits.at is epoch milliseconds)
SELECT COUNT(*) FROM (
  SELECT a.owner_user_id, MIN(v.at) AS first_visit
  FROM app_first_visits v JOIN apps a ON a.id = v.app_id JOIN users u ON u.id = a.owner_user_id
  WHERE u.email NOT IN ('smoke@smoke.invalid', 'op@example.com')
    AND u.email NOT IN (SELECT email FROM service_accounts)
  GROUP BY a.owner_user_id
) f WHERE first_visit >= 1795996800000 AND first_visit < 1796601600000;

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
