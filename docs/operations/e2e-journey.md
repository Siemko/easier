# End-to-end journey test

The [smoke test](smoke-test.md) proves that a static deploy reaches the IAP. The [agent evaluation](agent-eval.md)
proves that agents can deploy through MCP. Neither covers what a person does next: share with someone, revoke it, set
config and secrets, receive a webhook, run a cron, roll back, keep data across releases. `scripts/eval/journey.ts`
drives those through the API, against production, as a real (test) account, then deletes what it created. The rest
needs a person, an inbox or a card: that's the [manual checklist](#manual-checklist) below.

Run both before an announcement, and after any release that touches the IAP, the runtimes or sharing.

## Running the script

```bash
EASIER_E2E_TOKEN=eas_… \
EASIER_E2E_VIEWER_TOKEN=eas_… EASIER_E2E_VIEWER_EMAIL=viewer@… \
bun run journey
```

| Variable | |
| --- | --- |
| `EASIER_E2E_TOKEN` | Required. A **CLI token** (Settings → CLI token, or `easier login`) of the test account. Agent tokens can't set secrets or delete apps, so they're refused. |
| `EASIER_E2E_VIEWER_TOKEN`, `EASIER_E2E_VIEWER_EMAIL` | Optional. A token and the email of a **second** account. They test sharing with a person and revoking it; without them those steps are skipped. |
| `EASIER_API_URL` | Default `https://api.easier.sh`. For a local stack, `http://localhost:4000`. |
| `E2E_ONLY` | Comma-separated parts: `static`, `sharing`, `server`, `container` (default: all). |
| `E2E_KEEP=1` | Keep the apps (named `e2e-<run>-…`) to look at them; otherwise they're deleted at the end, pass or fail. |

**The test account.** Use a dedicated account on a domain you own (not a consumer domain such as gmail.com, whose
accounts can't share org-wide), on the plan you want to test. For the public-sharing steps, approve it once:
`bun scripts/ops/abuse.ts approve-public <email> --operator <you> --reason "e2e journey"` (as a one-off task of the
control plane's task definition, like the other [ops scripts](README.md)). Unapproved, the script checks the
guardrail's refusal instead and prints that command. The run needs room for three apps and about six deploys of the
account's daily allowance.

It takes about 10 minutes, mostly cloud builds and the container's start. It exits 1 if any step failed. Each part
stops at its first failure and the others still run. Every line says what was checked.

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

**Locally**, the script runs against `bun run dev` (with `IAP_PORT` if 8080 is taken) using dev-login tokens
(`POST /v1/auth/login` with `{"email": "…", "client": "cli"}`). The local stack has no Lambda, ECS or cron scheduler,
so it checks the script and the API, not the AWS runtimes: run it with `E2E_ONLY=static,sharing,server`.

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
