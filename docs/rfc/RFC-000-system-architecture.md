# RFC-000: System Architecture, Stack Ownership & Build Boundaries

- **Status:** Proposed (Implementation Blueprint)
- **Scope:** Full `v1.0` System with explicit `[v0.1]` vs `[v1.0]` boundaries
- **Companion RFCs:**
  - [RFC-001: Data Plane, AWS Topology & BYOC Bootstrap](RFC-001-data-plane-and-byoc.md)
  - [RFC-002: Go Identity-Aware Proxy (IAP), Auth Broker & Sharing](RFC-002-iap-auth-and-sharing.md)
  - [RFC-003: Varlock Secrets, Zero-Knowledge KMS & Managed Connectors](RFC-003-secrets-varlock-and-connectors.md)
  - [RFC-004: Control Plane Data Model, APIs, CLI & Agent MCP](RFC-004-api-cli-mcp-and-data-model.md)

---

## 1. Architectural Thesis

Easier splits cleanly into two deployment domains:

1. **Control Plane (Managed SaaS):** Owns identity federation, workspaces, sharing ACLs, release metadata, approval workflows, audit logs, and AWS orchestration. **Never stores customer app data, uploaded files, database rows, or plaintext secrets.**
2. **Data Plane ("Environment"):** An AWS account + region + VPC boundary where builds run, apps execute, secrets live in AWS Secrets Manager, and traffic terminates through Easier's Go Identity-Aware Proxy (IAP).

**Core Invariant:** *Easier Cloud (Hosted) is not a special snowflake.* It is simply one or more Easier-owned AWS Environments running the exact same Data Plane software, IAM contracts, and SSE sync protocol as a customer's BYOC AWS account.

```text
+------------------------------------------------------------------------------+
|                            CLIENTS & INTERFACES                              |
|  [easier CLI (TS/Effect)]  [easier-mcp (TS/Effect)]  [Web UI (SolidStart)]   |
+-------------+------------------------+--------------------------+------------+
              | HTTPS + OAuth 2.1      | HTTPS (OAuth + agent)    | HTTPS (Cookie)
              v                        v                          v
+------------------------------------------------------------------------------+
|                       CONTROL PLANE (TypeScript + Effect)                    |
|  - Control API & Auth Broker (OIDC/Magic Link + WorkOS/Jackson SSO/SCIM)     |
|  - ACL Graph & Approval State Machine     - Build & Release Orchestrator     |
|  - Data Plane SSE Broadcaster             - Postgres (Effect SQL / Drizzle)  |
+---------+--------------------------------------------------------+-----------+
          |                                                        ^
          | 1. Push Provisioning (AWS STS AssumeRole + ExternalId) | 2. Pull Sync
          |    CodeBuild, Lambda, ECS, S3, EFS, EventBridge        |    Outbound HTTPS SSE
          v                                                        |    (Routes, ACLs, Kills)
+------------------------------------------------------------------------------+
|                 DATA PLANE ENVIRONMENT (Hosted or BYOC AWS)                  |
|                                                                              |
|  +---------------------------+      +-------------------------------------+  |
|  | Go IAP + Wake + Proxy     |----->| Tier 1: S3 Static Prefix            |  |
|  | (ALB + ECS Fargate)       |----->| Tier 2: Lambda + Web Adapter + EFS  |  |
|  | - Auth & PSL Host Cookies |----->| Tier 3: Scale-to-Zero Fargate + EFS |  |
|  | - FIFO SQLite Queue       |      | Storage: EFS + S3 + Opt. Aurora 0ACU|  |
|  | - Webhook HMAC Verifier   |      | Secrets: KMS + Secrets Manager      |  |
|  | - Egress/Connector Proxy  |      | Builds: Ephemeral ARM64 CodeBuild   |  |
|  +---------------------------+      +-------------------------------------+  |
+------------------------------------------------------------------------------+
          ^
          | 3. Direct Zero-Knowledge Secret Writes (KMS Envelope / Data Plane Endpoint)
          +--- CLI & Browser (Varlock .env.schema + varlock scan)
```

---

## 2. Technology Stack & Component Ownership

| Component | Language / Framework | Responsibility | Deployment Target |
| --- | --- | --- | --- |
| **Data Plane Proxy (`easier-iap`)** | **Go 1.24+** | Regional IAP, PSL host-only cookies, SSE ACL sync, S3 static serving, Lambda invocation + SQLite FIFO queue, Fargate wake controller, webhook HMAC verification, egress/connector proxy, direct secret write endpoint. | ECS Fargate (ARM64) inside every Environment (`v0.1`) |
| **Control Plane API & Orchestrator** | **TypeScript + Effect** (`@effect/platform`, `@effect/sql`, `Effect.Schema`) | REST/RPC API, Auth Broker, STS AssumeRole AWS reconciler, SSE sync broadcaster, Approval state machine, audit log writer, spend meter. | AWS Lambda / ECS via **Alchemy.run** (`v0.1`) |
| **Web Dashboard & Auth UI** | **SolidJS + SolidStart** (TypeScript) | Home ("My Apps" / "Shared with Me"), drag-and-drop upload, Google-Doc Share Modal, Request Access UI, Approval screen, Logs/DB browser, Admin Console. | CloudFront / Lambda via **Alchemy.run** (`v0.1`) |
| **`easier` CLI** | **TypeScript + Effect** + **`@dmno/varlock`** (bundled standalone via Bun/SEA) | Zero-config `deploy`, `share`, `env` (Varlock + KMS envelope), `logs`, `rollback`, `db`, `eject`. | Homebrew / npm / GitHub Release binaries (`v0.1`) |
| **`easier-mcp` Server** | **TypeScript + Effect** (`@modelcontextprotocol/sdk`) | Streamable HTTP / stdio MCP server sharing exact Effect Schemas with CLI & Control Plane; enforces `actor_type=agent` & `ApprovalRequest` flows. | Remote HTTPS MCP + `npx @easier/mcp` (`v0.1`) |
| **Runtime Entrypoint Wrapper** | **Go** (tiny static binary baked into Lambda/Fargate images) | Wraps user process alongside AWS Lambda Web Adapter, fetches app secrets from Secrets Manager on boot, runs streaming `@sensitive` log redactor over stdout/stderr, manages SQLite S3 periodic backup side-task. | Inside every dynamic app container (`v0.1`) |
| **Platform IaC (Easier's Own Infra)** | **Alchemy.run (Effect)** | Provisions Control Plane, Hosted Data Plane Environments, Postgres, DNS, and staging stacks in pure TypeScript + Effect. | Easier's AWS accounts (`v0.1`) |
| **BYOC Customer Bootstrap** | **Terraform module + 1-Click CloudFormation** (+ optional Alchemy stack) | Auditable, versioned Data Plane bootstrap that customer platform teams deploy into their AWS accounts. | Customer AWS accounts (`v1.0`) |

---

## 3. Monorepo Layout

```text
easier/
├── apps/
│   ├── control-plane/          # Effect-TS HTTP/SSE server, AWS reconciler, Auth Broker
│   ├── web/                    # SolidStart dashboard, Share Modal, Auth/Request-Access UI
│   ├── cli/                    # Effect-TS CLI (`easier`) + Varlock integration
│   └── mcp/                    # Effect-TS MCP server (`easier-mcp`)
├── services/
│   ├── iap/                    # Go Data Plane binary (`easier-iap`: IAP + Wake + Egress/Connector Proxy)
│   └── runtime-shim/           # Go static wrapper binary (secret boot + log redactor + SQLite backup)
├── packages/
│   ├── schema/                 # Shared Effect Schemas (App, Release, ACL, Manifest, SSE events, MCP IO)
│   ├── varlock-bridge/         # `.env.schema` parser, `varlock scan` runner, KMS envelope crypto
│   ├── aws-reconciler/         # Effect-TS AWS SDK v3 wrappers (STS AssumeRole, Lambda, ECS, EFS, CodeBuild)
│   └── db/                     # Postgres schema (Drizzle / Effect SQL) + migrations
├── infra/
│   ├── alchemy/                # Alchemy.run (Effect) stacks for Control Plane + Hosted Data Planes
│   └── byoc/
│       ├── terraform/          # Customer-facing BYOC Terraform module
│       └── cloudformation/     # 1-Click BYOC CloudFormation template
└── docs/
    ├── 01..07-*.md             # Product & architecture overview docs
    └── rfc/                    # Technical RFC-000..004
```

---

## 4. Core State Machines

### 4.1 App Lifecycle
```text
[creating] --> [active] <--> [sleeping] (Tier 3 idle scale-to-zero)
                  |
                  +--> [budget_paused] (hard monthly spend cap hit)
                  +--> [quarantined]   (admin Kill Switch; IAP blocks immediately)
                  +--> [archived]      (90d stale auto-archive; DB/files in S3 Glacier; 1-click restore)
                  +--> [deleting] --> [deleted]
```

### 4.2 Build & Release Lifecycle
```text
Source Upload (S3 presigned PUT)
   |
   +--> (Static fast-path) --> [verifying_varlock_scan] --> [uploading_static] --> [live]
   |
   +--> (Dynamic path) ------> [queued] --> [building (CodeBuild ARM64)]
                                               |
                                               +--> [failed] (build logs streamed to CLI/MCP/UI)
                                               +--> [provisioning (Lambda/ECS/EFS/EventBridge)]
                                                       |
                                                       +--> [health_checking]
                                                               |
                                                               +--> [live] (atomic pointer swap; prior releases kept for rollback)
                                                               +--> [rolled_back]
```

### 4.3 Environment Lifecycle (BYOC & Hosted)
```text
[pending_bootstrap] --> [verifying_iam_and_tls] --> [healthy] <--> [degraded]
                                                       |
                                                       +--> [draining] --> [disconnected]
```

---

## 5. Explicit `v0.1` vs `v1.0` Build Matrix

Every feature in RFC-001 through RFC-004 is tagged `[v0.1]` or `[v1.0]` so Hosted MVP ships fast without rewriting a single boundary when BYOC lands.

| Capability | `v0.1` (Hosted MVP, Weeks 1–6) | `v1.0` (Teams & BYOC, Weeks 7–14) |
| --- | --- | --- |
| **Environments** | Easier-managed Hosted AWS Environment(s) via Alchemy.run | Customer BYOC AWS accounts via Terraform / CloudFormation + custom domains (`*.apps.acme.com`) |
| **Workspaces & Auth** | Personal Workspaces + Google/GitHub/Magic Link OIDC; host-only PSL cookies | Company Orgs + Okta/Entra/Google Workspace SAML/OIDC + SCIM 2.0 group sync (WorkOS / BoxyHQ Jackson) |
| **Sharing** | Restricted / Org / Public (policy-gated), User/Editor/Owner, Request Access | Group grants (`group:eng`), org-wide sharing guardrails, offboarding owner transfer |
| **Compute** | Tier 1 (`static` S3 <3s) + Tier 2 (`Lambda + Web Adapter + EFS`) | Tier 3 (`Scale-to-Zero Fargate + EFS`), `default_runtime="container"` (Mode B), `warm_schedule` |
| **Storage** | SQLite on `Lambda + EFS` (IAP FIFO queue + S3 periodic backups) + S3 files | Shared **Aurora Serverless v2 (0-ACU)** optional Postgres module per Environment |
| **Jobs & Webhooks** | Proxy-verified `[[webhooks]]` (HMAC-SHA256 / Slack) | `[[crons]]` via EventBridge Scheduler + Dashboard "Run Now" |
| **Secrets & Varlock** | `.env.schema`, `varlock scan`, KMS envelope direct write, runtime log redaction | Managed Connectors (HTTP API Proxy + Postgres RO Proxy) + approval workflow |
| **Network Egress** | Lite Proxy Egress (domain allowlist, no NAT Gateway) | Air-Gapped VPC-Only & Existing Corporate VPC presets |
| **Interfaces** | `easier` CLI, `easier-mcp` (w/ `ApprovalRequest`), SolidStart Dashboard + Drag-and-Drop | GitHub/GitLab auto-deploy + ACL-inherited PR Previews, Admin Console + Kill Switch + SIEM Audit Export |

---

## 6. Service Level Objectives & Invariants

1. **Auth-Before-Compute Invariant:** Zero unauthenticated HTTP requests may wake a sleeping Fargate task, invoke a Lambda function, or read an S3 static object (except explicitly declared, proxy-signature-verified `[[webhooks]]` or apps explicitly set to `public` where allowed by policy).
2. **Zero-Plaintext Control Plane Invariant:** Secret values marked `@sensitive` in `.env.schema` (or set via `easier env set --secret`) are never persisted in Control Plane Postgres, logs, or telemetry.
3. **Latency Targets:**
   - IAP auth + ACL check overhead (warm cache): **< 2 ms p95**.
   - Revocation / Admin Kill Switch propagation to all IAP replicas: **< 2 s p99**.
   - Static deploy (folder/HTML upload to live HTTPS): **< 3 s p95**.
   - Tier 2 Lambda cold start (with EFS mount): **< 1.2 s p95**.
   - Tier 3 Fargate cold wake (from 0 to healthy): **< 20 s p95** (with immediate SSE wake splash at **< 150 ms**).
