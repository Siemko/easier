# RFC-001: Data Plane, AWS Topology & BYOC Bootstrap

- **Status:** Proposed
- **Depends On:** [RFC-000](RFC-000-system-architecture.md)

---

## 1. Environment AWS Resource Inventory

Every Environment (whether Hosted by Easier or BYOC in a customer's AWS account) provisions an identical, strictly tagged AWS footprint. All managed resources carry mandatory tags:
- `easier:managed = "true"`
- `easier:env-id = "<env_id>"`
- `easier:app-id = "<app_id>"` *(for per-app resources)*

| Resource | Naming Convention | Scope | Phase |
| --- | --- | --- | --- |
| **KMS Customer Managed Key** | `alias/easier-<env_id>` | Per Environment | `[v0.1]` |
| **S3 Data & Artifact Bucket** | `easier-<env_id>-<acct>-data` (private, KMS-encrypted, Block Public Access ON) | Per Environment | `[v0.1]` |
| **Amazon EFS File System** | `easier-<env_id>-efs` (encrypted w/ Env KMS, Elastic Throughput) | Per Environment | `[v0.1]` |
| **Amazon ECR Repository** | `easier-<env_id>/apps` (immutable tags, lifecycle keeps last 10 per app) | Per Environment | `[v0.1]` |
| **ECS Cluster** | `easier-<env_id>` (Fargate + Fargate Spot capacity providers) | Per Environment | `[v0.1]` |
| **ALB + Wildcard ACM Cert** | `easier-<env_id>-alb` (`*.easierapps.dev` or `*.apps.<company>.com`) | Per Environment | `[v0.1]` |
| **IAP ECS Service** | `easier-<env_id>-iap` (min 2 tasks AZ-spread in prod; 1 task in dev) | Per Environment | `[v0.1]` |
| **CodeBuild Project** | `easier-<env_id>-builder` (ARM64 `BUILD_GENERAL1_SMALL`, ephemeral) | Per Environment | `[v0.1]` |
| **App Lambda Function** | `easier-<env_id>-app-<app_short_id>` (Tier 2 apps) | Per App | `[v0.1]` |
| **App EFS Access Point** | `easier-<env_id>-ap-<app_short_id>` (unique POSIX UID/GID chroot) | Per App (SQLite/Container) | `[v0.1]` |
| **App ECS Fargate Service** | `easier-<env_id>-svc-<app_short_id>` (Tier 3 / Mode B apps, `desired=0..1`) | Per App | `[v1.0]` |
| **EventBridge Scheduler Group** | `easier-<env_id>` (cron schedules + `warm_schedule` rules) | Per Environment | `[v1.0]` |
| **Aurora Serverless v2 Cluster** | `easier-<env_id>-pg` (PostgreSQL 16, `MinCapacity=0 ACU`, `MaxCapacity=4 ACU`) | Optional Module | `[v1.0]` |

### S3 Bucket Prefix Layout
A single Environment bucket avoids AWS account bucket quotas (100 default) while preserving strict ABAC isolation:
```text
s3://easier-<env_id>-<acct>-data/
├── _control/
│   └── iap-snapshot.json.sig         # Signed IAP routing + ACL fallback snapshot
├── _staging/
│   └── <build_id>/source.tar.zst     # Ephemeral uploaded build source (1-day lifecycle expire)
└── apps/
    └── <app_id>/
        ├── static/<release_id>/...   # Tier 1 static files & Tier 2/3 offloaded /assets/*
        ├── files/...                 # App-accessible private file storage (ABAC-scoped)
        └── db-backups/...            # Periodic SQLite backups & point-in-time snapshots
```

---

## 2. Cross-Account Trust & IAM Security Boundaries

### 2.1 Control Plane Cross-Account Role (`EasierControlPlaneRole-<env_id>`) `[v0.1 / v1.0]`
The Control Plane never holds static AWS access keys. For every reconciliation call, it executes `sts:AssumeRole` with a 15-minute session duration and a per-Environment cryptographic `ExternalId` (`ext_<256-bit-random>`).

**Trust Policy:**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::<EASIER_CP_ACCOUNT_ID>:role/EasierControlPlaneAssumer" },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": { "sts:ExternalId": "${external_id}" }
      }
    }
  ]
}
```

**Scoped Permissions & Mandatory Permissions Boundary:**
1. Can only create/update/delete Lambda functions, ECS services, CodeBuild runs, EventBridge schedules, EFS Access Points, and Secrets prefixed with `easier-<env_id>-` or tagged `easier:env-id = <env_id>`.
2. Can create per-app IAM roles **only** with the Environment's `EasierAppPermissionsBoundary-<env_id>` attached (`iam:PermissionsBoundary` condition enforced in IAM!).
3. **Explicitly Denied** from calling `secretsmanager:GetSecretValue` on app secrets! *(Crucial: this enforces the Zero-Knowledge Secret Boundary at the AWS IAM level—even a compromised Control Plane cannot read customer app secrets back out of Secrets Manager!)*

```json
{
  "Sid": "DenyControlPlaneReadingAppSecrets",
  "Effect": "Deny",
  "Action": ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"],
  "Resource": "arn:aws:secretsmanager:*:*:secret:easier/${env_id}/apps/*"
}
```

### 2.2 Per-App IAM Role & Permissions Boundary (`EasierAppPermissionsBoundary-<env_id>`) `[v0.1]`
Every dynamic app runs under its own IAM Role tagged `easier-env-id=<env_id>` and `easier-app-id=<app_id>`, constrained by the boundary:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AppScopedS3FilesAndBackups",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": [
        "arn:aws:s3:::easier-${aws:PrincipalTag/easier-env-id}-*-data/apps/${aws:PrincipalTag/easier-app-id}/files/*",
        "arn:aws:s3:::easier-${aws:PrincipalTag/easier-env-id}-*-data/apps/${aws:PrincipalTag/easier-app-id}/db-backups/*"
      ]
    },
    {
      "Sid": "AppScopedS3List",
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "arn:aws:s3:::easier-${aws:PrincipalTag/easier-env-id}-*-data",
      "Condition": {
        "StringLike": { "s3:prefix": ["apps/${aws:PrincipalTag/easier-app-id}/files/*"] }
      }
    },
    {
      "Sid": "AppScopedSecretsReadOnly",
      "Effect": "Allow",
      "Action": ["secretsmanager:GetSecretValue"],
      "Resource": "arn:aws:secretsmanager:*:*:secret:easier/${aws:PrincipalTag/easier-env-id}/apps/${aws:PrincipalTag/easier-app-id}/*"
    },
    {
      "Sid": "AppScopedKMSDecrypt",
      "Effect": "Allow",
      "Action": ["kms:Decrypt", "kms:GenerateDataKey"],
      "Resource": "${env_kms_key_arn}",
      "Condition": {
        "StringEquals": { "kms:EncryptionContext:easier-app-id": "${aws:PrincipalTag/easier-app-id}" }
      }
    },
    {
      "Sid": "AppScopedLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:*:*:log-group:/easier/${aws:PrincipalTag/easier-env-id}/apps/${aws:PrincipalTag/easier-app-id}:*"
    },
    {
      "Sid": "DenyLateralOrPrivilegeEscalation",
      "Effect": "Deny",
      "Action": ["iam:*", "sts:*", "organizations:*", "ec2:*", "rds:*", "ecs:*", "lambda:*"],
      "Resource": "*"
    }
  ]
}
```

---

## 3. VPC & Egress Presets (Zero Mandatory NAT Gateway)

BYOC Environments select one of three networking presets in Terraform / CloudFormation:

### Preset 1: `lite-proxy` *(Default for Hosted & Small/Mid BYOC — $0 NAT Gateway)* `[v0.1]`
- **Public Subnets (2 AZs):** Host the ALB and the **Go IAP + Egress/Connector Proxy** (`easier-iap` tasks with public IPs and Security Group allowing inbound only from ALB + internal app SG).
- **Private Isolated Subnets (2 AZs, NO NAT Gateway):** Host App Lambda ENIs, App Fargate tasks, EFS Mount Targets, and optional Aurora cluster.
  - **Gateway VPC Endpoint** for S3 ($0/mo!).
  - **Interface VPC Endpoints** (optional) OR proxy-routed AWS API calls.
  - Security Group on App Compute allows outbound **ONLY** to:
    1. EFS Mount Target (`TCP 2049`)
    2. Optional Aurora Cluster (`TCP 5432`)
    3. `easier-iap` Egress & Connector Proxy (`TCP 8443` / `3128` / `5433`)
    4. S3 Gateway Endpoint
  - App containers receive `HTTP_PROXY=http://<app_token>@egress.easier.internal:3128` and `HTTPS_PROXY=...`.
  - **Benefits:** Saves ~$32–$64/mo in idle NAT Gateways, blocks arbitrary raw TCP/UDP exfiltration (crypto pools, reverse shells), and gives **per-app domain allowlisting + audit logging** at the Go Egress Proxy!

### Preset 2: `air-gapped` *(Regulated / Finance / Internal-Only BYOC)* `[v1.0]`
- **Internal ALB** reachable only over corporate VPN / Direct Connect / AWS Client VPN / Tailscale.
- Private subnets with **zero** public internet route; AWS Interface Endpoints for Secrets Manager, ECR, CloudWatch Logs, KMS, and STS.
- Outbound HTTP egress completely disabled; apps talk exclusively to registered **Managed Connectors** inside the corporate VPC.

### Preset 3: `existing-vpc` *(Enterprise Drop-In)* `[v1.0]`
- Admin passes existing `vpc_id`, `private_subnet_ids`, `alb_subnet_ids`, and optional `security_group_ids`.
- App compute inherits the company's existing NAT Gateway, Transit Gateway, and AWS Network Firewall rules while still routing Connector traffic through Easier's Connector Proxy.

---

## 4. Compute Runtimes (Mode A Split + Mode B Container-Only Option)

Every Environment has a setting `default_runtime = "auto" | "container"`:
- **`auto` (Mode A — Default):** Selects Tier 1 (`static`), Tier 2 (`serverless`), or Tier 3 (`container`) automatically based on detected framework/manifest.
- **`container` (Mode B — Opt-in per Environment or per App):** Routes *all* dynamic apps to Tier 3 (`Scale-to-Zero ECS Fargate`), giving teams uniform Docker semantics with zero Lambda constraints.

### 4.1 Tier 1: `static` (S3 Served Through Go IAP) `[v0.1]`
- Build step uploads files directly to `s3://<bucket>/apps/<app_id>/static/<release_id>/`.
- `easier-iap` serves objects directly via S3 Gateway Endpoint using immutable `Cache-Control` headers for hashed assets and `ETag` revalidation for `index.html`, with SPA fallback (`404 -> index.html`) configurable in `easier.toml`.
- **Zero cold start**, **< 3s deploy**, and **100% auth-gated** by the IAP.

### 4.2 Tier 2: `serverless` (ARM64 Lambda + Web Adapter + EFS) `[v0.1]`
- Packaged as an OCI image in ECR (ARM64 `linux/arm64` — 20% cheaper than x86) containing:
  1. User app code & runtime deps.
  2. **AWS Lambda Web Adapter** extension (translates Lambda invoke events into standard `http://127.0.0.1:$PORT` calls with response streaming).
  3. **`easier-runtime-shim`** (Go static binary entrypoint): loads app secrets from Secrets Manager into memory, initializes `/data` EFS mount, spawns user server, pipes stdout/stderr through the Varlock `@sensitive` redactor, and runs background SQLite S3 snapshots.
- **Invocation Path:** `easier-iap` invokes the Lambda via AWS SDK `InvokeWithResponseStream` directly (no API Gateway tax, no public Lambda Function URL exposed!).
- **EFS Access Point for SQLite (`storage.database = "sqlite"`):**
  - Attached at `/mnt/data` (symlinked to `/data`), enforcing per-app POSIX `Uid = 10000 + app_seq`, `Gid = 10000 + app_seq`, `RootDirectory = /apps/<app_id>/data`.
  - Lambda sets `ReservedConcurrentExecutions = 1` (single writer). Concurrent requests are queued smoothly in `easier-iap` (see RFC-002 §5).
  - SQLite runs with `PRAGMA busy_timeout = 5000; PRAGMA journal_mode = TRUNCATE;` (100% NFSv4-safe across Lambda execution environment recycles; optional `WAL` on Fargate single-task).
  - `easier-runtime-shim` uploads a consistent SQLite `VACUUM INTO` snapshot to `s3://<bucket>/apps/<app_id>/db-backups/` every 15 minutes (when dirty) and on `SIGTERM` shutdown hook.
- **Static Asset Offload:** If a dynamic build produces a static bundle directory (`public/`, `.next/static/`, `dist/client/`), the build pipeline also syncs those hashed assets to `s3://.../static/<release_id>/assets/` so `easier-iap` serves them straight from S3 without hitting Lambda or the SQLite FIFO queue!

### 4.3 Tier 3: `container` (Scale-to-Zero ECS Fargate + EFS) `[v1.0]`
- ECS Service per app: `launchType = FARGATE`, `cpu = 256..2048`, `memory = 512..4096`, `readonlyRootFilesystem = true` (writable `/tmp` + EFS `/data`), `desiredCount = 0` when asleep and `1` when awake.
- **Discovery:** Private IP resolved from ECS task description (cached by `easier-iap` upon wake; no Route 53 Cloud Map per-app sprawl needed!).
- **Scale-to-Zero:** `easier-iap` tracks `last_active_at` (HTTP, WebSocket frame, or Cron). When idle exceeds `idle_timeout` (default 15m) *and* no active `warm_schedule` window is open, the Wake Controller sends `SIGTERM` grace -> `UpdateService(desiredCount=0)`.
- **Business-Hours Warm Schedule (`warm_schedule`):** An EventBridge Scheduler rule triggers `easier-iap` at window open (`desiredCount=1`) and window close (re-enables normal idle timer).

---

## 5. Optional Shared Postgres Module (Aurora Serverless v2, 0 ACU) `[v1.0]`

When an Environment enables `enable_postgres = true`:
1. Bootstrap provisions one **Aurora PostgreSQL 16 Serverless v2** cluster (`MinCapacity = 0`, `MaxCapacity = 4`, `SecondsUntilAutoPause = 300`).
2. When an app opts into `storage.database = "postgres"`:
   - A tiny ephemeral Lambda provisioner inside the VPC connects as cluster admin, creates database `app_<short_id>` and role `role_<short_id>` with a 256-bit random password, revokes `PUBLIC` schema access from other DBs, and stores `DATABASE_URL` directly inside the app's Secrets Manager secret.
   - Control Plane never sees the database password.
   - On app deletion, the provisioner snapshots to S3 (optional 7-day retention) and drops the DB + role.

---

## 6. Build Pipeline (Fast-Path + Ephemeral CodeBuild) `[v0.1]`

1. **Pre-Upload (`easier` CLI / Dashboard):**
   - Ignores `.git`, `node_modules`, `.venv`, `.env*` (except `.env.schema`).
   - Runs `varlock scan` to catch accidental hardcoded secrets before bytes leave the laptop.
   - Uploads `source.tar.zst` to S3 `_staging/<build_id>/` via presigned PUT.
2. **Static Fast-Path (< 3s):** If the upload is pure static files (`index.html` / prebuilt dist, no build command needed), a tiny Control Plane / Lambda unpacker validates MIME types, runs `varlock scan`, copies files straight to `apps/<app_id>/static/<release_id>/`, and swaps the release pointer atomically—skipping CodeBuild completely.
3. **Dynamic Build (`AWS CodeBuild` ARM64):**
   - Triggered with `source_s3_uri`, `app_id`, `release_id`, and **zero production secrets** (only explicit `@buildArg` non-sensitive vars from `.env.schema`).
   - Runs `varlock scan` inside the builder as defense-in-depth.
   - Auto-detects stack via **Railpack / Nixpacks** (or uses user's `Dockerfile` with rootless BuildKit).
   - Injects `easier-runtime-shim` (and AWS Lambda Web Adapter for Tier 2).
   - Pushes image to `easier-<env_id>/apps:<app_id>-<release_id>` and extracts static assets to S3 if present.
   - Emits structured build events to CloudWatch Logs (streamed live to CLI/MCP/Dashboard).

---

## 7. IaC Strategy: Alchemy.run + BYOC Terraform/CloudFormation

- **Easier's Own Control Plane & Hosted Environments (`infra/alchemy/`):** Authored in **Alchemy.run (Effect)** (`alchemy.run.ts`), giving typed Effect bindings between Control Plane Lambdas, Postgres, S3, and Hosted Data Plane stacks.
- **Customer BYOC Bootstrap (`infra/byoc/`):** Published as a versioned **Terraform Module** (`terraform-aws-easier-dataplane`) and a compiled **1-Click AWS CloudFormation template** (plus an optional Alchemy.run package for Effect/TS shops). Every template exposes a `BootstrapVersion` output so the Control Plane alerts admins when security updates are available.
