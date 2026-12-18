# End-to-end journey test

The [smoke test](smoke-test.md) proves that a static deploy reaches the IAP. The [agent evaluation](agent-eval.md)
proves that agents can deploy through MCP. Neither covers what a person does next: share with someone, revoke it, set
config and secrets, receive a webhook, run a cron, roll back, keep data across releases. `scripts/eval/journey.ts`
drives those through the API, against production, as the control plane's **e2e service accounts**, then deletes what
it created. The rest needs a person, an inbox or a card: that's the [manual checklist](#manual-checklist) below.

It runs daily and on demand ([E2E journey workflow](../../.github/workflows/e2e-journey.yml)). Run it by hand before an
announcement, and after any release that touches the IAP, the runtimes or sharing: **Actions → E2E journey → Run
workflow** (optionally only some parts).

**A failed run alerts.** Its `alert` job publishes to the alerts topic (an email starting `[easier] E2E journey
FAILED`, with the failed steps and a link to the run), on every failure: it runs once a day, so there is no
first-failure and recovery logic as in the [smoke test's](smoke-test.md). A run that was skipped (no secrets) or
cancelled doesn't alert. The job runs in the `e2e-journey` environment, so its OIDC subject is
`…:environment:e2e-journey:job_workflow_ref:Siemko/easier/.github/workflows/e2e-journey.yml@refs/heads/main`, which the
alerts role (`GitHubAlertsRole` in `infra/ops/easier-ops.yaml`) trusts besides the smoke and deploy workflows'. Until
the ops stack carries that trust (`scripts/deploy/ops-stack.sh`, an admin), the alert job fails to assume the role
and the run is red with no email. A journey that fails after that still alerts nobody if the topic has no confirmed
subscriber: check with the test publish in [Deploys and alerts](deploys-and-alerts.md).

## The accounts

The control plane provisions two accounts at every start from one secret, `EASIER_E2E_CREDENTIAL`
(`apps/control-plane/src/e2e-account.ts`), like the [smoke](smoke-test.md) and [eval](agent-eval.md) accounts. No
person signs in to them: `.invalid` domains can't receive a magic link.

| Account | Token | Why |
| --- | --- | --- |
| `e2e@e2e.invalid` | `token`, a **human** service token | The journey does what a person does: secrets, deleting apps, sharing with someone, making an app public. On the `internal` plan, which has room for a run and may share publicly without a review. |
| `viewer@e2e-viewer.invalid` | `viewer_token`, an **agent** service token | The person an app is shared with. Another domain, so another org: it's an outsider to the owner's apps. It only opens apps, so it gets an agent's permissions. |

Each token is its account's **only** credential, and never expires. Tokens can't be minted from it (so a leaked
token can't outlive its rotation), it can't use the operator endpoints, and every other token of the account is
deleted at every start. Each account is an org of its own and sees no one else's private or org-visible apps. The
funnel report leaves both out. The owner token is still the strongest credential of the three service accounts: it
can write secrets and delete apps, so it lives only in Secrets Manager and in the `e2e-journey` environment.

The script refuses any other account's token before touching anything, because it deletes the account's apps: its
own at the end, and at the start every app of the e2e account older than an hour (an earlier run that was cancelled
before its cleanup).

## Setup (once)

1. **The credential.** Create it in Secrets Manager:

   ```bash
   export AWS_PROFILE=private AWS_REGION=eu-west-1
   TOKEN="eas_$(openssl rand -hex 24)"
   VIEWER_TOKEN="eas_$(openssl rand -hex 24)"
   aws secretsmanager create-secret --name easier/hosted-dev/e2e-token \
     --secret-string "{\"token\":\"$TOKEN\",\"viewer_token\":\"$VIEWER_TOKEN\",\"generation\":1}"
   ```

   Then set the control-plane stack's `E2eTokenSecretArn` to the secret's full ARN (with its 6-character suffix). It
   adds the secret to the execution role's policy, an IAM change `scripts/deploy/cfn-update.ts` refuses, so it's the
   same hand-made admin change set as [Google sign-in's](google-sign-in.md) step 3, with `E2eTokenSecretArn` in place
   of `GoogleOAuthSecretArn` (change set name e.g. `admin-e2e-token`). In the same change set, if
   `DynamicRuntimeAllowlist` or `ContainerRuntimeAllowlist` isn't `*`, add `e2e@e2e.invalid` to it (the
   [capacity](#capacity-for-launch-day-aws-eu-west-1) command below shows them); otherwise the server and container
   parts fail with the allowlist's refusal.

   The control plane logs `e2e journey service accounts ready (e2e@e2e.invalid, viewer@e2e-viewer.invalid)` at
   startup. The journey is optional: a malformed credential doesn't stop the control plane, it logs `[e2e]
   EASIER_E2E_CREDENTIAL ignored, the e2e accounts are disabled: …` and revokes both accounts' tokens until it's
   fixed.

2. **The `e2e-journey` environment** (Settings → Environments → New environment, `e2e-journey`):

   - **Deployment branches and tags:** Selected branches and tags, add `main`. Only main's workflow can then read its
     secrets.
   - **Environment secrets:** `EASIER_E2E_TOKEN` = `$TOKEN` and `EASIER_E2E_VIEWER_TOKEN` = `$VIEWER_TOKEN` (the
     `eas_…` values only, not the JSON). Don't add them as repository secrets as well: those any branch's workflow can
     read.

   Without `EASIER_E2E_TOKEN` the workflow does nothing and succeeds, with a notice.

**Rotate:** new tokens, the existing secret's value with **generation + 1**, both environment secrets, then redeploy
the control plane (the new task revokes the old tokens). **Disable:** clear `E2eTokenSecretArn` (the same admin change
set) and redeploy; every token of both accounts is revoked, and re-enabling later needs a higher generation.

## Running the script

The workflow is the usual way. From a machine, with the same tokens:

```bash
EASIER_E2E_TOKEN=eas_… EASIER_E2E_VIEWER_TOKEN=eas_… bun run journey
```

| Variable | |
| --- | --- |
| `EASIER_E2E_TOKEN` | Required. The `e2e@e2e.invalid` service token (the credential's `token`). |
| `EASIER_E2E_VIEWER_TOKEN` | Optional. The viewer's service token (`viewer_token`). Without it, sharing with a person and revoking it are skipped. |
| `EASIER_API_URL` | Default `https://api.easier.sh`. For a local stack, `http://localhost:4000`. |
| `E2E_ONLY` | Comma-separated parts: `static`, `sharing`, `server`, `container` (default: all). |
| `E2E_KEEP=1` | Keep the apps (named `e2e-<run>-…`) to look at them, and skip the leftover sweep; otherwise they're deleted at the end, pass or fail. |

It takes about 10 minutes, mostly cloud builds and the container's start, and uses three apps and about six deploys.
It exits 1 if any step failed (2 if a token isn't the e2e accounts'). Each part stops at its first failure and the
others still run. Every line says what was checked.

### What it checks

| Part | Steps |
| --- | --- |
| Account | The control plane is healthy, the token is a human's, `/v1/me/usage` answers. |
| `static` | A new app is private. Deployed files are served to the signed-in owner. An anonymous visitor is sent to sign-in. Quarantine answers 451 and resume brings the app back. |
| `sharing` | Someone it isn't shared with lands on the access page. Sharing with them lets them in, and revoking locks them out again. Public: anonymous visitors get the page with the `X-Easier-Report-Abuse` header, and going back to private sends them to sign-in. Unapproved accounts: the `public_sharing_requires_review` refusal. |
| `server` | A `node:http` server is built in the cloud and runs on Lambda. Exact routes match, so `req.url` is `/` and not `/?` ([#88](https://github.com/Siemko/easier/pull/88)). The app receives the signed-in user's email. A config change and two secrets reach the running app without a deploy, and the app only reports that a secret is set. The webhook refuses unsigned and wrongly signed requests at the proxy and passes a signed one through without sign-in. Run now calls the cron and records the run. The audit log has the changes and no secret value. v2 goes live, and rolling back serves v1 again. |
| `container` | A `node:sqlite` app goes to ECS + EFS, writes and reads its database, and keeps its rows across a new release. |

The fixtures (`staticSite`, `serverApp`, `sqliteApp`) run on the local Node in `journey.test.ts`, so a failure in
production points at the platform, not the fixture.

**Locally**, start the control plane with a credential of your own (any two `eas_` + 48 hex tokens) and run the script
against it. The local stack has no Lambda, ECS or cron scheduler, so it checks the script and the API, not the AWS
runtimes:

```bash
# Terminal 1: the control plane, with the e2e accounts
EASIER_E2E_CREDENTIAL='{"token":"eas_…","viewer_token":"eas_…","generation":1}' bun run --cwd apps/control-plane dev
# Terminal 2: the IAP (IAP_PORT=8090 in both terminals if 8080 is taken)
bun run --cwd services/iap dev
# Terminal 3
EASIER_API_URL=http://localhost:4000 E2E_ONLY=static,sharing,server \
  EASIER_E2E_TOKEN=eas_… EASIER_E2E_VIEWER_TOKEN=eas_… bun run journey
```

## Manual checklist

Do these with fresh accounts and real devices. Tick each one and note the date and anything odd.

### Sign-up and sign-in
- [ ] **Magic link to a new Gmail address and a new Outlook address.** It arrives within a minute and lands in the
      inbox, not spam. The sender and subject look right. The link signs you in once; opening it again says it was
      used.
- [ ] **Google sign-in** with an account that has never used Easier: it creates the account and lands in the
      dashboard. Signing in with the same email by magic link reaches the same account.
- [ ] **Sign out everywhere** (Settings): the CLI token and the browser session both stop working.

### First deploy, as a maker would
- [ ] On the landing page, the Terms and Privacy links work, including from the sign-in dialog.
- [ ] Dashboard: **drop a folder** (a static site) and get a live private link. The first-run checklist moves on.
- [ ] Deploy a **template** from New app → Templates.
- [ ] **On a phone:** sign in, open the app list and an app's page, and share an app.

### CLI and agents
- [ ] `curl -fsSL https://www.easier.sh/install.sh | sh` on macOS and on Linux, and `install.ps1` on Windows. Then
      `easier login`, `easier deploy ./site`, `easier share <app> someone@…`, `easier logs`, `easier env set`,
      `easier rollback`.
- [ ] `npx easier-sh deploy` without installing anything.
- [ ] **Claude Code plugin:** `/plugin marketplace add Siemko/easier`, `/plugin install easier@easier`, paste a new
      agent token. Then ask: "put this folder online and share it with <second account>". The share needs approval:
      the link works, and the grant applies once a human approves it. Ask it to set a secret: it explains that a
      person has to.
- [ ] One more client from the README (Cursor or VS Code one-click install) with a fresh agent token.

### Sharing as the other person
- [ ] The second account opens a private app's link and lands on **Request access**. The owner sees the request in
      the dashboard and approves it, and the second account can open the app.
- [ ] **Org sharing** between two accounts on the same company domain.

### GitHub
- [ ] Connect GitHub, then **New app → GitHub** from a private repository. Pushing to its branch deploys it.
- [ ] Open a pull request: a preview app appears, shared like its parent, with a comment carrying the link. Closing
      the PR removes the preview.

### Database apps over time
- [ ] Leave a SQLite app idle for more than an hour. Opening it shows the wake page, and it comes back in about a
      minute with its data.
- [ ] **Always on** (Pro): turn it on, check the app doesn't sleep, turn it off.
- [ ] A scheduled cron (`schedule = "rate(1 hour)"`) runs on its own. Its run appears in the app's Jobs tab.

### Billing (production Polar)
- [ ] **Upgrade to Pro** with a real card. The plan and limits change within a minute (Settings, `easier usage`).
- [ ] The checkout shows the right price in USD, EUR and PLN (open it from a VPN or change the country), never 0.
- [ ] The customer portal opens from Settings. Cancel: the plan stays Pro until the period ends. Refund the charge in
      Polar.

### Abuse handling
- [ ] On a public app, `/__easier/report` opens the report form. Submitting it emails the operators within a minute,
      and the report shows in `/ops/abuse`.
- [ ] Quarantining from `/ops/abuse` takes the app down at once, and resuming brings it back.

### Capacity for launch day (AWS, `eu-west-1`)
Sign-ups, builds and wakes arrive at once after an announcement. Check the limits, and raise them early (some take
days):

```bash
aws sesv2 get-account --region eu-west-1 \
  --query '{production: ProductionAccessEnabled, perDay: SendQuota.Max24HourSend, perSecond: SendQuota.MaxSendRate}'
aws service-quotas get-service-quota --region eu-west-1 --service-code lambda --quota-code L-B99A9384  # concurrent executions
aws service-quotas list-service-quotas --region eu-west-1 --service-code codebuild \
  --query "Quotas[?contains(QuotaName, 'concurrent')].[QuotaName,Value]" --output table
aws service-quotas get-service-quota --region eu-west-1 --service-code fargate --quota-code L-3032A538  # On-Demand vCPU
aws cloudformation describe-stacks --region eu-west-1 --stack-name easier-hosted-dev-cp \
  --query "Stacks[0].Parameters[?contains(ParameterKey, 'Allowlist') || ParameterKey=='ContainerSleep' || ParameterKey=='StaticBuilds' || ParameterKey=='CronScheduler']" \
  --output table
```

- [ ] SES has production access, and its daily quota covers several thousand sign-ups.
- [ ] Lambda concurrency is at least 1,000 (new accounts can start at 10).
- [ ] CodeBuild concurrency and Fargate vCPU cover a burst of builds and wakes.
- [ ] The allowlists match what the README promises. `ContainerSleepAllowlist` is `*`, so every account's database
      apps sleep. Static builds are on for everyone, or the refusal says clearly what to do instead.
