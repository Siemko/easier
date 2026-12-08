# RFC-004: Control Plane Data Model, APIs, CLI & Agent MCP

- **Status:** Proposed
- **Depends On:** [RFC-000](RFC-000-system-architecture.md), [RFC-001](RFC-001-data-plane-and-byoc.md), [RFC-002](RFC-002-iap-auth-and-sharing.md), [RFC-003](RFC-003-secrets-varlock-and-connectors.md)

---

## 1. Control Plane Database Schema (PostgreSQL) `[v0.1 / v1.0]`

Managed with Drizzle / `@effect/sql-pg`. Notice that **zero customer app data or plaintext secrets** appear anywhere in these tables.

```sql
-- 1. Identity & Unified Workspaces (Personal + Company Orgs)
CREATE TABLE users (
  id              TEXT PRIMARY KEY,              -- usr_01J...
  email           TEXT NOT NULL UNIQUE,
  display_name    TEXT NOT NULL,
  avatar_url      TEXT,
  session_ver     BIGINT NOT NULL DEFAULT 1,     -- Incremented on global sign-out / offboarding
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspaces (
  id              TEXT PRIMARY KEY,              -- ws_01J...
  kind            TEXT NOT NULL CHECK (kind IN ('personal', 'org')),
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  sso_domain      TEXT,                          -- e.g. 'acme.com' [v1.0]
  sso_provider    JSONB,                         -- WorkOS / Jackson connection metadata [v1.0]
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspace_members (
  workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role IN ('member', 'admin', 'owner')),
  scim_external_id TEXT,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE workspace_groups (                  -- Synced via SCIM 2.0 [v1.0]
  id              TEXT PRIMARY KEY,              -- grp_01J...
  workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  slug            TEXT NOT NULL,                 -- e.g. 'eng-platform'
  display_name    TEXT NOT NULL,
  scim_external_id TEXT,
  UNIQUE (workspace_id, slug)
);

CREATE TABLE workspace_group_members (
  group_id        TEXT NOT NULL REFERENCES workspace_groups(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);

-- 2. Environments (Hosted & BYOC Data Planes)
CREATE TABLE environments (
  id              TEXT PRIMARY KEY,              -- env_01J...
  workspace_id    TEXT NOT NULL REFERENCES workspaces(id),
  slug            TEXT NOT NULL,                 -- e.g. 'hosted-us', 'acme-internal'
  ownership       TEXT NOT NULL CHECK (ownership IN ('hosted', 'byoc')),
  aws_account_id  TEXT NOT NULL,
  aws_region      TEXT NOT NULL,
  role_arn        TEXT NOT NULL,
  external_id     TEXT NOT NULL,                 -- 256-bit random sts:ExternalId
  app_domain      TEXT NOT NULL,                 -- 'easierapps.dev' or 'apps.acme.com'
  control_endpoint TEXT NOT NULL,                -- 'https://__control.apps.acme.com'
  kms_pub_key_pem TEXT NOT NULL,                 -- For zero-knowledge client secret encryption
  iap_pub_key_pem TEXT NOT NULL,                 -- Verifies IAP SSE/auth backchannel calls
  egress_preset   TEXT NOT NULL CHECK (egress_preset IN ('lite-proxy', 'air-gapped', 'existing-vpc')),
  default_runtime TEXT NOT NULL DEFAULT 'auto' CHECK (default_runtime IN ('auto', 'container')),
  policy_json     JSONB NOT NULL,                -- Sharing, egress allowlist, budget caps, trust UI
  bootstrap_ver   TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending_bootstrap', 'verifying', 'healthy', 'degraded', 'disconnected')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, slug)
);

-- 3. Apps, Releases & Builds
CREATE TABLE apps (
  id              TEXT PRIMARY KEY,              -- app_01J...
  short_id        TEXT NOT NULL UNIQUE,          -- 6-char base32 for subdomains & AWS resource names
  workspace_id    TEXT NOT NULL REFERENCES workspaces(id),
  environment_id  TEXT NOT NULL REFERENCES environments(id),
  owner_user_id   TEXT NOT NULL REFERENCES users(id),
  slug            TEXT NOT NULL,
  hostname        TEXT NOT NULL UNIQUE,          -- Full FQDN
  runtime_tier    TEXT NOT NULL CHECK (runtime_tier IN ('static', 'serverless', 'container')),
  db_engine       TEXT NOT NULL DEFAULT 'none' CHECK (db_engine IN ('none', 'sqlite', 'postgres')),
  efs_uid         INTEGER,                       -- Unique POSIX UID/GID allocator per Environment
  visibility      TEXT NOT NULL DEFAULT 'restricted' CHECK (visibility IN ('restricted', 'org', 'public')),
  state           TEXT NOT NULL DEFAULT 'creating' CHECK (state IN ('creating', 'active', 'sleeping', 'budget_paused', 'quarantined', 'archived', 'deleted')),
  active_release_id TEXT,
  acl_epoch       BIGINT NOT NULL DEFAULT 1,     -- Incremented on every ACL/state change
  env_schema_json JSONB,                         -- Parsed Varlock .env.schema (NEVER secret values!)
  env_keys_set    TEXT[] NOT NULL DEFAULT '{}',  -- Key names currently stored in AWS Secrets Manager
  secret_ver_hash TEXT,
  manifest_json   JSONB NOT NULL DEFAULT '{}',   -- Parsed easier.toml (webhooks, crons, warm_schedule)
  mtd_spend_cents INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (environment_id, slug)
);

CREATE TABLE releases (
  id              TEXT PRIMARY KEY,              -- rel_01J...
  app_id          TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  seq_num         INTEGER NOT NULL,
  created_by      TEXT NOT NULL REFERENCES users(id),
  actor_type      TEXT NOT NULL CHECK (actor_type IN ('human', 'agent', 'git')),
  source_hash     TEXT NOT NULL,
  git_sha         TEXT,
  artifact_ref    TEXT NOT NULL,                 -- s3://... or ECR digest
  static_manifest JSONB,                         -- Static asset paths offloaded to S3
  status          TEXT NOT NULL CHECK (status IN ('queued', 'building', 'provisioning', 'live', 'superseded', 'failed', 'rolled_back')),
  build_log_stream TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Google-Doc Sharing ACLs & Access Requests
CREATE TABLE app_acl_grants (
  id              TEXT PRIMARY KEY,
  app_id          TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  principal_type  TEXT NOT NULL CHECK (principal_type IN ('user', 'invite_email', 'group', 'service_token')),
  principal_id    TEXT NOT NULL,                 -- user_id, lowercase email, group_id, or token_id
  role            TEXT NOT NULL CHECK (role IN ('user', 'editor', 'owner')),
  granted_by      TEXT NOT NULL REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, principal_type, principal_id)
);

-- 5. Managed Connectors & Bindings [v1.0]
CREATE TABLE connectors (
  id              TEXT PRIMARY KEY,              -- con_01J...
  environment_id  TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,                 -- e.g. 'analytics-warehouse'
  kind            TEXT NOT NULL CHECK (kind IN ('http-proxy', 'postgres-proxy', 's3-prefix')),
  config_json     JSONB NOT NULL,                -- Target host, secret ARN ref, allowlists, rate limits
  approval_mode   TEXT NOT NULL CHECK (approval_mode IN ('auto', 'admin-required', 'group')),
  approval_group_id TEXT,
  UNIQUE (environment_id, name)
);

CREATE TABLE app_connector_bindings (
  app_id          TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  connector_id    TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  alias           TEXT NOT NULL,
  reason          TEXT,
  status          TEXT NOT NULL CHECK (status IN ('pending_approval', 'active', 'revoked')),
  approved_by     TEXT REFERENCES users(id),
  PRIMARY KEY (app_id, connector_id)
);

-- 6. Agent & Governance Approval Requests + Immutable Audit Log
CREATE TABLE approval_requests (
  id              TEXT PRIMARY KEY,              -- apr_01J...
  workspace_id    TEXT NOT NULL REFERENCES workspaces(id),
  app_id          TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  requested_by    TEXT NOT NULL REFERENCES users(id),
  actor_type      TEXT NOT NULL CHECK (actor_type IN ('human', 'agent')),
  action_kind     TEXT NOT NULL CHECK (action_kind IN ('share_widen', 'connector_attach', 'access_request', 'app_delete', 'budget_raise')),
  payload_json    JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  decided_by      TEXT REFERENCES users(id),
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_events (
  id              TEXT PRIMARY KEY,              -- aud_01J...
  workspace_id    TEXT NOT NULL,
  environment_id  TEXT,
  app_id          TEXT,
  actor_user_id   TEXT,
  actor_type      TEXT NOT NULL,                 -- 'human' | 'agent' | 'admin' | 'system' | 'cron'
  event_type      TEXT NOT NULL,                 -- 'app.deployed', 'app.share.updated', 'admin.quarantined', etc.
  metadata_json   JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

---

## 2. Shared Effect Schemas & Control Plane API Contract `[v0.1]`

All API payloads, CLI commands, and MCP tools share single-source-of-truth definitions in `packages/schema` using `Effect.Schema`.

### Core REST / SSE Endpoints
| Method & Path | Auth | Purpose |
| --- | --- | --- |
| `POST /v1/apps` | User / Agent | Create app record in `(workspace_id, environment_id)` (defaults to `visibility = restricted`). |
| `POST /v1/apps/:id/deploys` | Editor / Agent | Returns presigned S3 upload URL for `source.tar.zst` + `build_id`. |
| `POST /v1/apps/:id/deploys/:buildId/start` | Editor / Agent | Triggers static fast-path or CodeBuild; returns SSE stream URL for live build logs. |
| `POST /v1/apps/:id/rollback` | Editor / Agent | Atomically switches `active_release_id` back to a previous release. |
| `PUT /v1/apps/:id/shares` | Editor / Owner / Agent* | Updates visibility or adds/removes principals. *If `actor_type=agent` widens to `org`/`public`, returns `202 Accepted` with `ApprovalRequest` + `approval_url`! |
| `POST /v1/apps/:id/secret-write-grant` | Editor / Owner | Mints 60s signed Data Plane write token + Env KMS public key for zero-knowledge secret write. |
| `GET /v1/apps/:id/logs` | Editor / Agent | Streams filtered CloudWatch logs (already redacted at runtime + scrubbed). |
| `POST /v1/approvals/:id/decide` | Human Only (`actor_type=human`) | Approves or denies a pending `ApprovalRequest` and immediately executes the queued action. |
| `POST /v1/admin/apps/:id/quarantine` | Org Admin | Instant Kill Switch: sets `state=quarantined`, broadcasts SSE delta, zeroes compute & crons. |
| `GET /v1/dataplane/environments/:envId/stream` | IAP Ed25519 JWT | Outbound SSE stream delivering `route.*`, `acl.*`, `app.state`, `user.revoked`, `policy.updated`. |
| `POST /v1/auth/exchange` | IAP Ed25519 JWT | Backchannel exchange of single-use 30s auth code for verified user claims. |

---

## 3. Complete `easier.toml` Schema & Auto-Detection `[v0.1 / v1.0]`

`easier.toml` is **optional** for simple static/Node/Python/Go/Docker apps. When present, it is validated strictly by `Effect.Schema`:

```toml
name = "pr-turnaround-tracker"
env = "acme-internal"             # Optional; uses Workspace default Environment
runtime = "auto"                  # auto | static | serverless | container

[resources]
memory = "512mb"                  # 128mb | 256mb | 512mb | 1gb | 2gb
idle_timeout = "15m"              # Applies to Tier 3 container runtime
warm_schedule = "0 9-18 * * MON-FRI" # [v1.0] Optional business-hours warm window (EventBridge)
timezone = "America/New_York"

[storage]
database = "sqlite"               # none | sqlite | postgres
files = true                      # Private ABAC S3 file prefix

[static]
spa_fallback = true               # Serve index.html on 404 for static/SPA apps

[connectors]                      # [v1.0]
analytics = { use = "analytics-warehouse", reason = "Fetch weekly sprint KPIs" }

[[webhooks]]                      # [v0.1] Proxy-verified public webhook exception
path = "/webhooks/github"
methods = ["POST"]
verify = { type = "hmac-sha256", header = "X-Hub-Signature-256", secret_env = "GITHUB_WEBHOOK_SECRET", prefix = "sha256=" }

[[crons]]                         # [v1.0] EventBridge Scheduler
name = "monday-digest"
schedule = "cron(0 9 ? * MON *)"
timezone = "America/New_York"
path = "/__cron/monday-digest"
```

---

## 4. `easier` CLI Contract (TypeScript + Effect + Varlock) `[v0.1]`

- **Auth:** OAuth 2.1 PKCE browser flow (`easier login`), storing refresh token in macOS Keychain / OS secret store.
- **Deploy Pipeline (`easier deploy`):**
  1. Reads `easier.toml` (if present) and `.env.schema` (if present).
  2. Runs local `varlock scan` — exits `3` (secret leak detected) if plaintext secrets are found in code.
  3. Checks `env_keys_set` against `.env.schema` `@required=true` vars — prompts interactively (or exits `4` in CI) if missing.
  4. Uploads `source.tar.zst` to S3 staging, streams build logs over SSE, prints live URL + sharing commands.
- **Zero-Knowledge Secret CLI (`easier env set`):**
  - Reads `.env.schema` to classify `@sensitive` vs non-sensitive.
  - Encrypts `@sensitive` values with the Environment KMS public key and POSTs straight to `environment.control_endpoint`.
  - Never prints secret values back to stdout (`easier env list` prints `KEY  SENSITIVE  SET  UPDATED_BY`).

---

## 5. `easier-mcp` Agent Tool Specifications & Approval State Machine `[v0.1]`

`easier-mcp` runs as a remote Streamable HTTP MCP endpoint (`https://mcp.easier.dev`) or local stdio bridge (`npx @easier/mcp`). Every MCP session carries an OAuth 2.1 token explicitly stamped **`actor_type = "agent"`** and scoped to the invoking human's workspace permissions.

### Tool Contracts

| Tool Name | Input Schema (Summary) | Output & Security Enforcement |
| --- | --- | --- |
| `list_environments` | `{ workspace?: string }` | Returns environments, `default_runtime`, policy limits (`allow_public_links`, budget cap), and available Connector names. |
| `list_connectors` | `{ env?: string }` | Returns Connector names, kinds (`http-proxy` / `postgres-proxy`), `approval_mode`, and admin-authored usage docs/schemas (zero credentials). |
| `read_env_schema` | `{ app: string }` | Returns parsed `.env.schema` fields + `is_set: boolean` per key. **Never returns secret values.** |
| `deploy_app` | `{ dir?: string, files?: Record<string,string>, name?: string, env?: string }` | Runs `varlock scan`, uploads source, waits for build/deploy, returns `{ app_id, url, runtime_tier, visibility, missing_required_env[] }`. New apps are **always `restricted` (private)**. |
| `get_app_logs` | `{ app: string, since?: string, limit?: number, level?: "all" \| "error" }` | Returns recent runtime & HTTP logs (double-redacted: Varlock runtime shim + MCP scrubber). |
| `get_app_status` | `{ app: string }` | Returns state (`active`/`sleeping`/`quarantined`), release history, DB size, cron last-runs, MTD spend vs cap. |
| `set_app_config` | `{ app: string, vars: Record<string,string> }` | Sets **`@sensitive=false` config variables only**. Refuses `@sensitive=true` keys and returns a deep link (`https://app.easier.dev/apps/:id/secrets`) or CLI command so humans enter secrets directly without putting them in LLM context! |
| `share_app` | `{ app: string, visibility?: "restricted"\|"org"\|"public", grant?: { principal: string, role: "user"\|"editor" } }` | If Environment policy allows direct agent individual grants, applies immediately; if widening to `org`/`public` or policy requires confirmation, creates an **`ApprovalRequest`** (15m TTL) and returns `{ status: "approval_required", approval_id, approval_url }`. |
| `rollback_app` | `{ app: string, release_id?: string }` | Rolls back immediately to prior release. |

### `ApprovalRequest` State Machine
```text
Agent calls share_app(visibility="org") or deploys w/ admin-required Connector
   |
   v
Control Plane creates ApprovalRequest(status="pending", expires_at=now+15m)
   |-- Notifies human (returned approval_url + optional Slack interactive message)
   v
Human clicks approval_url (authenticated via browser SSO; actor_type MUST be "human")
   |-- Reviews exact diff: "Agent (Claude Code) wants to share 'pr-tracker' with Anyone at Acme Corp"
   |
   +--> [Approve] --> Atomic execution of ACL/Connector mutation + SSE push + AuditEvent
   +--> [Deny]    --> status="denied" + AuditEvent
   +--> (15m TTL) --> status="expired"
```
*Invariant:* `POST /v1/approvals/:id/decide` **rejects any token with `actor_type == "agent"`** at the middleware layer—an agent can never approve its own escalation.

---

## 6. SolidStart Web Dashboard Route Map `[v0.1 / v1.0]`

| Route | Purpose | Phase |
| --- | --- | --- |
| `/` | **Drive-style Home:** "My Apps" & "Shared with Me" cards, wake/sleep dots, "+ New App" (Drag-and-drop folder/zip/HTML, Connect Git, CLI/MCP snippet). | `[v0.1]` |
| `/apps/:id` | **App Workspace:** Live URL, **Share** button (Google-Doc Modal), Releases & 1-click Rollback, Logs tail, Varlock Secrets (client-side KMS envelope form), SQLite/File browser, Crons/Webhooks, Spend meter. | `[v0.1]` |
| `/approve/:approvalId` | **1-Click Approval Screen:** Human confirmation for agent share escalations, Connector requests, and teammate "Request Access" pings. | `[v0.1]` |
| `/request-access/:appId` | **Google-Doc-style Request Access UI:** Shown by Auth Broker when an authenticated teammate hits a private app without a grant. | `[v0.1]` |
| `/admin/environments` | **BYOC Setup & Health:** 1-Click CloudFormation / Terraform wizard, IAM & TLS pre-flight checks, egress preset, budget policies. | `[v1.0]` |
| `/admin/apps` | **Org Inventory & Kill Switch:** Searchable list of all Small Software in the org, 1-click **Quarantine**, owner transfer on employee offboarding. | `[v1.0]` |
| `/admin/connectors` & `/admin/audit` | **Connector Registry & Audit Stream:** Create/revoke HTTP & Postgres Connectors, filter/export audit logs. | `[v1.0]` |
