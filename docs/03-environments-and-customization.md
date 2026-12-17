# 03 — Environments & Company Customization

Every company has different compliance rules, network topologies, identity providers, and internal data sources. A platform for Small Software fails in the enterprise if it forces everyone into one rigid sandbox—or if customizing it requires hiring a DevOps team.

Easier solves this with **Environments** and **Managed Connectors**.

---

## 1. What Is an Environment?

An **Environment** is a named, isolated AWS deployment target with its own:
- **Ownership mode:** Hosted (Easier Cloud) or BYOC (Customer AWS Account).
- **AWS Region & Network:** e.g., `us-east-1` or `eu-central-1` (GDPR data residency), optional customer VPC/subnets.
- **Custom Domain:** e.g., `*.apps.acme.com` (instead of `*.easier.app`).
- **Identity Provider (IdP):** Google Workspace, Okta, Microsoft Entra ID, or generic OIDC/SAML.
- **Available Connectors:** Pre-approved data sources and APIs reachable from apps in this Environment.
- **Policy Guardrails:** Sharing boundaries, egress rules, spend limits, runtime limits, and approval workflows.

A company can create multiple Environments to separate trust zones:

| Environment | AWS Account | Sharing Policy | Egress Policy | Connectors |
| --- | --- | --- | --- | --- |
| `acme-sandbox` | `1111-1111-1111` | Org-wide or Public (with approval) | Allow public internet (deny private RFC1918) | None |
| `acme-internal` | `2222-2222-2222` | Org-only (no public links) | Allowlisted domains + internal VPC | `analytics-ro`, `slack-bot`, `linear-api` |
| `acme-finance` | `3333-3333-3333` | Named individuals & Finance group only | Deny all external internet | `erp-readonly`, `snowflake-fin` |

Users simply deploy to their default Environment (`easier deploy`) or target a specific one (`easier deploy --env acme-finance`).

---

## 2. BYOC Onboarding Flow (5-Minute Setup)

Connecting a company's AWS account must be auditable, repeatable, and least-privilege.

### Step 1: Bootstrap Stack (CloudFormation / Terraform / CDK)
Easier provides an open-source, auditable **Environment Bootstrap Template** (available as CloudFormation 1-Click Launch, Terraform module, and AWS CDK construct). Deploying it inside the customer's AWS account provisions:
1. **Cross-Account Execution Role (`EasierControlPlaneRole`)**:
   - Trust policy restricted strictly to Easier's Control Plane AWS principal **plus** a unique `sts:ExternalId` per Environment.
   - Permissions scoped strictly to resources tagged `easier:env=<env-id>` and the Environment's dedicated S3 bucket, ECR prefix, KMS key, ECS cluster, and Lambda prefix (`easier-<env-id>-*`).
   - **Explicitly denied** from touching non-Easier buckets, IAM admin roles, billing settings, or unrelated VPC resources.
2. **Data Plane Core**:
   - Environment KMS key, S3 bucket, ECR repository, ECS Cluster, CloudWatch Log prefix.
   - Easier Identity & Wake Proxy (ALB + Fargate service) + ACM wildcard cert validation records.
   - Optional: VPC peering / Transit Gateway attachment / PrivateLink endpoints to existing corporate networks.

### Step 2: Handshake & Health Verification
- The stack outputs `RoleArn`, `EnvironmentEndpoint`, and `BootstrapVersion`.
- Admin pastes (or auto-registers via CloudFormation Custom Resource callback) the outputs into Easier.
- Easier runs an automated pre-flight check: verifies STS assume-role, DNS/TLS, IAM boundary enforcement, and deploys a smoke-test `hello-world` app.

### Step 3: Declarative Upgrades
- Data Plane updates (e.g., new Identity Proxy version) are shipped as versioned Terraform/CloudFormation template releases with clear changelogs. Admins choose automatic minor security patches or manual PR-based upgrades.

---

## 3. Managed Connectors (Safe Access to Company Data)

> **Status: coming soon on the hosted cloud.** The control plane refuses connectors where `NODE_ENV=production` unless
> `EASIER_CONNECTORS=true` (`connectorsAvailable()` in `apps/control-plane/src/routes/connectors.ts`); the dashboard
> shows "coming soon" and `list_connectors` answers `available: false`. Before they're turned on, apps need their own
> access instead of one environment-wide caller secret ([#84](https://github.com/Siemko/easier/issues/84)).

The #1 thing that makes internal Small Software genuinely useful is connecting to real company data: a Postgres read replica, Snowflake, BigQuery, Salesforce, Jira, Linear, Slack, or an internal microservice.

The #1 security mistake is handing employees or AI agents raw API keys or database admin passwords to paste into `.env` files.

### How Connectors Work
An Admin defines a **Connector** once at the Environment level:

```yaml
# Example Environment Connector Definition (managed via UI or Terraform)
connector:
  name: analytics-warehouse
  type: postgres-proxy # or http-proxy | s3-prefix | snowflake | custom-secret
  target:
    host: analytics-ro.internal.acme.vpc
    port: 5432
    database: warehouse
  auth:
    secret_arn: arn:aws:secretsmanager:us-east-1:222222222222:secret/easier/analytics-ro
  policy:
    approval: auto # auto | admin-required | group:data-team
    allowed_operations: read-only
    rate_limit: 60_queries_per_min
    audit_log: metadata # none | metadata | full-query
```

An App declares that it wants to use the Connector in `easier.toml`:

```toml
[connectors]
analytics = { use = "analytics-warehouse", reason = "Weekly sprint metrics dashboard" }
```

### Runtime Enforcement (Zero Raw Credentials in App Code)
Instead of injecting raw master credentials into the app container:
1. Easier injects a **local/internal Connector Proxy URL** and a **short-lived, app-bound token** (e.g., `EASIER_CONNECTOR_ANALYTICS_URL=postgres://app_7f2a:<short-lived-token>@connector-proxy.easier.internal:5432/warehouse` or `EASIER_CONNECTOR_SLACK_URL=http://connector-proxy.easier.internal/slack`).
2. Every request flows through the **Easier Connector Proxy** inside the Environment VPC, which:
   - Authenticates the calling app's identity.
   - Injects the real upstream credential (fetched from Secrets Manager) *only* on the outbound hop to the verified target host.
   - Enforces path/method allowlists (e.g., `POST /api/chat.postMessage` only, no `admin.*` Slack methods) or read-only SQL mode.
   - Logs every call with `app_id`, `acting_user_email` (forwarded from the IAP session!), timestamp, and status.
   - Supports **instant revocation** per app without rotating the underlying company credential!

---

## 4. Organization Policy Guardrails

Every Environment enforces a declarative **Policy Profile** evaluated on deploy, share, and runtime:

```yaml
policy:
  sharing:
    allow_public_links: false               # Block "Anyone with the link"
    allow_external_domains: []              # Or allow specific partner domains e.g. ["agency.com"]
    default_visibility: private             # private | org
    require_human_approval_for_agent_share: true
  compute:
    max_memory_mb: 2048
    max_vcpu: 1.0
    default_idle_timeout_minutes: 15
    max_apps_per_user: 25
    stale_app_archive_days: 90              # Auto-archive apps unused for 90 days
  network:
    egress_mode: allowlist                  # open | allowlist | deny-all
    egress_allowlist:
      - "api.github.com"
      - "api.openai.com"
      - "registry.npmjs.org"                # Build-time only by default
    block_rfc1918_except_connectors: true
  budget:
    per_app_soft_limit_usd: 5
    per_app_hard_limit_usd: 25              # Auto-sleep app + alert owner & admin
    environment_monthly_cap_usd: 500
  trust_ui:
    show_provenance_banner: true            # Shows "Internal App by Jane Doe" banner
```

### Why This Matters
With Environments, Connectors, and Policy Guardrails in place, IT and Security can say **"Yes"** to every team building Small Software with AI agents—because the guardrails are enforced structurally by AWS and the platform proxy rather than by trusting every employee's code.
