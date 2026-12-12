# Easier — Product & Technical Specification

> **Working Name:** Easier  
> **Status:** Draft v0.1  
> **Thesis:** A cloud platform that wraps AWS to make deploying, securing, and sharing **Small Software** as easy as sharing a Google Doc.

**Try it:** sign in at [www.easier.sh](https://www.easier.sh), then deploy from a terminal with the CLI
([`easier-sh`](https://www.npmjs.com/package/easier-sh): `npx easier-sh --help`) or from your coding agent with the MCP
server ([`easier-sh-mcp`](https://www.npmjs.com/package/easier-sh-mcp)). Found a vulnerability? See
[SECURITY.md](SECURITY.md); please don't open a public issue.

---

## Why This Exists

AI coding agents have collapsed the cost of *building* bespoke software. A single person—or a non-technical teammate working with an agent—can now build a custom sprint tracker, KPI dashboard, approval workflow, data cleaner, or interactive prototype in twenty minutes.

**Building Small Software is now trivial. Deploying, securing, and sharing it is still painful.**

Incumbent clouds like AWS and Azure were engineered for **Big Software**: multi-region high availability, horizontal autoscaling for millions of users, intricate VPC topologies, IAM policy graphs, load balancers, and always-on databases. Using AWS directly to host a 12-person internal dashboard requires disproportionate operational overhead and ongoing baseline costs.

**Easier** deletes that complexity without abandoning AWS. It provides a thin, opinionated control plane and hardened runtime architecture that wraps AWS—either in **Easier Cloud (Hosted)** for instant personal/team use, or in a company's **own AWS account (BYOC)** for enterprise security, VPC access, and billing ownership.

---

## Core Design Principles

1. **Google-Doc Sharing Semantics**  
   Every app starts **Private (Only me)**. Sharing with a colleague, a team group, or your whole organization is one click or one command—no OAuth boilerplate, no user tables, no middleware.
2. **Scale-to-Zero by Default**  
   Small Software is idle 95% of the day. An organization should be able to host 500 internal tools without paying for 500 idle servers or databases.
3. **Safe by Default for Untrusted & Agent-Generated Code**  
   Non-technical users and coding agents will deploy code they didn't line-by-line audit. Isolation, origin separation, least-privilege IAM, egress controls, and hard spend caps are enforced by the platform, not left to app authors.
4. **Same Abstraction Across Hosted & BYOC**  
   A personal app deployed on Easier Cloud and a regulated finance tool deployed into Acme Corp's AWS VPC use the exact same CLI, MCP server, manifest, and sharing UI.
5. **Zero Config to Start, Clean Escape Hatches Later**  
   Point `easier deploy` at a folder, drop a `.zip` in the browser, or let an agent call `deploy_app`. Add `easier.toml` only when you need cron jobs, public webhooks, or company data connectors.

---

## Specification Index

### Product & Overview Docs
| Document | Focus |
| --- | --- |
| [01 — Product Vision & Scope](docs/01-product-vision.md) | The "Small Software" thesis, user personas, end-to-end journeys, v1 workload scope, and explicit non-goals. |
| [02 — Architecture & AWS Mapping](docs/02-architecture-and-aws.md) | Control Plane vs. Data Plane, Hybrid Hosted + BYOC topology, AWS primitives, scale-to-zero lifecycle, and unit economics. |
| [03 — Environments & Customization](docs/03-environments-and-customization.md) | Company-customizable AWS environments, BYOC onboarding, VPC networking, Managed Connectors, and org guardrails. |
| [04 — Auth & Google-Doc Sharing](docs/04-auth-and-sharing.md) | Identity-Aware Proxy (IAP), SSO/SCIM, sharing roles, origin/cookie isolation (PSL), identity headers, and webhook exceptions. |
| [05 — Security & Isolation](docs/05-security-and-isolation.md) | Threat model for arbitrary/agent code, compute & ABAC isolation, build sandboxing, egress controls, spend caps, and audit/kill switch. |
| [06 — Interfaces & Developer/Agent UX](docs/06-interfaces-and-ux.md) | CLI (`easier`), Agent MCP Server (`easier-mcp`), `easier.toml` schema, auto-detection, Web Dashboard, and Git/folder deploys. |
| [07 — Roadmap & Open Questions](docs/07-roadmap-and-open-questions.md) | Phased rollout plan (v0.1 → v1.0 → v1.5), architectural trade-offs, success metrics, and open design questions. |

### Implementation Technical RFCs (`docs/rfc/`)
| RFC | Focus |
| --- | --- |
| [RFC-000 — System Architecture & Stack Ownership](docs/rfc/RFC-000-system-architecture.md) | Go Data Plane + Effect-TS Control Plane/CLI/MCP + SolidStart Dashboard + Alchemy.run infra, monorepo layout, state machines, and `v0.1` vs `v1.0` build boundaries. |
| [RFC-001 — Data Plane, AWS Topology & BYOC Bootstrap](docs/rfc/RFC-001-data-plane-and-byoc.md) | AWS resource inventory, STS `AssumeRole` + IAM Permissions Boundary + ABAC JSON policies, 3 VPC/Egress presets (no mandatory NAT), Lambda+EFS & Fargate (Mode A/B), Aurora 0-ACU module, and CodeBuild pipeline. |
| [RFC-002 — Go IAP, Auth Broker & Sharing](docs/rfc/RFC-002-iap-auth-and-sharing.md) | `easier-iap` internals, PSL `__Host-` AES-GCM cookies, Auth Broker OIDC/SAML/SCIM handshake, outbound SSE delta sync + signed S3 snapshot fallback, SQLite FIFO serializer, Fargate wake & `warm_schedule`, and webhook HMAC verification. |
| [RFC-003 — Varlock Secrets, Zero-Knowledge KMS & Connectors](docs/rfc/RFC-003-secrets-varlock-and-connectors.md) | End-to-end Varlock (`.env.schema`), `varlock scan`, zero-knowledge KMS envelope writes to Secrets Manager, streaming `@sensitive` log redaction, Managed HTTP/Postgres Connector Proxy, and automated spend caps. |
| [RFC-004 — Control Plane Data Model, APIs, CLI & Agent MCP](docs/rfc/RFC-004-api-cli-mcp-and-data-model.md) | PostgreSQL DDL, Effect-TS API contracts, `easier.toml` schema, `easier` CLI, `easier-mcp` tool specs, `ApprovalRequest` human-in-the-loop state machine, and SolidStart route map. |

---

## Getting Started (Monorepo)

Requires **Bun (`1.4+`)** and **Go (`1.24+`)**.

```bash
bun install          # Install all workspace dependencies
bun run build        # Build all 11 Turborepo packages (TS, Solid/Vite, Go IAP & runtime-shim)
bun run typecheck    # Run tsc --noEmit and go vet ./... across the monorepo
bun run test         # Run all Bun and Go test suites via Turborepo
bun run dev          # Start control-plane (:4000), Go IAP (:8080), and Solid web dashboard (:3000)
```

### Connecting `easier-mcp` to OpenCode / Claude Code
Create an agent token in the dashboard (**Agent token**), then register the stdio MCP server in your agent config:

```json
{
  "mcp": {
    "easier": {
      "type": "local",
      "command": ["bunx", "easier-sh-mcp"],
      "environment": {
        "EASIER_AGENT_TOKEN": "eas_…"
      }
    }
  }
}
```

For local development (`bun run dev`), point it at the local control plane instead; it signs in with the dev login as `EASIER_DEV_EMAIL` (default `alice@acme.com`):

```json
"environment": { "EASIER_API_URL": "http://localhost:4000" }
```

### Sign-in, tokens and sign-out

- **Dashboard.** The magic link opens a confirmation page on the API (`/auth/magic`; the GET never consumes the
  link, so mail scanners can't burn it); its POST consumes the single-use, 10-minute link and sets the session as an
  `HttpOnly` cookie on the API origin, then redirects to the dashboard with **no token in the URL**. The dashboard
  (`www.easier.sh`) and the API (`api.easier.sh`) are the same site, so its credentialed requests carry the cookie;
  it never sees a token. Keep them same-site (`VITE_API_URL`) or the dashboard can't sign in. Cookie-authenticated
  API mutations must come from an allowed `Origin`, and so must the auth pages' own form posts (magic-link confirm,
  `/auth/authorize`, request access, sign out: their `Origin` must be the API's own or an allowed one), which blocks
  login CSRF and forced sign-outs. `GET /auth/logout` only shows a confirmation; its form's POST signs out.
- **Tokens at rest.** Only the SHA-256 of every token (browser session, CLI, agent, service) and of every magic link
  and IAP auth code is stored, plus a 12-character display prefix (`eas_1a2b3c4d`) that identifies a token
  (`GET /v1/auth/tokens`, humans only; `DELETE /v1/auth/tokens/<prefix>`; `easier tokens list` / `easier tokens
  revoke <prefix>`; the dashboard's **Tokens**). Tokens are shown once, at creation, and never logged.
- **Lifetimes.** Browser sessions: 30 days, renewed on use. CLI tokens: 90 days, renewed on use. Agent tokens: an
  expiry chosen at creation (`POST /v1/auth/agent-tokens {"expires_in_days": N}`, default 90, at most 365; the
  dashboard has a 7d/30d/90d/1y picker), not renewed. An expired token gets `401 {"error":"token_expired"}` with a
  message saying which kind expired (the dashboard shows "Your session expired — sign in again"); expired rows are
  deleted 30 days later (hourly cleanup, with spent magic links and auth codes). The smoke service account's token has
  no expiry: it is rotated by bumping its `generation` (see [Production smoke test](#production-smoke-test)), lives
  only in Secrets Manager, and a TTL would just make the smoke test fail silently when nobody rotates it.
- **Sign out.** `POST /v1/auth/logout` (dashboard **Sign out**, `easier logout`) revokes the token used.
  **Sign out everywhere** (`POST /v1/auth/logout-all`, `easier logout --all`) bumps the user's `session_ver`: every
  browser session and CLI token is revoked, IAP auth codes not yet redeemed become void, and the IAPs drop the
  user's app sessions (the `user.revoked` event, in the same transaction, and the snapshot on reconnect). Agent tokens
  are separate credentials of unattended agents (MCP, CI) and keep working; **Revoke everything (incl. agent tokens)**
  (`{"agent_tokens": true}`, `easier logout --all --agent-tokens`) revokes them too, and **Revoke agent tokens only**
  (`POST /v1/auth/agent-tokens/revoke-all`) just them. Only humans can do any of this. Minting from an authenticated
  request (CLI and agent tokens, the legacy exchange) re-checks its credential under the user-row lock that sign out
  everywhere takes, so a request authenticated just before it can't mint anything valid after it. Incidents:
  `scripts/ops/revoke-tokens.ts` (below).
- **Upgrading.** On startup the control plane hashes existing plaintext tokens and auth codes in place, in one
  transaction (Postgres: under a table lock, with set-based statements so the lock is brief; SQLite: waits and
  retries, bounded, while another process holds the file). Nobody is signed out: existing human tokens become CLI
  tokens (90 days, renewed on use) and agent tokens get the 1-year maximum, both counted from the migration; the smoke
  token keeps working. A dashboard still holding a token from the old `?token=` redirect strips it from the URL at
  once and trades it for a cookie session (`POST /v1/auth/session`, single use: the exposed token is consumed); the
  `localStorage` copy is removed once that exchange succeeded (or was refused). This release is **roll-forward
  only**: see [Roll-forward-only releases](#roll-forward-only-releases).
- **Follow-up.** The session cookie keeps its name `easier_cp_sess`; renaming it to `__Host-easier_cp_sess` (no
  `Domain`, `Path=/`, `Secure` enforced by the browser) would sign everyone out, so it waits for a release that does
  that on purpose.

---

## Operations

### Deploys and alerts

The `Deploy` workflow (`.github/workflows/deploy.yml`, started by hand on main) ships the control plane, the IAP or
both:

1. checks that CI passed on the commit and that both stacks are idle, and records the images running now (the
   rollback target, printed in the job summary);
2. builds `linux/arm64` images on a native arm64 runner and pushes `platform:cp-vX.Y.Z` / `platform:iap-vX.Y.Z`. Tags
   are immutable, so an existing tag stops the run. With `shim_version`, it also publishes
   `runtime-shim:runtime-shim-X.Y.Z` if missing and sets `RuntimeShimVersion` on the stacks it updates. The runner is
   `ubuntu-24.04-arm` (standard arm64 runners have served private repositories since January 2026): if a run sits in
   "Waiting for a runner", switch the job to `ubuntu-latest` and add `docker/setup-qemu-action` (pinned by SHA) before
   the build; emulated builds are several times slower but produce the same images;
3. uploads both templates to `s3://easier-cfn-artifacts-378529104742-euw1/templates/ci/<sha>/`;
4. updates the data-plane stack (IAP image), then the control-plane stack, through change sets
   (`scripts/deploy/cfn-update.ts`): every parameter keeps its previous value (`UsePreviousValue`, so CI never sees
   the database password, data-plane token or ExternalId) except the image and shim parameters. It refuses change
   sets that touch IAM at all (see "Which service role"), that would remove or replace the database, a bucket, EFS,
   the KMS key, an ECR repository, a secret, the Cloud Map namespace, the VPC or a load balancer, and any change it
   can't classify;
5. checks that each service runs the new image (`scripts/deploy/ecs-verify.ts`; a service that settles on another
   image, i.e. ECS rolled back, fails within a minute), then runs the smoke test, which alerts on failure.

`reuse_images` is the rollback: it builds nothing, doesn't need CI on the current main, and keeps each stack's
current template (fetched with `GetTemplate` and re-uploaded to `templates/rollback/<run>/`, so every change set
still uses a template from the bucket), changing only the image parameters. A failed run's summary prints the command,
e.g.:

```bash
gh workflow run deploy.yml -f component=both -f cp_version=0.1.30 -f iap_version=0.1.9
gh workflow run deploy.yml -f component=both -f cp_version=0.1.29 -f iap_version=0.1.8 -f reuse_images=true  # rollback
gh run watch "$(gh run list --workflow deploy.yml -L 1 --json databaseId --jq '.[0].databaseId')"
```

The commit's templates ship with the images. A template change that needs new parameter values, touches IAM, or
needs resources outside the CI service role's limits (below) goes through an admin. A failed ECS rollout is rolled
back by the circuit breaker, a failed stack update by CloudFormation, and both alert. If the deploy job can't assume
its role, it prints the OIDC token's decoded `sub` and `aud` (never the token) to compare with the ops stack's
`DeploySubject` output.

### Roll-forward-only releases

A release whose database migration the previous image can't run against, like the token-hashing release (item 6:
the old code looks tokens up in plaintext) can't be rolled back below itself: never `reuse_images` to an older
`cp_version`. If its new task fails, CloudFormation still rolls the stack back to the previous task definition
(whether or not the ECS circuit breaker's own rollback is on, which `CircuitBreakerRollback` controls), and then
**authentication is down until a fixed version is deployed** (dashboard, CLI and agent calls and new app sign-ins fail;
apps that are already signed in keep serving). The safety net is a database snapshot and a quick fix-forward (a CI
build and deploy takes about 20 minutes), not the rollback switch. For such a release:

1. Push the commit to main and wait for CI. Vercel deploys the dashboard on push: check that dashboard sign-in still
   works against the old control plane before going on (the new dashboard is written to work with it).
2. Snapshot the database (Aurora cluster `easier-hosted-dev-cp-pg`) and wait for it:

   ```bash
   SNAP="easier-hosted-dev-cp-pg-pre-$(date -u +%Y%m%d%H%M)"
   aws rds create-db-cluster-snapshot --profile private --region eu-west-1  --db-cluster-identifier easier-hosted-dev-cp-pg --db-cluster-snapshot-identifier "$SNAP"
   aws rds wait db-cluster-snapshot-available --profile private --region eu-west-1 --db-cluster-snapshot-identifier "$SNAP"
   ```

3. At a quiet moment, deploy the control plane: `gh workflow run deploy.yml -f component=cp -f cp_version=<next>`,
   where `<next>` is the next unused patch version (see the `cp-v*` tags in the platform repository). Expect a short
   window of 5xx on authenticated requests while the old task drains (it can't read the migrated tokens); the new task
   migrates at startup.
4. Verify: the run's rollout check and smoke test pass; a fresh magic-link sign-in lands on the dashboard with no
   token in the URL; an existing CLI token still works (`easier apps`) and `easier tokens list` shows expiries; an MCP
   agent call works; an app sign-in through the IAP works end to end (auth codes are bound to `session_ver`); a legacy
   dashboard token is exchanged once and only once. If the new image fails, fix forward with a new version; restoring
   the snapshot together with the old image is the last resort (tokens issued since are lost).
5. Once the release is verified, delete the snapshot.

### Revoking credentials in an incident

`scripts/ops/revoke-tokens.ts` signs one user, or everyone, out everywhere through the same path as the API
(`session_ver` bump, browser/app sessions and CLI tokens revoked, `user.revoked` to the IAPs), agent tokens too with
`--agent-tokens`, and records each user's revocation in the audit log with the operator and reason. Service
accounts' configured credentials are not touched (rotate those by generation). Run it as a one-off task of the
control plane's task definition (it has `DATABASE_URL`), like the other `scripts/ops` tools:

```bash
bun scripts/ops/revoke-tokens.ts --user alice@acme.com --operator you@example.com --reason "laptop stolen"
bun scripts/ops/revoke-tokens.ts --all --confirm-all --agent-tokens --operator you@example.com --reason "…" --dry-run
```

**AWS access.** The ops stack (`infra/ops/easier-ops.yaml`, stack `easier-hosted-dev-ops`) holds:

- `easier-hosted-dev-github-deploy`. Its trust accepts exactly one OIDC subject,
  `repo:Siemko@9118764/easier@1488773882:environment:production:job_workflow_ref:Siemko/easier/.github/workflows/deploy.yml@refs/heads/main`:
  the job must be in `deploy.yml` as it is on main, in the `production` environment. It can push to the `platform`
  and `runtime-shim` repositories, write `templates/` in the artifact bucket, and create, execute and delete change
  sets named `ci-*` on the two stacks, always passing `easier-hosted-dev-cfn` (it can't pass the admin role) and
  always with a template from that bucket. Otherwise it only reads stack and service status, the stacks' templates
  (for rollbacks; they hold no secrets), tasks and alarm states. It can't read task definitions (the control plane's
  carries secrets in plain environment variables) or secrets;
- `easier-hosted-dev-cfn`, the CI CloudFormation service role that changes the stacks' resources. Only
  CloudFormation can assume it. It has **no IAM write permission**: it can read the seven roles the templates create
  and pass the five that ECS and CodeBuild use, nothing more. The rest is limited to the environment's names, tags or
  IDs where the service allows it. Resource `*` remains for describe/list calls, EC2 networking (an explicit action
  list: VPC, subnets, routes, security groups, endpoints, ENIs), ECS task-definition registration, and creating the
  KMS key, EFS file system, Cloud Map namespace (all three only with the environment's tag) and Route 53 zones. **The
  account must therefore hold only Easier;**
- `easier-hosted-dev-cfn-admin`, the admin CloudFormation service role (`AdministratorAccess`), for admins' manual
  deploys only;
- both service roles get the stateful guard while `ProtectStatefulResources=true` (the default): they can't delete
  the database, data bucket, EFS, KMS key, ECR repositories, secrets, Cloud Map namespace or VPC, or change the data
  bucket's lifecycle or policy. The database's own `DeletionProtection` is a separate prerequisite: it is to be set
  to `true` on the Aurora cluster in the control-plane template (not done here);
- `easier-hosted-dev-github-alerts`, assumed by `smoke.yml` and `deploy.yml` jobs on main without an environment (the
  smoke tests), which may only publish to the alerts topic.

So pushing to main is production access: whoever can change `deploy.yml` or the templates there can change the
stacks. Required reviewers on the environment would add an approval, but a private repository needs GitHub
Enterprise for them.

**Which service role.** A stack keeps using the service role it was last given, for every later operation
including rollbacks and manual deploys that pass none (`.easier-dev/deploy.ts` doesn't), so that role's limits
apply to admins too.

- CI deploys always pass `easier-hosted-dev-cfn`: images, the runtime shim, and template changes inside its limits.
- A template change that touches IAM (any `AWS::IAM::*` resource: the stacks' roles, their policies, the app
  permissions boundary), or that the CI role can't make otherwise, is an admin's manual deploy passing
  `--role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin` (`aws cloudformation deploy` and
  `create-change-set` accept it). CI refuses such change sets: "IAM changes need an admin deploy with the admin
  service role". The next CI deploy passes `easier-hosted-dev-cfn` again.
- The admin role is also the break-glass for a rollback stuck in `UPDATE_ROLLBACK_FAILED`:

  ```bash
  aws cloudformation continue-update-rollback --profile private --region eu-west-1 --stack-name easier-hosted-dev-cp \
    --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
  ```

- A deliberate destructive change (replacing the database, any change to the data bucket's lifecycle) is denied to
  both roles by the guard: `scripts/deploy/ops-stack.sh ProtectStatefulResources=false`, the admin deploy, then set it
  back to `true`.

**Alerts** go to the SNS topic `easier-hosted-dev-alerts` (email, every message starts with `[easier]`):

| Source | Fires on |
| --- | --- |
| ECS deployment events (`-cp`, `-iap`) | `SERVICE_DEPLOYMENT_FAILED`, and a circuit-breaker rollback starting |
| ECS service events (`-cp`, `-iap`) | tasks failing to start (`SERVICE_TASK_START_IMPAIRED`), be placed, or be configured |
| CloudFormation (both stacks) | a rollback completed or failed, a deletion started |
| `easier-hosted-dev-iap-alb-5xx` | ≥ 5 ALB-generated 5xx in 5 minutes: the IAP is down or timing out |
| `easier-hosted-dev-iap-target-5xx` | ≥ 30% of IAP responses 5xx in 5 minutes, with ≥ 100 requests (includes server apps' own 5xx) |
| `easier-hosted-dev-cp-5xx` | ≥ 5 control-plane 5xx (ALB + target) in 5 minutes |
| `easier-hosted-dev-{iap,cp}-no-healthy-targets` | no healthy task for 3 minutes, even without traffic |
| Smoke test (`smoke.yml`) | the first failing run and the first passing run after it, never while a Deploy runs |
| Smoke test (`deploy.yml`) | every failure right after a deploy |

Alarms also notify when they clear. Aurora has no alarm of its own: it auto-pauses, so its metrics go missing in
normal operation, and a database problem shows up as control-plane 5xx and a failing smoke test. Thresholds are
parameters of the ops stack.

**Setup**, in this order (an admin, with `gh` authenticated and the `private` AWS profile):

`scripts/deploy/github-setup.sh` does steps 1 and 2 (safe to re-run):

1. Customise the repository's OIDC subject: it gains the context (`environment:<name>`, or `ref:<ref>` for jobs
   without an environment) and `job_workflow_ref`; the owner and repository IDs stay. This changes the subject for
   every workflow of the repository (none other uses OIDC):

   ```bash
   gh api -X PUT repos/Siemko/easier/actions/oidc/customization/sub --input - <<'EOF'
   {"use_default": false, "include_claim_keys": ["repo", "context", "job_workflow_ref"], "use_immutable_subject": true}
   EOF
   ```

2. Create the `production` environment, restricted to deployments from main where the plan allows it (GitHub Pro or
   Team for a private repository; the trust policy pins `deploy.yml@refs/heads/main` regardless).
3. Create the ops stack. It refuses to run until steps 1 and 2 are done, looks up the alarms' ALB and target-group
   dimensions and the Cloud Map zone, creates the GitHub OIDC provider unless the account already has one from
   elsewhere, and prints the subscription state. Re-run it after an ALB, target group or the Cloud Map namespace is
   replaced, or to change a parameter (`scripts/deploy/ops-stack.sh Cp5xxThreshold=10`). The service roles, the
   OIDC provider and (once created) nothing else are retained if the stack is deleted, so recreating it fails on
   their fixed names until they are deleted (after no stack uses them) or imported into the new stack:

   ```bash
   ALERT_EMAIL=<on-call email> scripts/deploy/ops-stack.sh
   ```

4. Confirm the subscription in the email from AWS ("AWS Notification - Subscription Confirmation"); nothing is
   delivered until then (the script warns while it's `PendingConfirmation`). Then check delivery:
   `aws sns publish --profile private --region eu-west-1 --topic-arn arn:aws:sns:eu-west-1:378529104742:easier-hosted-dev-alerts --subject test --message test`.
5. Watch the first deploys, smallest first. Each must finish before the next starts:

   ```bash
   # a. image-only roll back of the IAP to an older tag that still exists (iap-v0.1.7 when written; check it still
   #    works with the running control plane), then forward again to the current one (iap-v0.1.8): exercises the
   #    trust, GetTemplate, the change set through easier-hosted-dev-cfn, a real ECS rollout and the smoke test
   gh workflow run deploy.yml -f component=iap -f iap_version=0.1.7 -f reuse_images=true
   gh workflow run deploy.yml -f component=iap -f iap_version=0.1.8 -f reuse_images=true
   # b. a normal IAP deploy: build, push, the commit's data-plane template
   gh workflow run deploy.yml -f component=iap -f iap_version=0.1.9
   # c. the control plane
   gh workflow run deploy.yml -f component=cp -f cp_version=0.1.30
   ```

The smoke token is the existing repository secret `EASIER_SMOKE_TOKEN`; the deploy workflow needs no other secret.

### Data-plane tokens

Each environment's IAPs authenticate to the control plane's data-plane API (`/v1/dataplane/environments/<env>/…`:
the sync stream, activity reports and wakes; and the auth-code exchange `/v1/auth/exchange`) with **that
environment's own token**, `edp_` + 48 hex characters:

- The control plane looks the bearer up by its SHA-256 (table `dataplane_tokens`: the hash, the display prefix
  `edp_1a2b3c4d`, who issued it, last use, revocation; never the token) and resolves it to exactly one environment.
  Every data-plane route refuses another environment's path with 403 `dataplane_env_mismatch`, and the exchange
  refuses another environment's app (404 for an unknown app) before touching the code; a code is consumed only by
  one atomic delete matching its hash, its app and the caller's environment, so a code presented for anything else
  stays usable by its own app. Unknown or revoked: 401 `unauthorized_dataplane`. A user token is never a data-plane token, nor the other way round.
- Tokens don't expire. An environment has at most **two** active tokens (current and next), so a rotation needs no
  downtime. Revoking one closes the environment's IAP streams on every control-plane task, and a new stream checks
  its token again once it is subscribed (before its snapshot), so nothing keeps streaming on a revoked token, not even
  one that was being opened during the revocation (the IAPs reconnect and authenticate again).
- Issuing, writing the secret and revoking are audited (`dataplane_token.issued|secret_written|revoked`, under
  `env:<env>`, with the operator and reason). Logs name tokens by prefix only.

**Where the token lives.** The data-plane stack creates the secret `easier/<EnvId>/dataplane-token` (environment KMS
key; output `DataPlaneTokenSecretArn`) with a random placeholder that matches no token. The IAP's task definition
injects it as `EASIER_DATAPLANE_TOKEN` (ECS `Secrets` / `valueFrom`, resolved at every task start): it is no stack
parameter and isn't visible in the task definition. IAM:

- the IAP's execution role (`EasierIapExecRole-<env>`): `secretsmanager:GetSecretValue` on that secret, and
  `kms:Decrypt` on the environment key (as for its other secrets);
- the environment's `EasierControlPlaneRole-<env>`: `secretsmanager:PutSecretValue` on that secret only, with
  `kms:GenerateDataKey`/`kms:Decrypt` on the environment key only through Secrets Manager and for that secret
  (`kms:EncryptionContext:SecretARN`); reading it (`GetSecretValue`) is explicitly denied. The control plane writes the
  token as that role and keeps only its hash.

Locally the IAP reads a plain `EASIER_DATAPLANE_TOKEN` (or none: a development control plane without
`EASIER_DATAPLANE_TOKEN` accepts any data-plane call). The IAP logs which kind of token it has (`per-environment
token edp_1a2b3c4d`), and a refused stream says whether the token is unknown/revoked (401) or another
environment's (403).

**`scripts/ops/dataplane-token.ts`** manages them. Run it as a one-off task of the control plane's task definition,
like `hold` in [Maintenance hold](#maintenance-hold-and-restoring-an-apps-data): it has `DATABASE_URL` and the
environment role (`EASIER_ENV_ROLE_ARN`, `EASIER_ENV_EXTERNAL_ID`; the control-plane stack sets them with
`DynamicRuntime=lambda`). Its output never contains a token (`--print`, which writes it to stdout instead of the
secret, is refused in production):

```bash
bun scripts/ops/dataplane-token.ts --env hosted-dev --list
bun scripts/ops/dataplane-token.ts --env hosted-dev --rotate --operator you@example.com --reason "quarterly rotation"
bun scripts/ops/dataplane-token.ts --env hosted-dev --finish --operator you@example.com --reason "IAPs switched"
bun scripts/ops/dataplane-token.ts --env hosted-dev --revoke edp_1a2b3c4d --operator you@example.com --reason "leaked"
```

Changes to one environment's tokens are serialized: `--rotate` (issue and secret write), `--finish` and `--revoke`
hold the environment's lock (`dataplane_token_locks`, a 10-minute lease) for their whole run, so a second operator
gets "another data-plane token operation … is in progress" instead of interleaving; `--finish` revokes exactly the
tokens it checked. `--rotate` renews the lease right before its secret write (nothing is written if it was lost) and
every 30 s while the write is in flight, and the write (credential resolution included) is aborted after 60 s, before
it is sent if it wasn't yet. A one-off task that crashes or is stopped mid-operation leaves its lock behind: token
changes for that environment are refused ("in progress (<holder>; its lock expires …)") until the lease runs out, at
most 10 minutes after its last renewal. Wait, then `--list` and the audit trail (below) show what it got done. Refused tokens are logged by prefix, at most once a minute per prefix (unknown tokens: once a
minute in all): `[dataplane] refused data-plane token edp_1a2b3c4d: revoked` (or `unknown`, `env mismatch (…)`,
`none: no bearer token`).

Run the tools as one-off tasks. This helper takes any command, waits for the task to stop, and prints its exit code
and the end of its output (the control plane's log group, stream `cp/control-plane/<task id>`), so a refused or failed
operation (lock busy, secret write failed, lease lost) shows at once; check the exit code before going on:

```bash
ops() {  # ops <command> [args…]
  local aws=(aws --profile private --region eu-west-1) task
  task=$("${aws[@]}" ecs run-task --cluster easier-hosted-dev --launch-type FARGATE \
    --task-definition easier-hosted-dev-cp \
    --network-configuration "awsvpcConfiguration={subnets=[subnet-0a6971c6e8d872095],securityGroups=[<CpTaskSecurityGroup id>],assignPublicIp=ENABLED}" \
    --overrides "$(jq -nc '{containerOverrides:[{name:"control-plane",command:$ARGS.positional}]}' --args -- "$@")" \
    --query 'tasks[0].taskArn' --output text) || return
  echo "task ${task##*/}: waiting for it to stop…"
  "${aws[@]}" ecs wait tasks-stopped --cluster easier-hosted-dev --tasks "$task"
  "${aws[@]}" ecs describe-tasks --cluster easier-hosted-dev --tasks "$task" \
    --query 'tasks[0].[containers[0].exitCode, stoppedReason]' --output text | sed 's/^/exit code, stop reason: /'
  "${aws[@]}" logs get-log-events --log-group-name /easier/hosted-dev/control-plane \
    --log-stream-name "cp/control-plane/${task##*/}" --limit 60 --query 'events[].message' --output text | tr '\t' '\n'
}
ops bun scripts/ops/dataplane-token.ts --env hosted-dev --list
# The environment's token audit trail:
ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT created_at, actor_email, event_type, message FROM audit_events WHERE app_id = ${"env:hosted-dev"} ORDER BY created_at DESC LIMIT 50`); process.exit(0)'
```

**Readiness.** With a control plane configured, the IAP's `/healthz` (the ALB target group's health check: every 15
s, unhealthy after 2 failures) answers 503 until its **first** snapshot; an IAP that loses the stream later stays
healthy and serves what it has. The IAP service gives new tasks a 60 s grace period. So a task that can't
authenticate never becomes healthy: a deployment rolling out a bad token (the cutover, a rotation's force-deploy) fails
and the ECS circuit breaker rolls it back (after 3 failed tasks, a few minutes), while the old tasks keep serving.

**Pre-check a token before IAPs use it** (an admin, after `--rotate` and before rolling the IAPs). The secret must
hold the token `--list` names ("The secret … should hold edp_…": the newest active one; `--list` also shows the last
recorded write and warns when they may differ), and the control plane must accept it for this environment:

```bash
TOKEN=$(aws secretsmanager get-secret-value --profile private --region eu-west-1 \
  --secret-id easier/hosted-dev/dataplane-token --query SecretString --output text)
echo "${TOKEN:0:12}"   # must equal the prefix --list says the secret should hold
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://api.easier.sh/v1/dataplane/environments/hosted-dev/activity \
  -H @<(printf 'Authorization: Bearer %s\n' "$TOKEN") -H 'Content-Type: application/json' -d '{}'
unset TOKEN
```

`400` (`invalid_report`: authenticated, the empty report refused, nothing recorded) means accepted; `401` unknown or
revoked; `403` another environment's token. (`POST /v1/auth/exchange` with `{}` also answers 400 when the token is
accepted, but can't tell another environment's token from a valid one.)

**Rotation** (also the first token of a new environment):

1. `--rotate`: issues the next token (refused while two are active) and writes it to `easier/<env>/dataplane-token`
   as its new current version. Both tokens work from now on. If the write fails, the new token stays active (harmless
   while unused); the message says how to check the secret's versions. If it reports **LEASE LOST** (the lock
   changed hands during the write: database or clock trouble), the secret may hold a token that isn't the newest
   active one: don't roll the IAPs; `--list`, then `--rotate` again (after revoking an unused token if two are
   active), so the secret holds the newest active token.
2. Pre-check it (above).
3. Roll the IAPs so new tasks read it: `aws ecs update-service --cluster easier-<env> --service easier-<env>-iap
   --force-new-deployment`, then `aws ecs wait services-stable` with the same names.
4. `--list` until the new token shows a use and the old one none for 3 minutes, then `--finish`: revokes all but the
   newest. It refuses while the new token is unused or the old one was used in the last 3 minutes (an IAP still on
   it); `--force` overrides both. `last used` lags real use by up to about 2 minutes (each control-plane task writes it
   at most once a minute), which is why the guard waits 3; it is best-effort for an IAP that only holds an old stream
   open without reporting (sleep disabled): check that the deployment completed. For a leaked token, rotate, pre-check
   and roll, then `--revoke` it at once.

A new environment: create its stack, run `--rotate` (the IAP keeps retrying with 401s, and stays unhealthy, until
then), pre-check, then roll the IAP. Any IAP task that restarts after step 1 already gets the new token.

**Migration from the shared token (cutover).** Before this, one `DataPlaneToken` parameter on both stacks
authenticated every IAP for every environment. During the migration the control plane still accepts it, **for its
own environment only** (`EASIER_LEGACY_DATAPLANE_ENV`, set to `EnvId` while `DataPlaneToken` is non-empty; refused in
production without it), and each control-plane task logs `[dataplane] DEPRECATED: …` every 10 minutes while it is
used. The data-plane stack injects the shared token while its `DataPlaneToken` is non-empty and the secret once it is
empty. The undo value of the switch, the shared token, is kept by an admin outside AWS's parameters (NoEcho): in this
deployment, the operator's local `.easier-dev/dataplane-token.json` (the control-plane task definition also carries it
until step 5). For `hosted-dev`, one step at a time:

0. **Only hosted-dev uses the shared token.** No other environment may depend on it (it is accepted for one only from
   step 1): `aws cloudformation describe-stacks --profile private --region eu-west-1 --query
   "Stacks[?Parameters[?ParameterKey=='DataPlaneToken']].StackName"` lists only `easier-hosted-dev` and
   `easier-hosted-dev-cp`, and the database knows no other environment:

   ```bash
   ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT id FROM environments`, await sql`SELECT DISTINCT env_id FROM apps`); process.exit(0)'
   ```

   Expected: no environments rows (or none with a running data plane) and only `hosted-dev` apps.
1. **Control plane.** Deploy it as usual (`gh workflow run deploy.yml -f component=cp -f cp_version=<next>`). CI keeps
   `DataPlaneToken` (`UsePreviousValue`); the new task definition adds `EASIER_LEGACY_DATAPLANE_ENV=hosted-dev`. The
   IAP keeps working on the shared token. The migration only adds tables, so a rollback is safe, but only down to
   `cp-v0.1.32` (item 6's roll-forward-only release). Verify: the run's smoke test passes; the control plane's log
   shows `[dataplane] DEPRECATED: environment hosted-dev authenticated with the shared EASIER_DATAPLANE_TOKEN` within
   10 minutes and no `refused data-plane token` lines.
2. **Data-plane template (admin).** It touches IAM (the two roles above), so CI refuses it: an admin deploys it with
   the admin service role, keeping every parameter (templates over 51,200 bytes can't be passed inline, so it goes
   through the artifact bucket like every deploy):

   ```bash
   aws cloudformation deploy --profile private --region eu-west-1 --stack-name easier-hosted-dev \
     --template-file infra/byoc/cloudformation/easier-dataplane.yaml \
     --s3-bucket easier-cfn-artifacts-378529104742-euw1 --s3-prefix templates/admin \
     --capabilities CAPABILITY_NAMED_IAM --no-execute-changeset \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   # it prints the change set's ARN; review it, then execute it:
   aws cloudformation describe-change-set --profile private --region eu-west-1 --change-set-name <ARN> \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   aws cloudformation execute-change-set --profile private --region eu-west-1 --change-set-name <ARN>
   aws cloudformation wait stack-update-complete --profile private --region eu-west-1 --stack-name easier-hosted-dev
   ```

   Expect: `DataPlaneTokenSecret` added; `IapExecutionRole`, `ControlPlaneRole` and `IapService` (the health-check
   grace period) modified; the IAP task definition not replaced. The stack keeps the admin service role for every
   later operation (rollbacks included) until a deploy passes another: the next CI deploy (step 2b) or step 4.
   Until this step is done, CI deploys of the IAP are refused.
   **2b. IAP image.** Deploy the IAP from this release (`gh workflow run deploy.yml -f component=iap
   -f iap_version=<next>`): it has the readiness gate that makes step 4 fail safe. Still on the shared token.
3. **Token.** `ops bun scripts/ops/dataplane-token.ts --env hosted-dev --rotate --operator … --reason …`. Nothing uses
   it yet. Then the **pre-check** (above): the prefix matches `--list`, and the call answers 400.
4. **Switch the IAP (admin, parameter only).** Clear the data-plane stack's `DataPlaneToken`, which replaces the IAP
   task definition with one reading the secret and rolls the service:

   ```bash
   AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn --use-previous-template --set DataPlaneToken=
   ```

   A token the control plane refuses fails the rollout (readiness) and CloudFormation rolls the parameter back.
   Verify: `--list` shows the token used; the IAP logs `data-plane credential: per-environment token edp_…`; an app
   sign-in through the IAP works; the smoke test passes. To undo, set `DataPlaneToken` back to the shared value from
   the admin's copy (`--set DataPlaneToken=<value>`, typed into the admin's own shell).
5. **Stop accepting the shared token**, only once step 4 is verified, `--list` shows the token used in the last 2
   minutes, and no control-plane task has logged `DEPRECATED` for more than 10 minutes:

   ```bash
   aws logs filter-log-events --profile private --region eu-west-1 --log-group-name /easier/hosted-dev/control-plane \
     --start-time $(( ($(date +%s) - 900) * 1000 )) --filter-pattern '"DEPRECATED"' --query 'events[].message'
   ```

   Then the same `cfn-update.ts` command for `--stack easier-hosted-dev-cp` with `--set DataPlaneToken=`: the control
   plane's task definition no longer carries the token or `EASIER_LEGACY_DATAPLANE_ENV`. Verify: the rollout
   completes; `GET https://api.easier.sh/healthz` reports `iap_subscribers` ≥ 1 again (the IAP reconnected to the new
   task with its own token); `--list` shows a fresh use; no `refused data-plane token` lines; an app sign-in works;
   the smoke test passes. From now on, don't roll the control plane back below the release of step 1 (an older one
   only knows the shared token and would refuse every IAP). Manual deploys must pass an empty `DataPlaneToken` from
   now on (`.easier-dev/deploy.ts`: `SHARED_DP_TOKEN=0`), or they bring the shared token back.
6. **Later.** Remove the `DataPlaneToken` parameters from both templates and the shared-token path from the control
   plane. Dropping a parameter is a template change for an admin to review (CI simply stops passing it); do it only
   once both stacks have it empty.

### Production smoke test

`scripts/smoke.ts` checks production end to end, as the `smoke@smoke.invalid` service account:

1. `GET https://api.easier.sh/healthz` is ok (it also reports `iap_subscribers`, informational: the count is per task).
2. Checks the public app `easier-smoke` and deploys an `index.html` containing a fresh nonce.
3. Polls `https://easier-smoke.apps.easier.sh/` (up to 90s) until it serves the nonce, proving
   CP → S3 → sync stream → IAP → static serving. This is the authoritative check.
4. `GET https://easier-smoke.apps.easier.sh/healthz` answers as the IAP.

It runs from `.github/workflows/smoke.yml` every 30 minutes and on demand, and as the last job of every `Deploy` run
(both share the `production-smoke` concurrency group). On main, the scheduled runs alert the alerts topic on the first
failure and the first pass after it, but not while a Deploy runs, whose own smoke test alerts on every failure (see
"Deploys and alerts"; `scripts/deploy/smoke-alert.ts`). A local run at the same time as a CI run can fail spuriously
(they overwrite each other's nonce). To run it locally:

```bash
EASIER_SMOKE_TOKEN=eas_… bun run smoke
# Against a local control plane (no IAP locally) started with the same token, e.g.
#   EASIER_SMOKE_CREDENTIAL='{"token":"eas_…","generation":1}' bun run --cwd apps/control-plane dev
EASIER_API_URL=http://localhost:4000 SMOKE_SKIP_IAP=1 EASIER_SMOKE_TOKEN=eas_… bun run smoke
```

The credential lives in AWS Secrets Manager (`easier/hosted-dev/smoke-token`, JSON
`{"token":"eas_…","generation":N}`); the GitHub Actions secret `EASIER_SMOKE_TOKEN` holds the token for the script.
The control plane reconciles the account at startup (`apps/control-plane/src/smoke-account.ts`): CloudFormation
parameter `SmokeTokenSecretArn` injects the whole secret as **one** value, `EASIER_SMOKE_CREDENTIAL`, so the token
and its generation always come from the same secret version. The configured token then becomes the account's
**only** credential, as an **agent** token (it can deploy its own apps but can't mint tokens, write secrets, delete
or rename apps, or widen sharing), and the public `easier-smoke` app is provisioned. The generation is a fence kept
in the `service_accounts` table: a task that starts late with an older secret can never restore a revoked token.
The `.invalid` domain can't receive mail (no magic-link sign-in) and gives the account an org of its own. The control
plane refuses to start only if the credential is malformed or the token belongs to another user; if someone else
owns the `easier-smoke` slug it logs a warning and the smoke test fails instead.

To rotate: generate a token (`eas_$(openssl rand -hex 24)`), update the existing secret's value with the new token
and **generation + 1**, update the GitHub secret, then redeploy the control plane (ECS resolves secrets at every task
start; the new task revokes the old token). To disable: clear `SmokeTokenSecretArn` and redeploy; every token is
revoked and the generation is kept, so re-enabling later needs a **higher** generation.

### Server apps on AWS Lambda

With `DynamicRuntime=lambda` on the control-plane stack, stateless server apps are built by the data plane's
CodeBuild project and run on Lambda (`apps/control-plane/src/lambda-runtime.ts`); apps using SQLite run on ECS with
`ContainerRuntime=ecs` (next section) and are refused (422) otherwise. A deploy answers 202 while the release builds; the previous release keeps serving. Each
rollout publishes an immutable Lambda version and the IAP invokes exactly the version ARN in the app's route, so
nothing served changes until the activation transaction commits (which also writes the IAP sync events). Rollbacks to
a server release switch to its version instantly; config/secret changes publish a new version.

Who may deploy server apps is `DynamicRuntimeAllowlist` (comma-separated app-owner emails, or `*` for everyone; empty
means nobody and is rejected by the stack while `DynamicRuntime=lambda`). A failed build's status carries the last ~50
lines of its CodeBuild log (`build.log_tail`, the app's secrets redacted before any truncation, at most 8 KB; an empty
log is read once more on a later pass, for CloudWatch delivery lag). Only the app's editors see it; the dashboard
renders it as text and the CLI strips terminal escape sequences. A rollout that keeps hitting concurrent changes to
the function backs off (10 s, 20 s, 40 s, 80 s) and fails the build after 5 attempts; config syncs retry with backoff
capped at 10 minutes.

Images live in three ECR repositories of the data plane:

- `easier-<env>/apps` (output `EcrRepositoryUri`): app images only. The builder may push there but not read; Lambda
  and the control-plane role read them.
- `easier-<env>/runtime-shim` (output `RuntimeShimRepositoryUri`): the runtime shim only, the one image of the
  account a build may pull.
- `easier-<env>/platform` (output `PlatformRepositoryUri`): the control-plane and IAP images, pulled by the ECS task
  execution roles; builds can't read them. `ControlPlaneImageUri` / `IapImageUri` only accept images from a
  `.../platform` repository (or public.ecr.aws / ghcr.io), never from `apps`.

Every app image is wrapped by the runtime shim (`services/runtime-shim`), which starts the app and redacts the values
of the variables listed in `EASIER_REDACT_KEYS` (set by the control plane to the app's secret keys) from its logs.
The builder copies the shim from `<runtime-shim repo>:runtime-shim-<version>`, which must be published before builds
run, and again whenever the shim changes (bump the version; tags are immutable). The version is the control-plane
stack's `RuntimeShimVersion` (passed to every build and recorded on it) or, when that is empty, the data-plane stack's
`RuntimeShimVersion`:

```bash
REGISTRY=378529104742.dkr.ecr.eu-west-1.amazonaws.com
SHIM=$REGISTRY/easier-hosted-dev/runtime-shim
PLATFORM=$REGISTRY/easier-hosted-dev/platform
aws ecr get-login-password --profile private --region eu-west-1 | docker login --username AWS --password-stdin "$REGISTRY"
docker buildx build --platform linux/arm64 -t "$SHIM:runtime-shim-0.2.0" --push services/runtime-shim
docker buildx build --platform linux/arm64 -f apps/control-plane/Dockerfile -t "$PLATFORM:cp-<tag>" --push .
docker buildx build --platform linux/arm64 -f services/iap/Dockerfile -t "$PLATFORM:iap-<tag>" --push services/iap
```

Before building, the builder drops traffic from build containers to the CodeBuild credentials endpoint
(`169.254.170.2`) and the instance metadata service (`169.254.169.254`, and `fd00:ec2::254` via `ip6tables` when IPv6
is enabled) in iptables `FORWARD`/`DOCKER-USER`, verifies the rules exist, and runs a self-test container on the
bridge network: the build fails if either endpoint returns any HTTP response. The CodeBuild agent itself keeps access.
`docker build` never gets `--network host` / `--allow network.host`, so BuildKit refuses `RUN --network=host`. To
check it end to end in an environment, deploy a server app with this `Dockerfile`; the build must succeed (it fails if
either endpoint answers):

```dockerfile
FROM public.ecr.aws/docker/library/alpine:3.21
RUN apk add --no-cache curl
RUN if curl -s -m 5 -o /dev/null -w '%{http_code}' http://169.254.170.2/ | grep -qv '^000$'; then echo "credentials endpoint reachable" && exit 1; fi
RUN if curl -s -m 5 -o /dev/null -w '%{http_code}' http://169.254.169.254/latest/meta-data/ | grep -qv '^000$'; then echo "IMDS reachable" && exit 1; fi
COPY server.js /app/server.js
CMD ["sh", "-c", "echo up; sleep 3600"]
```

Enabling it: store the data-plane stack's ExternalId as a plain-string secret (e.g. `easier/hosted-dev/env-external-id`),
update the data-plane stack, publish the shim image, then update the control-plane stack with `DynamicRuntime=lambda`,
`EnvExternalIdSecretArn=<full secret ARN>` and `DynamicRuntimeAllowlist`. `DynamicRuntime=disabled` turns it off.

Follow-ups (known gaps):

- Secrets are Lambda environment variables: readable by anyone allowed `lambda:GetFunction*` in the account and
  limited to 4 KB in total. Move them to Secrets Manager, read by the function's role (the permissions boundary
  already allows `easier/<env>/apps/<app-id>/*`).
- No per-app reserved concurrency: one app can use the account's whole Lambda concurrency.
- Deleting an app leaves its function, versions, execution role and log group behind; old Lambda versions are never
  deleted (needs `lambda:DeleteFunction` on qualified ARNs and a keep-active-plus-last-N policy).
- ECR only expires untagged images; a control-plane GC should delete app images that back neither the live release
  nor the last N releases of each app.
- Builds share one CodeBuild project and role. Build containers can't reach the credentials endpoints, but a build
  that escaped its container could read other apps' source archives under `_staging/builds/` and push to the apps
  repository; isolate per build (per-build session policy or project).

### SQLite apps on ECS Fargate + EFS

Design: `docs/design/4b-ecs-efs.md` (4b.1, always on). With `ContainerRuntime=ecs` on the control-plane stack, server
apps using SQLite are built like Lambda apps and run as one ECS Fargate task each (public subnet, ingress only from
the IAP on 8088), with `/data` on the app's own EFS access point (`/app-data/<app_id>`, uid/gid 1000, IAM + TLS). The
task is 0.25 vCPU / 512 MiB, or 0.5 vCPU / 1 GB and 1 vCPU / 2 GB with `resources.memory = "1gb"` / `"2gb"` in
`easier.toml`. The app gets `EASIER_DATA_DIR=/data` and `EASIER_DB_PATH=/data/app.db`, and **must listen on `$PORT`
(8080)**: the task's health check calls it there (after a 3-minute start period), and an app that fails its health
checks once, or exits twice, while starting fails the deploy.
`apps/control-plane/src/container-runtime.ts` converges each app's service from `container_services`:

- every change (deploy, config/secret change, rollback, restore, resume) registers a fresh task definition revision
  and goes stop → confirmed STOPPED → start, so the app is down for one cold start (the IAP shows an auto-refreshing
  "Updating" page, 503). A deploy or rollback goes live (becomes the app's active release) only once its task is
  healthy; one that fails to start restores the previous release with a fresh revision, and the status says
  "Deploy of release #N failed. Restored release #M; the app was unavailable from t1 to t2", with the raw ECS
  diagnostics and the app's redacted log tail for editors;
- the task's proxy sidecar (`runtime-shim proxy`) only serves requests the IAP addressed to the revision the route
  advertises (`X-Easier-Target: <app_id>.<serving_token>`); the shim takes the writer lock `/data/.easier/writer.lock`
  before starting the app (defence in depth against two tasks writing at once; its watchdog kills the app when
  heartbeats stall for `EASIER_CONTAINER_WRITER_LOCK_STALL`, default 30 s);
- one op at a time per app: ops arriving meanwhile queue (the latest deploy/rollback/resume wins; a config change only
  fills an empty slot); quarantine, delete and a static deploy stop the task at once;
- caps: 25 apps with persistent storage per environment and 3 per owner (409 `container_capacity_reached`); a slot is
  reserved before the first boot and released once the task is confirmed STOPPED at desired 0 (and the reservation
  is at least 2 minutes old);
- a wake right after a sleep (the same revision; the service's deployment the only one, at 0, every task STOPPED)
  scales that deployment 0 → 1 with one count-only call (the wake fast path; `app.woke` records `path: fast`). Its
  earlier tasks don't count (only those created after the confirmed STOPPED), and it completes once its task is
  HEALTHY in ECS and Cloud Map's DNS answers it (below; in ECS alone when Cloud Map can't be read). A failed fast
  wake's retry forces a new deployment;
- every other start creates exactly one ECS deployment and one task: a forced new deployment of the target revision at
  desired 0, marked in the database before it is sent (if its outcome is lost, the app goes back through confirmed
  STOPPED instead of being started again blind), then a desired-count-only scale of that deployment to 1 once every
  task of other deployments is down (STOPPED or DEPROVISIONING, whatever ECS's desired status for it; StopTask after
  5 minutes), and once no older deployment is ACTIVE (up to 2 minutes, then anyway: a scale-up next to one makes ECS
  launch the task from that deployment, as every wake did in the cp-v0.1.31 canary). After the scale-up, a task of
  another deployment whose app container never started, and that ECS is stopping or an older deployment launched, is
  waited out for up to 90 s, within the start's 10-minute ceiling; any other (one whose app ran, even while ECS
  replaces it), one that comes to run, or one still meant to run after 90 s sends the start back through confirmed
  STOPPED. The completion log and `app.woke` report the gate and stray waits (`gate_s`, `stray_wait_s`). Only the
  deployment's own tasks count for fast-fail: the first stop for failed health checks fails the start, as does a
  second crash or any image pull / EFS setup error. The service counts as changed behind the control plane's back only
  when seen on two passes in a row. AWS rejecting the start (a 4xx, throttling included) is reported and retried with
  backoff, and fails the start after 5 attempts; every start attempt is bounded by 10 minutes, round trips through
  stopping included. A start completes once the deployment's only task is RUNNING and HEALTHY and Cloud Map's DNS
  answers it, which is what the IAP dials: the task is HEALTHY in Cloud Map, or it is the service's only registered
  instance (Route 53 answers a MULTIVALUE name's records even when none is healthy; Cloud Map's HEALTHY trails ECS's by
  ~40–55 s). Env role: `servicediscovery:GetInstancesHealthStatus`; without it, once ECS calls the deployment
  COMPLETED. A deployment ECS fails after that restores the app through confirmed STOPPED.
  Pending starts are polled every 3 s ± 0.5 s (at most 8 at once per control-plane task, others every 5 s); the
  scale-up follows the new deployment in the same pass when nothing else runs and no older deployment is ACTIVE.
  ECS is also checked while an app is stopped, deleted apps included (every 1 to 10 minutes): a late or stale change
  that starts it again is undone and reported. Every phase transition and ECS write is logged at info level
  (`[container-runtime] <app>: …`) in the control plane's log group.

**Sleep and wake (4b.2).** The control-plane parameter `ContainerSleep` sets the mode:
- `shadow`: the control plane only records when each app would sleep;
- `enabled`: it puts apps to sleep, but only those of the owners in `ContainerSleepAllowlist` (comma-separated
  emails, `*` for everyone; required). Other owners' apps behave as in shadow.

The IAPs on ECS register on their stream connection and report per-app activity every minute
(`POST /v1/dataplane/environments/<env>/activity`).

- **Sleep.** After 60 minutes without requests (10 after a deploy, rollback, resume or operator wake of a sleeping
  app, until its first request), every IAP's next report must confirm it. One transaction then turns the route
  `asleep` and starts a `sleep` op, which stops the task 5 s later. Failed and restarting apps sleep too.
  - Before any sleep, every running task of the IAP service must be a fresh, verified member, and no retired member
    may still report.
  - `always_on` apps never sleep. Config and secret changes don't wake an app; they apply at its next start.
- **Wake.** A request the IAP would serve asks the control plane to wake the app
  (`POST /v1/dataplane/environments/<env>/apps/<id>/wake`). The control plane reserves a capacity slot (409
  `too_many_awake_apps` when the caps are full) and queues a `wake` op. The op reuses the revision the app served
  before it slept, unless its release or environment changed.
  - **Anonymous visitors** of public apps have budgets: 6 wakes per app, 3 per visitor address across apps, 300 per
    environment, per hour each, and at most 10 awake slots in total.
  - **No request is held.** Browsers get a Starting page that polls `/__easier/status`, then loads the app with a
    GET. A browser form POST is therefore not sent again; the visitor submits it once more. Everything else gets 503
    `{"error":"app_starting"}` with `Retry-After` (15 s; WebSockets 10 s, webhooks 30 s). Every response the IAP
    makes for a request the app never saw carries `X-Easier-Undelivered: 1`; it's stripped from
    every app response.
  - **A failed wake** is retried once if the infrastructure failed (image pull, task setup, ECS, timeouts). Then the
    app goes back to sleep, and wakes are refused for 5 minutes, doubling up to 30. A deploy, rollback or resume ends
    the cooldown.
- **Run Now** wakes the app, waits until it runs, then sends the cron, all within 120 s. Otherwise it answers 504
  and nothing ran.
- **Always on.** The owner keeps an app awake with `PUT /v1/apps/<id>/always-on {"always_on": true}`: it never
  sleeps and holds one of the owner's slots (409 when none is free).
- **Observability.** The editor status shows `runtime.sleep` (decision, `blocked_by`, `sleeps_in_s`, `asleep_since`)
  and `wake_failed_until`. Decision changes are logged as `[container-sleep] <app>: …`, and the audit log records
  `app.slept`, `app.woke` (trigger and wake duration), `app.wake_failed` and `app.wake_refused`. Every sleep, or
  would-be sleep in shadow mode, is a `container_sleep_shadow` row, closed by the first request or start after it.
  When an app's effective mode changes (shadow ↔ enabled, or the allowlist), an open would-be sleep closes as
  `mode_change` and the decision starts over; a real sleep is never reset.

SQLite's default rollback journal is supported; WAL is not (4b.1). Migrations must be backward-compatible: a failed
deploy or a rollback runs the previous release against a possibly newer schema.

Enabling it (after the IAP stopped using EFS, i.e. EFS `ClientConnections` = 0):

1. Publish `runtime-shim-0.2.0` (above) and the control-plane and IAP images with container support.
2. Update the data-plane stack (EFS policy without Allow, backups, Cloud Map namespace `easier-<env>.internal`, the
   shared task execution role, env-role permissions, SG port 8088, `IapImageUri` with the new IAP). Check that a mount
   without an access point, or through another app's, is denied, and do the restore drill below once.
3. Update the control-plane stack with `RuntimeShimVersion=0.2.0`, `ContainerRuntime=ecs`,
   `ContainerRuntimeAllowlist` (owner emails or `*`; empty is refused) and the data plane's outputs
   `AppComputeSecurityGroupId`, `AppServiceNamespaceId`, `EfsFileSystemId`. The control plane refuses to start with
   `ContainerRuntime=ecs` unless the shim version is at least 0.2.0; releases built with an older shim can't be
   deployed to or rolled back on ECS ("redeploy to rebuild").

#### Maintenance hold and restoring an app's data

`scripts/ops/container-hold.ts` sets an app's maintenance hold directly in the control plane's database (there is no
admin API): the app is stopped once its current op settles, keeps its capacity slot, and deploys wait until the hold
is cleared. It refuses apps that aren't container apps and records `app.maintenance_hold.on|off` in the app's audit
log. In production, run it as a one-off task of the control plane's task definition (it has `DATABASE_URL` and can
reach the database):

```bash
hold() {  # hold <app id or slug> --on|--off|--status
  aws ecs run-task --profile private --region eu-west-1 --cluster easier-hosted-dev --launch-type FARGATE \
    --task-definition easier-hosted-dev-cp \
    --network-configuration "awsvpcConfiguration={subnets=[subnet-0a6971c6e8d872095],securityGroups=[<CpTaskSecurityGroup id>],assignPublicIp=ENABLED}" \
    --overrides "{\"containerOverrides\":[{\"name\":\"control-plane\",\"command\":[\"bun\",\"scripts/ops/container-hold.ts\",\"--app\",\"$1\",\"$2\",\"--operator\",\"$(git config user.email)\"]}]}"
}  # output: the control plane's log group, stream cp/control-plane/<task id>
```

**Sleep modes.** Flip `ContainerSleep` on the control-plane stack (`shadow` → `enabled`) together with
`ContainerSleepAllowlist`: the smoke account's email first, then `*`. The default stays `shadow` in deploys. Every IAP
must run a version that wakes apps (reports `wake: 1`); until then sleep stays blocked (`member_cannot_wake`).

As an admin, use a change set that keeps every other parameter. Pass the control-plane template of the live deploy
(the commit the Deploy workflow uploaded it for); it must already have `ContainerSleepAllowlist`. It's a parameter-only
change, inside the CI service role's limits:

```bash
AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev-cp \
  --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn \
  --template-url https://easier-cfn-artifacts-378529104742-euw1.s3.eu-west-1.amazonaws.com/templates/ci/<live commit sha>/easier-control-plane.yaml \
  --set ContainerSleep=enabled --set ContainerSleepAllowlist=smoke@smoke.invalid
```

Before going back from `enabled`, wake every sleeping app: `scripts/ops/container-wake.ts --all --operator <email>`,
run the same way as `hold` above. Each wake is audited (`app.wake.requested`).
- The caps apply and the failed-wake cooldown doesn't. An app it can't wake past the caps is reported, and the script
  exits non-zero.
- The script only queues the wakes. The running control plane's loop starts them within about 5 s, so its stack must
  still run.
- An app left asleep still wakes on its next request: the wake endpoint works in every mode.

**Wake fast path kill switch.** `--set WakeFastPath=disabled` (same command, with `--use-previous-template` once the
live template has the parameter) makes every wake force a new deployment again (`EASIER_WAKE_FAST_PATH=0`).

**Cloud Map only-instance kill switch.** `--set CloudMapOnlyInstance=disabled` (same command and conditions; default
`enabled`, which a CI deploy introducing the parameter takes) makes every start wait for Cloud Map's HEALTHY again,
~40–55 s after ECS's (`EASIER_CLOUDMAP_ONLY_INSTANCE=0`), instead of completing once the task is Cloud Map's only
instance. Independent of `WakeFastPath`. Use it when the symptom below shows. `app.woke` records how each wake
completed (`via`: `only_instance`, `cloud_map_healthy`, `deployment_completed`, `ecs_health_cloud_map_unreadable`;
`after_ecs_healthy_s`).
- **Symptom**: right after a wake the app answers with the IAP's "<app> is restarting" page, and the IAP's log group
  has `[iap] container dial to <app> (<host>) failed N s after the route became running; served the restarting page`.
- **Cloud Map DNS check** (from inside the VPC, as a one-off task like `hold` above): resolves the app's name every 2 s
  for 3 minutes. Start it, wake the app once the task runs, and meanwhile poll `aws servicediscovery
  get-instances-health-status --service-id <the app's Cloud Map service id>`. While the new task's instance is still
  UNHEALTHY (or Cloud Map answers `InstanceNotFound` before it registers), the name should already answer the task's
  IP once it is registered; ENOTFOUND/ENODATA after registration means the rule is wrong for this environment.

```bash
dnscheck() {  # dnscheck <app short id, e.g. 82da5d>
  local script="const d=require('node:dns').promises;for(let i=0;i<90;i++){const t=new Date().toISOString();await d.resolve4('app-$1.easier-hosted-dev.internal').then(a=>console.log(t,a.join()),e=>console.log(t,e.code));await Bun.sleep(2000)}"
  aws ecs run-task --profile private --region eu-west-1 --cluster easier-hosted-dev --launch-type FARGATE \
    --task-definition easier-hosted-dev-cp \
    --network-configuration "awsvpcConfiguration={subnets=[subnet-0a6971c6e8d872095],securityGroups=[<CpTaskSecurityGroup id>],assignPublicIp=ENABLED}" \
    --overrides "$(jq -nc --arg s "$script" '{containerOverrides:[{name:"control-plane",command:["bun","-e",$s]}]}')"
}  # output: the control plane's log group, stream cp/control-plane/<task id>
```

**Ghost IAP member** (sleep, shadow mode or later). Apps stay `sleep_blocked_by=stale_report`, and the control plane
logs `IAP <task id>: silent, and ECS lookup failed (…AccessDenied…); kept` for an IAP task that is gone. ECS forgets
stopped tasks after about an hour, and `DescribeTasks` on a forgotten task is denied by the tag condition instead of
answering MISSING, so the member is never retired. Check that the IAP service no longer runs it (`aws ecs list-tasks
--service-name easier-<env>-iap`), then run `scripts/ops/iap-retire.ts --task <arn> --retire --operator <email>
--reason "<why>"` the same way as `hold` above. It refuses a member that reported in the last 2 minutes, and records
`iap.member.retired` in the audit log under `env:<env>`.

Restoring an app's data from AWS Backup (daily, kept 35 days):

1. `hold <app> --on`, then `hold <app> --status` until it reports `(confirmed STOPPED)`.
2. Start a partial restore of `/app-data/<app_id>` from the file system's recovery point into the same file system
   (`aws backup list-recovery-points-by-resource --resource-arn <file system ARN>`, then `aws backup
   start-restore-job` with `newFileSystem=false` and `ItemsToRestore=["/app-data/<app_id>"]`); it lands under
   `/aws-backup-restore_<timestamp>/`.
3. Create a temporary ops access point rooted at `/` with POSIX user uid/gid 0 (renaming entries under the
   root-owned `/app-data` needs it), and a role that may `ClientMount`/`ClientWrite`/`ClientRootAccess` only through
   that access point (app roles never get `ClientRootAccess`). Run a one-off task in `AppComputeSecurityGroup` (public
   subnet) with that role and the shared `EasierAppTaskExecRole-<env>`, logging to a group under
   `/easier/<env>/apps/` (the only prefix the execution role may write). In it: check
   `sqlite3 <restored>/app.db 'PRAGMA integrity_check'`, move `/app-data/<app_id>` aside, `cp -a` the restored tree into
   place (ownership stays 1000:1000), and remove the `/aws-backup-restore_<timestamp>` tree.
   Drill (2026-12-10): an AWS Backup partial restore into the same file system works under the access-point-only
   file-system policy; the restored database passed `integrity_check` and the app served the restored rows.
4. Delete the ops access point (and its role and task definition), `hold <app> --off`, and check the app.

Always on (4b.1), a container app costs about $11 per month at 0.25 vCPU / 512 MiB, $20 at 0.5 vCPU / 1 GB and $35 at
1 vCPU / 2 GB (eu-west-1, ARM, including the sidecar and the public IPv4 address), plus EFS storage.

Follow-ups (known gaps): apps never sleep yet (4b.2); secrets are task
definition environment variables (readable with `ecs:DescribeTaskDefinition` in the account, 4 KB in total); deleting
an app leaves its ECS service (at 0), task definitions, access point and data, task role, Cloud Map service and log
group behind; task definition revisions are never deregistered (one per deploy, config change, rollback and restore);
a steady app's pass lists the service's STOPPED tasks too (it could skip that call while steady, halving its ECS
reads); a live SQLite backup is crash-consistent at best.

### Releasing the CLI and MCP server

The CLI (`apps/cli`, npm `easier-sh`, command `easier`) and the MCP server (`apps/mcp`, npm `easier-sh-mcp`, command
`easier-mcp`) are released by the `Release` workflow (`.github/workflows/release-npm.yml`) through npm **trusted
publishing**: npm accepts publishes from that workflow file of this repository, in the `npm` environment (GitHub OIDC),
and no npm token exists anywhere. Each package is one self-contained file (`bun build`, workspace packages bundled in)
and has no runtime dependencies; it needs Node.js 20+.

**Once, first: the `npm` environment.** The trusted publishers name it, and a job naming an environment that doesn't
exist would create it unprotected, so the workflow refuses to publish until it exists with exactly the tag rules
`cli-v*` and `mcp-v*` (a dry run only warns). Create it with you as required reviewer (on a private repository GitHub
may refuse required reviewers on your plan: then add the reviewer right after the repository goes public):

```bash
gh api -X PUT repos/Siemko/easier/environments/npm --input - <<EOF
{"reviewers": [{"type": "User", "id": $(gh api user --jq .id)}],
 "deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOF
gh api -X POST repos/Siemko/easier/environments/npm/deployment-branch-policies -f name='cli-v*' -f type=tag
gh api -X POST repos/Siemko/easier/environments/npm/deployment-branch-policies -f name='mcp-v*' -f type=tag
```

**Once per package, right before its first tagged release: the trusted publisher.** On npmjs.com, package → Settings
→ Trusted publishing → GitHub Actions: organization or user `Siemko`, repository `easier`, workflow filename
`release-npm.yml`, environment `npm`, and tick **npm publish** (configurations made since September 2026 otherwise
allow only staged publishing). Or, with npm ≥ 11.15 and 2FA:
`npm trust github easier-sh --repo Siemko/easier --file release-npm.yml --env npm --allow-publish` (and the same for
`easier-sh-mcp`). **A new configuration expires if no publish uses it within 2 days**: configure it right before
tagging; an expired one has to be deleted and created again. Renaming the workflow file or the environment breaks
publishing until the trusted publisher is changed too.

**Each release:**

1. Bump `version` in the package's `package.json` and add a `CHANGELOG.md` entry; merge to main. Optionally rehearse:
   `gh workflow run release-npm.yml --ref main -f package=cli` (a dry run: it builds and tests the tarball and uploads
   it as an artifact; it works while the repository is private).
2. Once CI is green on that commit of main, tag it and push the tag: `cli-vX.Y.Z` or `mcp-vX.Y.Z` (it must match the
   `package.json` version). Tag the last commit of a push: CI runs only for a push's head commit, so an earlier commit
   of the same push has no CI run to check. A newer push to main cancels CI still running for an older commit
   (`cancel-in-progress`); to release that commit, re-run its CI (`gh run rerun <id>`) and wait for it to pass:

   ```bash
   git tag -a cli-v0.1.1 -m "easier-sh 0.1.1" <main sha> && git push origin cli-v0.1.1
   git tag -a mcp-v0.1.1 -m "easier-sh-mcp 0.1.1" <main sha> && git push origin mcp-v0.1.1
   ```

3. The workflow checks the tag (version, commit on main), that CI (`ci.yml`, its run for the push to main) passed on
   that exact commit (a tag pushed while CI still runs stops there: re-run the release on the tag once CI is green, as
   below; a dry run only warns), and the `npm` environment, typechecks and tests the package with its workspace
   dependencies, packs it, installs the tarball into an empty project on Node 20 and 24 and runs it
   (`npx easier-sh version`; an MCP handshake for the server), then publishes that exact tarball from the `npm`
   environment (after your approval), with provenance once the repository is public. It then installs the published
   version from the registry and runs it again, and from a public repository checks its registry signature and
   provenance (`npm audit signatures`). A CLI tag also builds the standalone binaries and creates the GitHub release
   that `install.sh` / `install.ps1` download (`releases/latest`; MCP tags create no release, so latest stays the CLI;
   both installers refuse a binary without a matching `SHA256SUMS` entry). A version already on npm is skipped, so a
   failed run can be retried: `gh workflow run release-npm.yml --ref cli-v0.1.1`.

**After the first trusted publish of each package:** on npmjs.com, package → Settings → Publishing access → "Require
two-factor authentication and disallow tokens" (trusted publishing keeps working); then `npm token list` on the
`siemko` account and revoke every token nothing needs any more (e.g. the one 0.1.0 was published with).

### Going public

In this order (each step is a setting of the repository, the npm packages or AWS; none needs a code change):

1. **Rulesets** (Settings → Rules), before anyone else gets write access; if the plan refuses them while the repository
   is private, create them right after step 5:
   - `main`: require a pull request (0 approvals: as the only maintainer you open pull requests to yourself and merge
     them once CI passes; raise it when there are other maintainers) and the CI status check `validate`, block force
     pushes and deletion. Leave the repository admin role on the bypass list only if you accept pushing straight to
     main in an emergency; every bypass is logged.
   - Tags `cli-v*`, `mcp-v*` (and any deploy tags such as `cp-v*` / `iap-v*`): only repository admins may create,
     update or delete them (a pushed release tag publishes to npm).
2. **Environments** (Settings → Environments):
   - `production`: deployments from `main` only (already), add yourself as required reviewer. Every Deploy run (and
     every rollback, `reuse_images`) then waits for your approval in the Actions UI before its job starts, so approve
     it promptly during an incident; the smoke test and its alerts don't wait (they don't use this environment).
   - `npm`: as in "Releasing the CLI and MCP server" (tags `cli-v*` / `mcp-v*` only, required reviewer).
   - `smoke`: deployments from `main` only, holding `EASIER_SMOKE_TOKEN` (today a repository secret, readable by any
     workflow a writer runs). Moving it means `environment: smoke` on the smoke jobs of `smoke.yml` and `deploy.yml`,
     which changes their OIDC subject to `…:environment:smoke:job_workflow_ref:…`: the alerts role
     (`infra/ops/easier-ops.yaml`, `GitHubAlertsRole`) must trust that subject in the same change, or the failure
     alerts stop. Until that change is made, keep the repository secret.
3. **Actions** (Settings → Actions → General): workflow permissions read-only, Actions can't create or approve pull
   requests (both already so); after step 5, "Require approval for all external contributors" for fork pull requests.
   Optionally require actions pinned to a full SHA (every workflow already is).
4. **Re-scan the full history**; expect "no leaks found" (`.gitleaksignore` lists the reviewed test fixtures):

   ```bash
   docker run --rm -v "$PWD:/repo:ro" zricethezav/gitleaks:latest git /repo --log-opts="--all" --redact \
     --gitleaks-ignore-path /repo/.gitleaksignore
   ```

5. **Flip** the repository to public (Settings → General → Danger zone).
6. **Security** (Settings → Code security): private vulnerability reporting (SECURITY.md sends reporters there), secret
   scanning with push protection, Dependabot alerts.
7. **npm**: the trusted publishers and the tags (see "Releasing the CLI and MCP server"), then deprecate the versions
   that predate production defaults:

   ```bash
   for p in easier-sh easier-sh-mcp; do
     npm deprecate "$p@0.1.0" "Defaults to a local control plane; use 0.1.1 or later"
     npm deprecate "$p@0.0.0-stage" "Placeholder; use the latest version"
   done
   ```

8. **Check**: `curl -fsSL https://www.easier.sh/install.sh | sh` installs the released CLI; the dashboard's MCP
   snippet works with a fresh agent token; and the next Deploy run still assumes its AWS role (the trust pins the
   repository's immutable owner and repository IDs, which the visibility doesn't change; a failure prints the OIDC
   subject to compare with the ops stack's `DeploySubject`).

### PR previews

An app connected to a GitHub repository (`git_repo_url`, through `EASIER_GITHUB_WEBHOOK_SECRET`) gets a preview app
`pr-<number>-<slug>` for each pull request, owned by the app's owner and with its sharing copied. The association of
parent app, repository (GitHub's immutable repository id) and pull request with the preview is stored
(`pr_previews`), so only that preview is ever deployed into or deleted: an app that merely has a matching slug is
never adopted. Each pull request event changes the pull request's recorded state when the webhook arrives, before
any work is queued, in the order of GitHub's `pull_request.updated_at` (a late or redelivered webhook never undoes a
newer event; at the same time, a close beats an open), and bumps its generation. Closing (or merging) the pull request
deletes the preview at once, like the owner's delete. The clone, build and publish queued for an update run in the
background under the generation they were queued at and do nothing once the pull request is closed or has a newer
event, so a delayed job never brings back a closed pull request's preview; a close that lands during a publish
deletes the preview again afterwards. Reopening the pull request restores the preview its close deleted; a preview
the owner deleted stays deleted while the pull request is open. The preview's AWS resources follow the app-delete gaps above. The dashboard's own previews are
Vercel's (one deployment per pull request push); Vercel doesn't delete them when the pull request closes, its
deployment retention policy (project settings) does. Keep Deployment Protection on for previews and Git fork
protection on, so a fork's pull request doesn't build with the project's environment variables until someone approves
it.

---

## Shared Glossary

| Term | Definition |
| --- | --- |
| **Small Software** | Purpose-built applications, prototypes, dashboards, and workflows serving 1 to ~500 users (typically a single person or team). |
| **App** | A single deployable unit (static site, full-stack web app, or job/webhook service) with its own isolated origin, storage, auth ACL, and release history. |
| **Environment** | A target AWS deployment boundary (an AWS account + region + VPC/network + policy profile). Can be Hosted (managed by Easier) or BYOC (customer's AWS account). |
| **Connector** | An org-configured, scoped integration (e.g., read-only Postgres replica, Snowflake, Slack bot, internal REST API) that apps can bind to without handling raw master credentials. |
| **Identity-Aware Proxy (IAP)** | The platform-managed reverse proxy sitting in front of every App that enforces authentication and sharing permissions before traffic ever reaches app code. |
| **Control Plane** | Easier's central API, UI, auth broker, ACL store, build orchestrator, and metadata database. |
| **Data Plane** | The AWS infrastructure inside an Environment where builds run, apps execute, and app data/files are stored. |
