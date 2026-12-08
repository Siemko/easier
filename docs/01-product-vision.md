# 01 — Product Vision & Scope

## 1. The Shift: Big Software vs. Small Software

Cloud infrastructure today optimizes for **Big Software**—customer-facing SaaS products that must handle unpredictable viral traffic, 99.99% uptime SLAs, multi-region failover, and strict zero-downtime blue/green rollouts.

AI coding agents have unlocked an adjacent category with radically different physics: **Small Software**.

| Dimension | Big Software | Small Software |
| --- | --- | --- |
| **Audience** | Thousands to millions of external users | 1 to ~500 users (you, your squad, your company) |
| **Traffic shape** | Continuous, needs autoscaling | Bursty; idle 95% of the day |
| **Author** | Dedicated engineering team | Solo dev, AI agent, PM, analyst, ops lead |
| **Auth model** | Custom signup, billing, tenants | "Let Sarah and the Design team open this link" |
| **Lifespan** | Years of active maintenance | Hours (prototype) to years (team workflow tool) |
| **Cost tolerance** | $500–$50,000/mo is normal | Must approach $0/mo when idle |
| **Acceptable deploy time** | 5–15 min CI/CD pipeline | < 30 seconds |
| **Acceptable config** | Terraform, Helm, IAM, VPCs | Zero config by default |

When teams try to deploy Small Software on raw AWS today, they either:
1. **Give up** and leave the tool running on `localhost`, passing screenshots around Slack.
2. **Spend half a day** fighting IAM, Docker, ECR, ECS/Lambda, API Gateway, Cognito, CloudFront, and RDS—longer than the agent took to write the app.
3. **Create Shadow IT** by pasting company data into random consumer hosting tools outside corporate SSO, VPCs, and audit logs.

Easier resolves all three failure modes by wrapping AWS with a **Small Software Abstraction**: Google-Doc simplicity on the outside, enterprise-grade AWS governance and isolation on the inside.

---

## 2. Target Personas

### 2.1 The Agent-Assisted Builder (Solo or Team Dev)
- Uses Claude Code, OpenCode, Cursor, or Codex to build a quick tool in Python, Node, or Go.
- Wants the agent to deploy, inspect logs, fix a bug, redeploy, and hand back a private URL—all without touching the AWS console.

### 2.2 The Non-Technical Maker (PM, Designer, Ops, Analyst)
- Generates an interactive HTML prototype, Streamlit dashboard, or lightweight web app with an AI assistant.
- Does not know what a Dockerfile, IAM role, or DNS record is.
- Wants to drag-and-drop a folder or zip file, click **Share**, type colleagues' emails, and send the link in Slack.

### 2.3 The Team Collaborator (End User)
- Receives a link in Slack (`https://q3-sprint-board.apps.acme.com`).
- Clicks it, signs in transparently via existing Google Workspace / Okta SSO, and immediately uses the app—already knowing who they are.

### 2.4 The Platform / IT / Security Admin
- Wants to *encourage* internal Small Software without creating Shadow IT or surprise AWS bills.
- Wants everything running inside the company's **own AWS account (BYOC)**, gated by corporate SSO, with hard monthly spend caps, egress restrictions, controlled access to internal databases/APIs, an audit trail, and an emergency kill switch.

---

## 3. Core User Journeys

### Journey A: Agent-to-Colleague in 30 Seconds (CLI / MCP)
1. Developer asks their coding agent: *"Build a quick PR review turnaround tracker using GitHub webhooks and SQLite, deploy it to Easier, and share it with `@platform-team`."*
2. Agent writes the app and calls MCP tool `deploy_app(dir=".", name="pr-tracker")`.
3. Easier auto-detects the runtime, builds in an isolated sandbox, provisions an isolated SQLite-backed store, and returns `https://pr-tracker-7f2a.apps.acme.com` (default access: **Only the author**).
4. Agent requests `share_app(app="pr-tracker", grant="group:platform-team", role="user")`.
5. Because widening access affects security, Easier either applies it (if allowed by policy) or returns a 1-click confirmation link for the human.
6. Teammates open the link, pass SSO automatically, and use the app.

### Journey B: Drag-and-Drop Prototype Sharing (Web UI)
1. A PM exports a self-contained HTML/JS prototype (or folder of files) from an AI chat.
2. Opens the Easier dashboard, drops the folder onto **"New App"**.
3. Within 5 seconds, the prototype is live at a private HTTPS URL.
4. Clicks **Share**, selects **"Anyone at Acme Corp can use"**, copies the link, pastes into Slack.

### Journey C: Connecting Company Data Safely (BYOC Environment)
1. Platform Admin links Acme's `acme-internal-tools` AWS account via a 1-click CloudFormation stack.
2. Admin configures an Environment (`acme-internal`) inside a private VPC, enables Okta SSO, disables public sharing, sets a `$25/app/month` spend ceiling, and registers a read-only **Connector** named `analytics-warehouse`.
3. Any Acme employee deploying an app can request `connectors = ["analytics-warehouse"]` in `easier.toml` (auto-approved for read-only tier, or admin-approved for sensitive connectors).
4. The app queries the connector via a platform-injected local/proxy endpoint—never seeing raw database passwords.

---

## 4. v1 Workload Scope

Easier v1 supports four first-class workload primitives that cover ~95% of Small Software:

1. **Static Sites & Prototypes**
   - Single `.html` files, SPAs (React/Vite/Svelte/Vue), docs, interactive artifacts.
   - Served via private S3 + CloudFront behind the Identity-Aware Proxy.
2. **Full-Stack Web Apps**
   - Node.js (Express, Fastify, Next.js, Hono, Remix), Python (FastAPI, Flask, Streamlit, Gradio), Go, or arbitrary `Dockerfile`.
   - Automatic HTTPS, custom/generated subdomains, scale-to-zero compute, optional WebSocket support.
3. **Built-in Database & File Storage**
   - Zero-config per-app SQLite database with durable S3 replication & point-in-time snapshots.
   - Optional shared Postgres database tier (auto-provisioned logical DB per app) for teams needing Postgres.
   - Per-app private file/blob storage backed by S3.
   - Built-in encrypted environment variables / secrets.
4. **Cron Jobs & Webhooks**
   - Scheduled tasks (standard cron expressions with timezone) running against the app runtime.
   - Explicit public/HMAC-verified webhook paths (e.g., `/webhooks/github`, `/webhooks/slack`) exempted from human SSO login while keeping the UI private.

---

## 5. Explicit Non-Goals (v1)

To preserve radical simplicity, Easier v1 explicitly does **not** try to be:

- **A Big Software / high-scale SaaS PaaS**: No multi-region active-active replication, custom Kubernetes operators, bare-metal GPU training clusters, or 100k RPS SLA guarantees. (If a Small Software tool grows into Big Software, Easier offers an **eject** path to standard AWS CDK/Terraform + Docker.)
- **A full low-code / visual drag-and-drop app builder**: Users and agents bring code (or HTML artifacts). Easier is the *runtime, deployment, auth, and sharing cloud*, not an IDE.
- **A multi-cloud abstraction**: v1 targets **AWS exclusively** so it can deeply leverage AWS primitives (CloudFront, Lambda, Fargate, S3, EventBridge, IAM ABAC, VPC Lattice / PrivateLink, KMS) without lowest-common-denominator compromises.
- **An arbitrary shell / SSH box**: Apps are immutable releases with structured logs and ephemeral debug exec (if enabled by policy), not long-lived pet EC2 servers.
