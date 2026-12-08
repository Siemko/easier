# RFC-003: Varlock Secrets, Zero-Knowledge KMS & Managed Connectors

- **Status:** Proposed
- **Depends On:** [RFC-000](RFC-000-system-architecture.md), [RFC-001](RFC-001-data-plane-and-byoc.md), [RFC-002](RFC-002-iap-auth-and-sharing.md)

---

## 1. Security Goal: AI-Safe & Zero-Knowledge Configuration

When AI agents and non-technical colleagues build Small Software, secrets fail in three predictable ways:
1. Agents read `.env` files into their context window or accidentally print keys in logs/responses.
2. Users hardcode API keys in source files and deploy them to git/S3.
3. Teams share raw database admin passwords across 20 tiny apps—making rotation and auditing impossible.

Easier solves all three by combining **Varlock (`@env-spec` / `.env.schema`)**, **Zero-Knowledge Direct-to-Data-Plane KMS Envelope Writes**, **Runtime Redaction**, and **Managed Connectors**.

---

## 2. First-Class Varlock (`.env.schema`) Integration `[v0.1]`

Apps can include a committed `.env.schema` file (following the open `@env-spec` / Varlock specification). Easier natively parses and enforces it across CLI, MCP, Build, and Runtime:

```dotenv
# .env.schema — Safe to commit & safe for AI coding agents to read!
# @defaultSensitive=true
# @defaultRequired=true
# ---

# @type=string @sensitive=false @buildArg=true
# Public label displayed in the UI header
APP_TITLE="Sprint Turnaround Tracker"

# @type=string @sensitive=true
# Webhook HMAC secret from GitHub repo settings
GITHUB_WEBHOOK_SECRET=

# @type=string @sensitive=true @required=false
# Optional OpenAI API key for weekly PR summaries
OPENAI_API_KEY=

# @connector=analytics-warehouse @sensitive=false
# Auto-injected by Easier Connector Proxy (never needs manual value)
ANALYTICS_DB_URL=
```

### Easier-Specific Varlock Behavior
1. **AI Agent Visibility:** `easier-mcp` exposes `read_env_schema(app)` returning variable names, types, descriptions, sensitivity flags, and whether a value is *currently set* (`is_set: true/false`)—**never** returning any `@sensitive` value.
2. **Pre-Flight Schema Validation:** Before activating a release, Easier validates that all `@required=true` variables are either set in the Environment's Secrets Manager or fulfilled by an approved Connector. Missing required variables fail cleanly with an actionable prompt (`easier env set GITHUB_WEBHOOK_SECRET`) rather than crashing at runtime.
3. **Zero Build-Time Secret Exposure:** Only variables explicitly annotated `@sensitive=false @buildArg=true` are passed to CodeBuild. All `@sensitive=true` variables exist *only* at runtime inside the isolated app container.

---

## 3. Proactive Leak Scanning (`varlock scan`) `[v0.1]`

Leak scanning runs at **two mandatory gates**:
1. **Client Gate (`easier` CLI / Dashboard Upload):** Before archiving and uploading `source.tar.zst`, the CLI invokes `@dmno/varlock`'s scanner across all staged files (respecting `.gitignore` and auto-excluding `.env`, `.env.local`, `.env.*.local`). If high-confidence secrets (AWS `AKIA*`, Stripe `sk_live_*`, OpenAI `sk-*`, PEM private keys, Slack tokens) are detected, deploy aborts with line numbers and remediation instructions (`easier env set ...`).
2. **Server Gate (Static Fast-Path & CodeBuild):** The Data Plane runs `varlock scan` inside the isolated build sandbox before promoting static files to S3 or pushing images to ECR—catching secrets even from Git pushes or direct zip uploads.

---

## 4. Zero-Knowledge Secret Write Protocol `[v0.1]`

**Invariant:** Easier's Control Plane **never receives, logs, or stores plaintext `@sensitive` values**.

```text
CLI / SolidStart Browser           Control Plane (Effect-TS)          Data Plane (Go IAP / AWS KMS)
         |                                     |                                   |
         |-- 1. Request short-lived secret --->|                                   |
         |      write grant for app_id         |                                   |
         |                                     |-- Verify user has Editor/Owner    |
         |                                     |-- Issue 60s signed write token    |
         |<-- 2. { write_token, env_endpoint,  |                                   |
         |         env_kms_pub_key_pem } ------|                                   |
         |                                                                         |
         |-- 3. Client-side RSA-OAEP-SHA256 / AES-GCM envelope encrypts values     |
         |      using env_kms_pub_key_pem (bound to AAD: env_id + app_id + key)    |
         |                                                                         |
         |-- 4. POST https://__control.apps.acme.com/v1/secrets/set -------------->|
         |      Authorization: Bearer <write_token>                                |
         |      { app_id, schema_meta, encrypted_payload }                         |
         |                                                                         |-- Verify write_token (Control Plane Ed25519 pubkey)
         |                                                                         |-- Decrypt envelope via Env KMS
         |                                                                         |-- PutSecretValue to AWS Secrets Manager:
         |                                                                         |     easier/<env_id>/apps/<app_id>/env
         |                                                                         |     (encrypted w/ Env KMS + Context easier-app-id)
         |<-- 5. { ok: true, secret_version_id, keys_set: ["GITHUB_WEBHOOK_SECRET"] }
         |                                                                         |
         |-- 6. Notify Control Plane (keys & version hash ONLY, zero plaintext) -->|
```

### Why This Works for Both Hosted and BYOC
- **BYOC with Private/Air-Gapped VPC:** Because the user's laptop/browser is on the corporate VPN, step 4 posts straight to the internal Data Plane ALB (`__control.apps.acme.com`)—zero secret bytes ever leave the corporate network!
- **Control Plane IAM Defense-in-Depth:** As specified in RFC-001 §2.1, the Control Plane's cross-account IAM role has an explicit `Deny` on `secretsmanager:GetSecretValue` for `easier/<env_id>/apps/*`.
- **Non-Sensitive Config:** Variables marked `@sensitive=false` in `.env.schema` may still be displayed in the Dashboard UI for convenience while `@sensitive=true` values show only `•••••••• (set by alice@acme.com, 2h ago)`.

---

## 5. Runtime Secret Injection & Automatic `@sensitive` Log Redaction `[v0.1]`

Inside every dynamic app container (Tier 2 Lambda & Tier 3 Fargate), the Go entrypoint **`easier-runtime-shim`** wraps the user's application process:

1. **Boot Fetch:** Calls `secretsmanager:GetSecretValue` for `easier/<env_id>/apps/<app_id>/env` using the app's ABAC-scoped IAM role.
2. **Schema Coercion & Validation:** Validates types against the bundled `.env.schema` manifest and injects all variables into the child process's `os.Environ()`.
3. **Streaming Redactor Engine:**
   - Builds an in-memory **Aho-Corasick multi-pattern automaton** over all `@sensitive=true` values (minimum length >= 8 chars, plus their URL-encoded and Base64-encoded variants!).
   - Intercepts `stdout` and `stderr` pipes of the user process line-by-line (streaming, zero unbounded memory growth), replacing any match with `[REDACTED:<VAR_NAME>]` **before** writing to CloudWatch Logs!
4. **Error Response & MCP Safety Net:**
   - When `easier-mcp`'s `get_app_logs` returns logs to an AI agent, it runs a secondary pattern scrubber over any remaining common credential shapes.
   - `easier-iap` redacts known sensitive values from `5xx` error bodies (< 64 KB text responses) so a stack trace dumped by Flask/Express/FastAPI cannot leak an API key to an end user's browser.

---

## 6. Managed Connectors Architecture `[v1.0]`

Instead of pasting shared company API tokens or database passwords into individual apps, Org Admins define **Managed Connectors** once per Environment. Connectors are served by the internal **Connector Proxy** built into `easier-iap` (accessible only from private app subnets).

### 6.1 Connector Types (v1.0)
1. **HTTP API Connector (`http-proxy`):** e.g., Slack Bot, Linear API, GitHub Org App, Jira, OpenAI Enterprise, internal REST microservices.
   - App receives: `EASIER_CONNECTOR_<NAME>_URL=http://connectors.easier.internal/<name>` + `EASIER_CONNECTOR_<NAME>_TOKEN=<short-lived-app-jwt>`.
   - Proxy validates the app token, enforces configured **HTTP method & path allowlists** (e.g., `POST /api/chat.postMessage`, `GET /api/conversations.list`; denies `admin.*`), strips the Easier token, injects the real upstream `Authorization` header (fetched from Admin's Secrets Manager ARN), forwards the request, and logs `{ app_id, acting_user_email, connector, method, path, status, latency_ms }` to the Audit Log.
2. **PostgreSQL Read-Only Connector (`postgres-proxy`):** e.g., `analytics-warehouse` read replica.
   - App receives standard `DATABASE_URL`-style connection string: `postgres://app_<shortid>:<short-lived-token>@connectors.easier.internal:5433/analytics-warehouse`.
   - Go Postgres wire proxy (`pgproto3`) authenticates the app token, opens a pooled session to the real upstream replica using the Admin's secret, **forces `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`** + `statement_timeout = '15s'`, enforces per-app QPM rate limits, and logs query metadata (or full SQL if audit policy enables it).
3. **S3 Prefix Connector (`s3-prefix`):** Grants an app read-only (or scoped read/write) IAM access to a specific existing corporate S3 bucket prefix via an explicit statement added to the app's role (subject to Permissions Boundary allowlist).

### 6.2 Connector Approval & Instant Revocation
- Each Connector declares `approval_mode = "auto" | "admin-required" | "group:<name>"`.
- When an app adds a Connector in `easier.toml` requiring approval, deploy creates an `ApprovalRequest` (RFC-004 §5) before the binding becomes active.
- **Instant Revocation:** Admin clicks **Revoke Binding** -> Control Plane broadcasts `policy.updated` over the SSE stream -> `easier-iap` rejects the app's Connector requests in **< 1 second** without touching or rotating the underlying corporate credential!

---

## 7. Automated Spend Guardrails & Enforcement Loop `[v0.1 / v1.0]`

To prevent runaway loops or AI-generated bugs from causing AWS bill shock:
1. `easier-iap` emits lightweight per-app usage counters (invocations, Lambda GB-seconds, Fargate vCPU-seconds, egress bytes, S3/EFS GB) to the Control Plane every 60 seconds.
2. Control Plane evaluates rolling month-to-date estimated USD against Environment `policy.budget`:
   - **Soft Limit (default $5–$10/app/mo):** Emits webhook/Email/Slack alert to App Owner.
   - **Hard Limit (default $20–$25/app/mo):** Transitions app state to `budget_paused`, pushes `app.state = budget_paused` via SSE to `easier-iap` (blocking new invocations immediately), scales Fargate to `0`, disables EventBridge cron schedules, and notifies Owner & Org Admin with a 1-click **"Raise Cap & Resume"** action.
