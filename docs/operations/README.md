# Operations

Runbooks for operating Easier's hosted environment (`hosted-dev`, AWS `eu-west-1`). Account IDs, stack names and
profiles are that deployment's; adapt them for your own.

| Runbook | What it covers |
| --- | --- |
| [Deploys and alerts](deploys-and-alerts.md) | The `Deploy` workflow, rollbacks, the ops stack's AWS roles, which CloudFormation service role to use, alerts, and the one-time setup. |
| [Roll-forward-only releases](releases.md) | Releases whose migration the previous image can't run against: snapshot, deploy, verify. |
| [Revoking credentials in an incident](incident-credentials.md) | `scripts/ops/revoke-tokens.ts`: sign one user, or everyone, out everywhere. |
| [Sign-in, tokens and sign-out](sign-in-and-tokens.md) | How sessions and tokens work: cookies, hashing at rest, lifetimes, sign out everywhere, upgrades. |
| [Google sign-in](google-sign-in.md) | Setting up the Google OAuth client, how sign-in and account linking work, the IAP's sign-in state, release order. |
| [GitHub App](github-app.md) | Creating the GitHub App deploys and PR previews come from, its secret and stack parameter, the connect flow's security, release order. |
| [Data-plane tokens](dataplane-tokens.md) | Per-environment IAP credentials: where they live, rotation, pre-checks, the cutover from the shared token. |
| [IAP sync](iap-sync.md) | How IAPs learn about apps, sharing and revocations (outbox, stream, snapshot), signs of a stale IAP, what to check and how to fix it. |
| [App domain](app-domain.md) | Apps at `<slug>.easierapps.online`: certificate, DNS, how apps move to a new domain, the cutover and its rollback. |
| [Production smoke test](smoke-test.md) | `scripts/smoke.ts`, its schedule and alerts, and the smoke service account's credential. |
| [End-to-end journey](e2e-journey.md) | `scripts/eval/journey.ts`: sharing, config and secrets, webhooks, crons, rollback and SQLite data checked against production as the e2e service accounts, daily; the manual pre-launch checklist (sign-in emails, GitHub, billing, devices, AWS capacity). |
| [Agent evaluation](agent-eval.md) | The nightly first-try deploy evaluation through MCP (`scripts/eval`): prompts, success, results and weekly trend, cost bounds, the eval service account and its secrets. |
| [Server apps on AWS Lambda](lambda.md) | `DynamicRuntime=lambda`: builds, ECR repositories, the runtime shim, build isolation, known gaps. |
| [SQLite apps on ECS Fargate + EFS](containers.md) | `ContainerRuntime=ecs`: the reconciler, sleep and wake, kill switches, maintenance hold, restoring data, DNS check. |
| [Scheduled crons](crons.md) | `CronScheduler=enabled`: EventBridge Scheduler → SQS → the control plane, how schedules follow releases, runs and missed runs, limits, enabling it with an admin change set, turning it off. |
| [Wake alarms](wake-alarms.md) | The failed-wake and slow-wake alarms and first steps when they fire. |
| [Activation funnel](funnel.md) | Sign-up → deploy → share → viewer → day 7, `GET /v1/ops/funnel`, `scripts/ops/funnel.ts`, the weekly email, operators, the "Shared with Easier" line's clicks (`/go/easier`). |
| [Templates and the first-run checklist](templates.md) | Starter templates (`@easier/templates`, `/v1/templates`, `easier init`, MCP), who can deploy which, adding one, the checklist, reading the 60-second goal from the funnel. |
| [Data retention](data-retention.md) | Deleted apps' runtime data purged after 30 days (`AppDataPurge`, the admin change set, the wipe task, what it can't remove), the audit log's 1-year retention and what reads it. |
| [Quotas and plans](quotas.md) | Per-account limits (apps, previews, deploys, build minutes, storage, public, awake and always-on apps), release pruning, the refusal, `scripts/ops/quota.ts` for exceptions and plans, `scripts/ops/releases.ts`. |
| [Billing with Polar](billing.md) | Free and Pro, checkout and the customer portal, the webhook, grace periods and downgrades, the hourly reconcile, setup (sandbox first), release order, support (`scripts/ops/billing.ts`). |
| [Abuse and public-sharing guardrails](abuse.md) | Public-sharing guardrails for new accounts, deploy-time phishing scan, abuse reporting (`/report`, `X-Easier-Report-Abuse`), `/ops/abuse` and `scripts/ops/abuse.ts`, quarantine and account suspension. |
| [Design-partner form](contact-form.md) | The landing page's contact form: the `ContactEmail` parameter (`EASIER_CONTACT_EMAIL`, never committed), SES, the endpoint's checks and in-memory rate limits. |
| [Costs](costs.md) | The baseline, the monthly budget, cost allocation tags per app and account, and `scripts/ops/usage-estimate.ts`. |
| [One load balancer](load-balancer.md) | The API on the IAP's ALB (`SharedAlbListenerArn`, `DedicatedAlb`): design, the cutover with DNS, alarms, rollback. |
| [Control-plane database](database.md) | Aurora Serverless v2 → RDS `db.t4g.micro` (`RdsDatabase`, `DatabaseEngine`, `AuroraDatabase`): the copy task, the maintenance window, rollback, removing Aurora. |
| [Releasing the CLI and MCP server](releasing-cli-and-mcp.md) | npm trusted publishing of `easier-sh` and `easier-sh-mcp`, the CLI's standalone binaries, the official MCP registry listing and the Claude Code plugin. |
| [Going public](going-public.md) | Repository, environment, Actions, security and npm settings for the public repository. |
| [PR previews](pr-previews.md) | Preview apps for pull requests of repositories linked through the GitHub App. |

Operator scripts live in [`scripts/ops`](../../scripts/ops) and [`scripts/deploy`](../../scripts/deploy); the
`scripts/ops` tools run as one-off tasks of the control plane's task definition.
