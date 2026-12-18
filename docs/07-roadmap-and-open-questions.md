# 07 — Roadmap, Trade-offs & Open Questions

## 0. Current Plan (December 2026)

Tracked as GitHub [milestones](https://github.com/Siemko/easier/milestones) and issues. Audience for the next two
months: agent-using builders and non-technical makers on the hosted service. Sign-up stays open, with guardrails;
payments come before the announcement.

1. **[Pre-announce: safe, measured, paid](https://github.com/Siemko/easier/milestone/1):** per-account quotas as plan
   limits (#3), public-sharing guardrails and abuse reporting (#4), AWS cost guardrails (#5), Public Suffix List
   submission (#6), billing with Polar (#7), activation funnel metrics (#8), small fixes (#9).
2. **[Core journey: builders and makers](https://github.com/Siemko/easier/milestone/2):** Google sign-in (#10), a
   nightly agent evaluation through MCP (#11), scheduled crons (#12), GitHub deploys and PR previews in production
   (#13), templates and first-run (#14), a maker-friendly dashboard (#15).
3. **[Later: companies](https://github.com/Siemko/easier/milestone/3):** own AWS account, SSO, custom domains and
   spend caps (#16); Postgres tier, connectors and eject (#17).

**Done so far (vs. the original phases below):** static, serverless (Lambda) and container (ECS Fargate + EFS,
SQLite, sleep and wake) runtimes; the IAP with Google-Doc sharing and proxy-verified webhooks; the CLI and MCP server
on npm; agent tokens with human approval; secrets by humans only; per-environment data-plane tokens; the audit log
and kill switch; CI deploys and alarms; Google sign-in ([operations](operations/google-sign-in.md)); scheduled crons
(on in production since 2026-12-18, [operations](operations/crons.md)); GitHub push deploys and PR previews
([operations](operations/github-app.md)). Not yet: SSO (SAML/OIDC for companies), custom domains, spend caps,
Postgres, eject, Terraform for BYOC.

## 1. Phased Delivery Plan (original specification)

### Phase 0 — Core Engine & Hosted MVP (`v0.1`, Weeks 1–6)
*Goal: Prove the "30-second deploy & Google-Doc share" magic on Hosted AWS.*
- Control Plane API + Auth Broker (Google OAuth + Magic Link).
- Single Hosted AWS Environment (`easierapps.dev` PSL-separated wildcard domain).
- Identity-Aware Proxy (IAP) with host-only cookies, ACL enforcement, and `X-Easier-User-*` header injection.
- Tier 1 (`static`: S3 + CloudFront) and Tier 2 (`serverless`: Lambda + Lambda Web Adapter) runtimes.
- Built-in SQLite (S3 snapshot sync) + S3 file prefix + encrypted env vars.
- `easier` CLI (`login`, `deploy`, `share`, `env`, `logs`, `rollback`).
- `easier-mcp` server (`deploy_app`, `get_app_logs`, `share_app` with human approval link).
- Minimal Web Dashboard with drag-and-drop upload and the Google-Doc Share Modal.

### Phase 1 — Teams, Stateful Apps & BYOC (`v1.0`, Weeks 7–14)
*Goal: Unlock real company adoption inside customers' own AWS accounts.*
- **BYOC Environment Bootstrap** (CloudFormation + Terraform) with least-privilege cross-account role and custom domain (`*.apps.acme.com`).
- Tier 3 (`container`: Scale-to-Zero ECS Fargate + EFS Access Point) for WebSockets, Streamlit/Gradio, and heavier SQLite apps.
- EventBridge Scheduler (`[[crons]]`) and proxy-verified `[[webhooks]]`.
- Enterprise SSO (Okta / Entra ID / Google Workspace OIDC & SAML) + SCIM group sync.
- GitHub integration (auto-deploy on push + ACL-inherited PR preview links).
- Optional Managed Postgres tier (Aurora Serverless v2 min 0 ACU).
- Hard monthly spend guardrails, immutable audit log, and Admin Kill Switch.

### Phase 2 — Deep Company Customization & Scale (`v1.5`, Weeks 15–22)
*Goal: Make internal Small Software extraordinarily powerful without sacrificing security.*
- **Managed Connectors** (HTTP API Proxy + Postgres Read-Only Proxy + Snowflake/S3 Connectors with per-app audit logs and instant revocation).
- Multi-Environment trust zones per Org (`sandbox`, `internal`, `finance`) with declarative egress allowlists.
- Approval workflows for sensitive Connectors and agent share escalations (Slack + Web notifications).
- Provenance Trust Bar & build-time secret/CVE scanning.
- **`easier eject`** (export any app to standalone AWS CDK/Terraform + Dockerfile when Small Software graduates into Big Software).

---

## 2. Key Architectural Trade-offs

### Trade-off A: AWS Lambda vs. ECS Fargate vs. Custom EC2 Firecracker Pool
- **Decision:** Use **Lambda (Tier 2)** for standard HTTP/SSR/webhooks/cron and **ECS Fargate (Tier 3)** for stateful/WebSocket containers in BYOC; optionally run a **warm Firecracker/EC2 pool** in Hosted mode later if sub-2s container wake times become critical.
- **Why:** In BYOC mode, customers trust managed AWS primitives (Lambda + Fargate) far more than running a custom hypervisor daemon on bare-metal EC2 instances—and Lambda + Fargate avoid paying for idle bare-metal hosts (~$1,500+/mo per `metal` instance).
- **Accepted downside:** Cold-waking a sleeping Tier 3 Fargate container takes ~8–20 seconds (mitigated by a friendly wake splash page and keeping Tier 2 Lambda as the fast default).

### Trade-off B: SQLite-First vs. Postgres-First
- **Decision:** **SQLite-first** (backed by S3/Litestream or EFS), with **Aurora Serverless v2 (0 ACU)** as an opt-in Postgres tier.
- **Why:** AI agents write working SQLite apps effortlessly with zero migrations/connection-pool issues, and SQLite scales to zero cleanly per app. Postgres is offered for teams whose frameworks or existing code expect `DATABASE_URL`.
- **Accepted downside:** Serverless (Tier 2) SQLite apps must cap concurrency at 1 active instance per app to guarantee single-writer consistency—which is totally fine for Small Software (1–50 users), and apps needing higher concurrency can switch to Postgres.

### Trade-off C: Hosted Control Plane vs. Fully Self-Hosted Control Plane
- **Decision:** Start with a **Hosted Control Plane + BYOC Data Plane** (same proven model as Tailscale, Databricks, Dagster Cloud, and Airplane/Retool Hybrid).
- **Why:** Dramatic reduction in operational burden for customers—they get instant UI/CLI/MCP/Auth updates while all code, traffic, secrets, and data remain inside their own AWS account. Offer a fully self-hosted Control Plane container later only for air-gapped enterprise demand.

---

## 3. Success Metrics

| Category | Target Metric |
| --- | --- |
| **Time to First Shared URL** | < 30 seconds from `easier deploy` or folder drop to a live, private HTTPS link. |
| **Agent First-Try Success Rate** | > 90% of agent-generated apps deploy cleanly without manual `easier.toml` debugging. |
| **Idle Cost Efficiency** | < $0.10/month incremental AWS cost per idle app. |
| **BYOC Onboarding Time** | < 10 minutes from clicking "Connect AWS Account" to first live internal app. |
| **Security Posture** | 0 cross-app data leaks; 100% of unauthorized requests blocked at IAP before compute wakes. |

---

## 4. Open Questions to Validate Next

1. **Hosted App Domain & PSL Registration:** Decided: `easier.sh` for the control plane and dashboard, apps at `<slug>.easierapps.online` ([App domain](operations/app-domain.md)); `easierapps.online` still has to be submitted to the Mozilla Public Suffix List (#6).
2. **IAP Architecture for Static Sites in BYOC:** Should static sites route through the same ECS-based Identity & Wake Proxy (simpler single-stack architecture, slight extra hop) or directly via CloudFront + Lambda@Edge (faster global edge, slightly more complex BYOC deployment)?
3. **Warm Wake Latency for Streamlit/Gradio Apps:** Many non-technical and data-team tools are built in Streamlit/Gradio (which require WebSockets → Tier 3 Fargate). Is a 10–15s wake screen acceptable in BYOC, or should we support an optional "keep 1 small shared warm standby task" setting per Environment?
4. **In-App Data Permissions vs. App-Level Permissions:** Google-Doc sharing solves *who can open the app* (and passes `X-Easier-User-Role`). Should Easier's optional SDK also offer tiny helpers for common patterns (e.g., row-level `created_by == user.email` filters or built-in "Admin only" route guards)?
5. **Pricing Model:** Seat-based (like Google Workspace / Notion — e.g., $X/builder/mo, free or cheap viewers) vs. Environment-based for BYOC + usage pass-through for Hosted? Seat-based + generous viewer limits aligns best with "share freely like a Google Doc."
6. **App Lifecycle & Ownership Continuity:** When an employee leaves a company (SCIM deprovision), what is the exact default workflow for orphaned apps that a team still relies on? (Proposed default: auto-assign to the employee's manager or designated Team Owner group, never auto-delete active apps.)
