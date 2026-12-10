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
