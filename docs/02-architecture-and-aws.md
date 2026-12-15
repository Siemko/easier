# 02 — Architecture & AWS Mapping

## 1. Architectural Overview: Control Plane vs. Data Plane

Easier separates **management & identity coordination (Control Plane)** from **code execution & data residency (Data Plane)**. This single architectural boundary makes **Hosted** and **BYOC (Bring Your Own Cloud)** work identically.

```text
                         +---------------------------------------------------+
                         |              EASIER CONTROL PLANE                 |
                         |  (Managed by Easier; optional self-hosted later)  |
                         |                                                   |
                         |  - CLI / MCP / Web API    - Auth Broker (OIDC/SAML)|
                         |  - Sharing & ACL Graph    - Policy & Quota Engine |
                         |  - Release Orchestrator   - Audit Log & Billing   |
                         +-------------------------+-------------------------+
                                                   |
                    Signed Control Channel (HTTPS + Short-Lived STS AssumeRole)
                                                   |
          +----------------------------------------+----------------------------------------+
          |                                                                                 |
          v                                                                                 v
+-------------------------------------------+     +-------------------------------------------+
|      DATA PLANE: EASIER CLOUD (HOSTED)    |     |     DATA PLANE: CUSTOMER AWS (BYOC)       |
|      (Easier-owned AWS Account / Pool)    |     |     (Customer-owned AWS Account / VPC)    |
|                                           |     |                                           |
|  - Edge / Identity-Aware Proxy (IAP)      |     |  - Edge / Identity-Aware Proxy (IAP)      |
|  - Static Hosting (S3 + CloudFront)       |     |  - Static Hosting (S3 + CloudFront)       |
|  - Serverless Compute (Lambda)            |     |  - Serverless Compute (Lambda)            |
|  - Container Compute (ECS Fargate 0->N)   |     |  - Container Compute (ECS Fargate 0->N)   |
|  - Ephemeral Build Sandbox (CodeBuild)    |     |  - Ephemeral Build Sandbox (CodeBuild)    |
|  - Storage (S3 + SQLite/Litestream / EFS) |     |  - Storage (S3 + SQLite/Litestream / EFS) |
|  - Scheduler (EventBridge Scheduler)      |     |  - Scheduler (EventBridge Scheduler)      |
|  - Secrets (Secrets Manager + KMS)        |     |  - Secrets + Private VPC + Connectors     |
+-------------------------------------------+     +-------------------------------------------+
```

### Key Property: Data Never Leaves the Data Plane
In BYOC mode, **HTTP request bodies, database contents, uploaded files, application secrets, and container images stay inside the customer's AWS account**. The Control Plane only holds metadata (app IDs, release digests, sharing ACLs, audit events, and non-secret build status) and short-lived IAM STS credentials obtained via a customer-granted cross-account role.

---

## 2. AWS Primitive Mapping

Every Small Software feature maps onto battle-tested, serverless or scale-to-zero AWS services so idle overhead approaches zero.

| Easier Concept | AWS Primitive(s) | Why This Primitive |
| --- | --- | --- |
| **DNS & Wildcard TLS** | Route 53 + ACM (`*.apps.<domain>`) | Automated cert issuance and renewal across arbitrary app subdomains. |
| **Edge & Identity Gate** | CloudFront + Lighter-weight **Easier Edge Gateway** (ALB + ECS Fargate Rust/Go proxy, or CloudFront + Lambda@Edge for static) | Enforces auth/ACL, buffers wake-up requests, injects signed identity headers, terminates TLS. |
| **Static Sites & Artifacts** | S3 (private bucket, prefix per app/release) + CloudFront OAC + Auth Function | Pennies/month, instant global cache, zero cold start, private by default. |
| **HTTP Web Apps & Webhooks (Default)** | **AWS Lambda** (Container Image or Zip + **Lambda Web Adapter**) | True $0 idle cost, native Firecracker microVM isolation per app, sub-second scale-up, 15-min timeout, response streaming. |
| **Stateful / WebSocket / Heavy Apps** | **ECS Fargate** (scale-to-zero via Wake Proxy) + EFS Access Point / S3 sync | Supports WebSockets, Streamlit/Gradio persistent connections, long-running background threads, and heavier binaries without Lambda limits. |
| **Built-in SQL Database** | **SQLite** on ephemeral disk synced continuously via **Litestream → S3** (or EFS Access Point for Fargate); optional **Aurora Serverless v2 (Postgres)** shared cluster | SQLite + S3 costs pennies, backs up continuously, and scales to zero. Optional Aurora v2 (scales to 0 ACU!) serves apps needing full Postgres. |
| **Built-in File Storage** | S3 bucket per Environment with strict per-app prefix (`apps/<app-id>/files/*`) + IAM ABAC | Unlimited durability, zero per-app bucket limit issues (AWS caps buckets at 100–1,000 per account). |
| **Secrets & Env Vars** | AWS Secrets Manager / SSM Parameter Store encrypted with Environment KMS key | Per-app encryption context & IAM tag isolation; never stored in plaintext in the Control Plane. |
| **Cron Jobs** | **AWS EventBridge Scheduler** | Native cron with timezone support, $0 idle cost, millions of schedules per account, built-in retry/DLQ. |
| **Build Pipeline** | **AWS CodeBuild** (ephemeral ARM64/x86 containers) → **Amazon ECR** (shared repo or per-app repo with lifecycle pruning) | No persistent build servers, isolated per build, fast layer caching in S3/ECR, native VPC support in BYOC. |
| **Logs & Metrics** | CloudWatch Logs (per-app log group with 14–30 day retention) + CloudWatch Metrics | Native streaming to CLI/Dashboard/MCP via `FilterLogEvents` / Live Tail. |
| **Network Egress & Connectors** | Private VPC subnets + **Easier Connector Proxy** (Envoy/Rust) + AWS Network Firewall / VPC Endpoints | Controls outbound internet access and brokers internal DB/API credentials safely. |

---

## 3. Compute Execution Modes (Hidden Behind One Abstraction)

Users should never have to choose between Lambda and ECS unless they want to. Easier selects the optimal runtime tier automatically at build time (overridable in `easier.toml`):

### Tier 1: `static` (S3 + CloudFront)
- **Auto-selected when:** Pure HTML/CSS/JS, Vite/CRA/Astro static build, or single-file artifact.
- **Cold start:** ~0 ms.
- **Idle cost:** ~$0.00/mo.

### Tier 2: `serverless` (AWS Lambda + Lambda Web Adapter) — *Default for web apps*
- **Auto-selected when:** Standard HTTP/SSR web apps (Express, Fastify, Hono, Next.js, FastAPI, Flask, Go `net/http`) and webhook/cron handlers without persistent WebSockets.
- **How it works:** The user's standard HTTP server listens on `$PORT` (default `8080`). Easier packages AWS Lambda Web Adapter into the image/bundle so the user writes normal web code with zero Lambda-specific SDKs.
- **Database attachment (SQLite):** On cold start, a lightweight init wrapper restores the latest SQLite snapshot from `s3://<env-bucket>/apps/<app-id>/db/` (via Litestream/LiteFS-style sync) to `/tmp/easier.db` and flushes WAL frames back to S3 on write/shutdown (with single-writer concurrency = 1 enforced for SQLite-backed serverless apps, or routed to Tier 3 when multi-writer/heavy SQLite is detected).
- **Cold start:** 250 ms – 1.2 s.
- **Idle cost:** $0.00/mo.

### Tier 3: `container` (Scale-to-Zero ECS Fargate)
- **Auto-selected when:** App uses WebSockets (e.g., Streamlit, Gradio, Socket.IO, live collaboration), needs >15-min request duration, uses heavy SQLite write workloads, or declares `runtime = "container"`.
- **How it works:** Runs as a single-task ECS Fargate service (0.25–2 vCPU) with a dedicated **EFS Access Point** mounted at `/data` (enforcing POSIX UID/GID isolation per app so no two apps can read each other's files) and optional S3 snapshot backups.
- **Scale-to-Zero Lifecycle:**
  1. App is asleep (`desiredCount = 0`).
  2. User visits `https://my-tool.apps.acme.com`.
  3. **Easier Identity & Wake Proxy** authenticates the user and verifies ACL *first* (unauthorized traffic can never wake an app or burn compute!).
  4. Proxy sees app is asleep, calls `ecs:UpdateService(desiredCount=1)` (or uses a warm Fargate/EC2 microVM pool in Hosted mode for faster starts).
  5. For browser requests (`Accept: text/html`), proxy returns a lightweight auto-refreshing "Waking up `my-tool`..." splash page (or holds the TCP/HTTP request for up to 25s for API/webhook calls) until the task passes `/healthz` (typically 8–20s on Fargate, 1–3s with Hosted warm pool).
  6. Proxy streams traffic to the running task and resets the idle timer.
  7. After `idle_timeout` (default **15 minutes** with no HTTP/WS/cron traffic), the Control Plane/Proxy scales `desiredCount` back to `0`.

---

## 4. Storage Architecture

### 4.1 Built-in SQLite (`EASIER_DB_PATH`)
- Every app that requests `database = "sqlite"` (or creates a DB via SDK) gets an automatic, persistent SQLite database at `/data/app.db` (path exposed via `EASIER_DB_PATH`).
- **Durability:**
  - On `container` runtime: Stored on the app's isolated EFS Access Point + continuous Litestream WAL replication to S3 (`s3://<env>/apps/<app-id>/db-backups/`) for instant point-in-time recovery and download.
  - On `serverless` runtime: Concurrency capped at 1 active instance per app to prevent split-brain writes; startup restores from S3, WAL checkpoint flushes synchronously/periodically to S3 before freeze.
- **Why SQLite first:** Zero idle cost, zero cold-start connection pool issues, trivially inspectable in the Web Dashboard, and trivially downloadable as a single `.db` file.

### 4.2 Built-in Postgres (`DATABASE_URL`) — *Opt-in*
- For environments that enable Postgres, the Environment bootstrap provisions a single shared **Aurora Serverless v2 (PostgreSQL)** cluster configured with **min capacity = 0 ACU** (scales completely to zero when all apps in the Environment are idle!).
- Each app opting into `database = "postgres"` receives:
  - Its own logical PostgreSQL database (`app_<shortid>`) and dedicated role with permissions restricted strictly to that database.
  - Automatic `DATABASE_URL` injected via Secrets Manager.

### 4.3 Built-in File Storage (`EASIER_FILES_*`)
- Backed by a single Environment S3 bucket with server-side KMS encryption.
- Each app's IAM role is scoped via ABAC to `s3://<env-bucket>/apps/${aws:PrincipalTag/easier-app-id}/files/*`.
- Accessible via standard AWS SDK, Easier's tiny helper SDK (`easier.files.put/get/signedUrl`), or mounted path on `container` runtime.

---

## 5. Build & Release Pipeline

```text
Source (CLI / MCP / Git / Zip)
        |
        v
[1] Upload source archive to private S3 staging prefix (presigned URL)
        |
        v
[2] Control Plane triggers ephemeral CodeBuild job inside Environment
        |  - Zero access to production secrets or other apps
        |  - Auto-detects framework / Dockerfile (Railpack / Nixpacks / Buildpacks)
        |  - Injects Lambda Web Adapter if Tier 2 (serverless)
        v
[3] Artifact published:
        |  - Static: uploaded to s3://<env-bucket>/apps/<app-id>/releases/<rel-id>/
        |  - Serverless/Container: image pushed to ECR (<env-ecr>:<app-id>-<rel-id>)
        v
[4] Immutable Release activated:
        |  - Lambda alias / ECS task definition / CloudFront origin map updated atomically
        |  - EventBridge Scheduler schedules synced from easier.toml (per cron, its time zone; they send to an SQS
        |    queue the control plane reads: it wakes the app if needed and sends the signed request; see
        |    docs/operations/crons.md)
        |  - Previous releases retained (last N=10) for 1-click rollback
        v
[5] Live HTTPS URL returned (< 30s typical for static/warm builds)
```

---

## 6. Unit Economics & Cost Profile

A core promise of Easier is making 100 Small Software apps dramatically cheaper than 100 traditional AWS deployments.

### Baseline Environment Overhead (Shared across *all* apps in an Environment)
| Component | Estimated Monthly Cost (BYOC) | Notes |
| --- | --- | --- |
| Identity & Wake Proxy (2x small Fargate tasks or ALB + Fargate) | ~$25–$45/mo | Amortized across 100+ apps (~$0.30/app). Can drop to ~$10/mo in single-AZ dev environments. |
| VPC NAT Gateway *(only if private-subnet egress to internet is needed)* | ~$32/mo *(or ~$5/mo via fck-nat / NAT instance option)* | Optional; avoided completely for public-subnet-no-ingress Lambda or VPC-endpoint-only environments. |
| Route 53 Hosted Zone + KMS Key | ~$1.50/mo | Fixed per Environment. |
| Aurora Serverless v2 (min 0 ACU, if enabled) | ~$0 idle + ~$0.12/ACU-hr active | Only billed when apps actually query Postgres. |

### Incremental Cost per Idle App
- **Static app:** ~$0.01/mo (S3 storage).
- **Serverless app (Lambda + SQLite-on-S3):** ~$0.02/mo (ECR image storage + S3 DB snapshots).
- **Scale-to-zero Container app (Fargate + EFS):** ~$0.05/mo (ECR image + EFS GB-month).

**Result:** A 50-person company running **150 Small Software tools** pays roughly **$50–$120/month total on AWS** instead of $2,000–$5,000/month in idle RDS/ECS/ALB sprawl.
