# Easier — Product & Technical Specification

> **Working Name:** Easier  
> **Status:** Draft v0.1  
> **Thesis:** A cloud platform that wraps AWS to make deploying, securing, and sharing **Small Software** as easy as sharing a Google Doc.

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

---

## Operations

### Production smoke test

`scripts/smoke.ts` checks production end to end, as the `smoke@smoke.invalid` service account:

1. `GET https://api.easier.sh/healthz` is ok (it also reports `iap_subscribers`, informational: the count is per task).
2. Checks the public app `easier-smoke` and deploys an `index.html` containing a fresh nonce.
3. Polls `https://easier-smoke.apps.easier.sh/` (up to 90s) until it serves the nonce, proving
   CP → S3 → sync stream → IAP → static serving. This is the authoritative check.
4. `GET https://easier-smoke.apps.easier.sh/healthz` answers as the IAP.

It runs from `.github/workflows/smoke.yml` every 30 minutes, on demand, and after each successful `Deploy` workflow;
a failed run triggers GitHub's default failure notification. A local run at the same time as a CI run can fail
spuriously (they overwrite each other's nonce). To run it locally:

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
- every start creates exactly one ECS deployment and one task: a forced new deployment of the target revision at
  desired 0, marked in the database before it is sent (if its outcome is lost, the app goes back through confirmed
  STOPPED instead of being started again blind), then a desired-count-only scale of that deployment to 1 once every
  task of other deployments is down (STOPPED or DEPROVISIONING, whatever ECS's desired status for it; StopTask after
  5 minutes). Such a task appearing after the scale-up sends the start back through confirmed STOPPED. (Scaling up in the same call makes ECS launch a task from the previous deployment too and then
  replace it.) Only the deployment's own tasks count for fast-fail: the first stop for failed health checks fails the
  start, as does a second crash or any image pull / EFS setup error. The service counts as changed behind the control
  plane's back only when seen on two passes in a row. AWS rejecting the start (a 4xx, throttling included) is reported and retried with backoff, and fails
  the start after 5 attempts; every start attempt is bounded by 10 minutes, round trips through stopping included.
  A start completes once the deployment's only task is RUNNING and HEALTHY and Cloud Map answers it as healthy
  (env role: `servicediscovery:GetInstancesHealthStatus`; without it, once ECS calls the deployment COMPLETED, 1.5–3
  minutes later); a deployment ECS fails after that restores the app through confirmed STOPPED. Pending starts are
  polled every 3 s ± 0.5 s (at most 8 at once per control-plane task, others every 5 s); the scale-up follows the new
  deployment in the same pass when nothing else runs.
  ECS is also checked while an app is stopped, deleted apps included (every 1 to 10 minutes): a late or stale change
  that starts it again is undone and reported. Every phase transition and ECS write is logged at info level
  (`[container-runtime] <app>: …`) in the control plane's log group.

Sleep of idle apps (4b.2) is being rolled out. So far, with `ContainerSleep=shadow` on the control-plane stack, the
control plane evaluates when each app would sleep, without stopping anything. The IAPs on ECS register on their
stream connection and report per-app activity every minute (`POST /v1/dataplane/environments/<env>/activity`). The
editor status shows `runtime.sleep` (the decision, `blocked_by`, `sleeps_in_s`), and decision changes are logged as
`[container-sleep] <app>: …`. Each would-be sleep is a `container_sleep_shadow` row, closed by the first request (or
deploy) after it.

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
