# RFC-002: Go Identity-Aware Proxy (IAP), Auth Broker & Sharing

- **Status:** Proposed
- **Depends On:** [RFC-000](RFC-000-system-architecture.md), [RFC-001](RFC-001-data-plane-and-byoc.md)

---

## 1. Role of `easier-iap` (Single Go Binary in Every Environment)

`easier-iap` is a stateless, low-memory Go (`1.24+`) network service deployed on ECS Fargate (2x `0.25 vCPU / 512 MB` in prod) behind the Environment's ALB. It serves five responsibilities in one cohesive binary:

1. **Ingress Identity-Aware Proxy (`:8080` behind ALB):** Terminates host-based routing (`*.apps.acme.com` / `*.easierapps.dev`), validates host-only session cookies, enforces ACLs and Quarantine Kill Switch, injects `X-Easier-User-*` headers + `X-Easier-Assertion` JWT.
2. **Workload Router & SQLite FIFO Serializer:** Streams static files from S3, invokes Tier 2 Lambdas (with per-app bounded FIFO serialization for single-writer SQLite), proxies HTTP & WebSockets to Tier 3 Fargate tasks.
3. **Wake Controller:** Wakes sleeping Fargate tasks on authenticated traffic, serves SSE wake progress UI to browsers, holds API/webhook requests up to 25s, and scales idle tasks back to `0`.
4. **Webhook & Cron Gate:** Verifies HMAC/Slack signatures on declared `[[webhooks]]` and internal tokens on `[[crons]]` *before* touching app compute.
5. **Internal Egress, Connector & Secret Write Proxy (`:3128` / `:8443` / `:5433`, VPC-internal only):** Enforces domain egress allowlists, brokers Managed Connectors (RFC-003), and handles direct zero-knowledge secret writes.

---

## 2. Origin Isolation, PSL & Host-Only Session Cookies `[v0.1]`

### 2.1 Origin Rules
- **Hosted:** `https://<app-slug>-<shortid>.easierapps.dev` (`easierapps.dev` registered on the **Mozilla Public Suffix List**; Control Plane lives separately on `app.easier.dev`, Auth Broker on `auth.easier.dev`).
- **BYOC:** `https://<app-slug>.apps.<company>.com` (dedicated subdomain tree, separate from `company.com` and corporate SSO domain).
- **Wildcard TLS:** One ACM certificate per Environment covering `*.easierapps.dev` or `*.apps.<company>.com`.

### 2.2 App Session Cookie Wire Format
Each app gets an independent host-only cookie set by `easier-iap`:
- **Name:** `__Host-easier_sess` *(the `__Host-` prefix forces browsers to enforce `Secure`, `Path=/`, and **no `Domain=` attribute**—preventing sibling subdomain cookie tossing!)*
- **Attributes:** `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200` (12h max, 1h sliding refresh).
- **Encoding:** Compact binary / Base64URL payload encrypted and authenticated with **AES-256-GCM** using a per-app derived subkey: `HKDF-SHA256(env_cookie_master_key, info="sess:" + app_id)`.

```go
type AppSessionClaims struct {
    SessionID   string   `json:"sid"`
    UserID      string   `json:"uid"`
    Email       string   `json:"eml"`
    DisplayName string   `json:"nam"`
    WorkspaceID string   `json:"wid"`
    OrgID       string   `json:"oid,omitempty"`
    AppID       string   `json:"aid"`
    Groups      []string `json:"grp,omitempty"`
    IssuedAt    int64    `json:"iat"`
    ExpiresAt   int64    `json:"exp"`
    SessionVer  uint64   `json:"sver"` // Checked against IAP's global user revocation map
}
```
*Note:* The user's `role` (`user | editor | owner`) is **not** trusted from the cookie alone—it is looked up live in `easier-iap`'s in-memory ACL table (< 50 microseconds) so role downgrades or revocations take effect in < 2 seconds!

---

## 3. Auth Broker & Login Handshake Sequence `[v0.1 / v1.0]`

### 3.1 Auth Broker Federation
- **`[v0.1]` Hosted Personal & Small Team:** Native OIDC (Google, GitHub) + Passwordless Email Magic Link implemented in Control Plane (`auth.easier.dev`).
- **`[v1.0]` Enterprise SSO & SCIM:** Pluggable `EnterpriseIdentityAdapter` interface backed by **WorkOS** or self-hostable **BoxyHQ Jackson** for Okta, Microsoft Entra ID, and Google Workspace SAML 2.0 / OIDC + SCIM 2.0 group membership sync.

### 3.2 Request Flow (Unauthenticated Browser → Authenticated App)
1. Browser sends `GET https://sprint.apps.acme.com/board?q=1`.
2. `easier-iap` resolves `Host` -> `app_id = app_01J...`.
3. Checks quarantine/paused state first. If quarantined -> returns `451` static HTML.
4. Checks if path matches a declared `[[webhooks]]` or `[[crons]]` route (§6). If not, checks `visibility == "public"` (only if Environment policy permits).
5. Validates `__Host-easier_sess` cookie. Missing/expired -> `302` redirect to:
   `https://auth.easier.dev/authorize?env=<env_id>&app=<app_id>&return_to=<signed_url>&nonce=<nonce>`
6. **Auth Broker (`auth.easier.dev`):**
   - Verifies user's central SSO session (or triggers Okta/Google/Magic Link login).
   - Evaluates ACL `(user_id, user_groups, org_id)` against `app_id`.
   - **If DENIED:** Renders the clean **"Request Access"** page (`SolidStart`), allowing a 1-click access request that notifies the App Owner via Email/Slack/Dashboard.
   - **If ALLOWED:** Issues a **single-use, 30-second TTL authorization code** (`code_<rand>`) stored in Control Plane Redis/Postgres, and redirects to `https://sprint.apps.acme.com/__easier/callback?code=...&state=...`.
7. **`easier-iap` Callback (`/__easier/callback`):**
   - Performs a backchannel HTTPS `POST` to Control Plane `/v1/auth/exchange` (authenticated with Environment mTLS/Ed25519 key) to exchange `code` for verified user claims.
   - Mints the encrypted `__Host-easier_sess` cookie and `302` redirects to `/board?q=1`.

---

## 4. Control Plane → IAP Real-Time Sync & Resilience `[v0.1]`

`easier-iap` never requires an inbound port from the Control Plane into a customer VPC.

### 4.1 Outbound SSE Delta Stream
On boot, every `easier-iap` replica opens a persistent outbound HTTPS SSE connection to `GET https://api.easier.dev/v1/dataplane/environments/:env_id/stream` (authenticated via Environment Ed25519 JWT):
- Receives an initial `snapshot` event (or fetches the signed S3 snapshot if large), then incremental typed delta events:
  - `route.upsert` / `route.delete` (host -> runtime target, active release, static asset prefix, webhook rules, idle timeout)
  - `acl.upsert` / `acl.delete` (app visibility, principal grants, `acl_epoch`)
  - `app.state` (`active` | `quarantined` | `budget_paused`)
  - `user.revoked` (user_id + `min_session_ver` for instant offboarding)
  - `policy.updated` (egress allowlist, trust bar toggle, connector configs)
- **Propagation SLA:** < 1 second from Dashboard/CLI click to every IAP replica's atomic Go `atomic.Pointer[EnvState]` swap!

### 4.2 Signed S3 Snapshot Fallback (Control Plane Outage Resilience)
Whenever the Control Plane commits a state change for an Environment, it asynchronously writes a compressed, Ed25519-signed state snapshot to `s3://<env-bucket>/_control/iap-snapshot.json.sig`.
- If the Control Plane is temporarily unreachable when an IAP replica restarts (or during an outage), `easier-iap` loads and verifies the S3 snapshot using the pinned Control Plane public key baked into the Environment config.
- **Result:** Already-authenticated users keep using every internal app seamlessly even during a Control Plane outage.

---

## 5. Runtime Routing, SQLite FIFO Queue & Fargate Wake Controller

### 5.1 Static Asset Offload (`[v0.1]`)
Before forwarding a request to Lambda or Fargate, `easier-iap` checks whether the request path matches the release's declared static asset manifest (e.g., `/assets/*`, `/_next/static/*`, `/favicon.ico`). If matched, `easier-iap` streams the object straight from S3 `apps/<app_id>/static/<release_id>/...` with zero compute invocation.

### 5.2 Tier 2 SQLite Bounded FIFO Serializer (`[v0.1]`)
For `Lambda + EFS` apps with `storage.database = "sqlite"` (`ReservedConcurrency = 1`), Go maintains a lightweight per-app semaphore + bounded queue inside `easier-iap`:
- **Active slots:** `1` per app (when running 2 IAP replicas, distributed lock isn't even strictly needed because Lambda itself enforces `ReservedConcurrency=1` and returns `429 TooManyRequestsException`; IAP backs off with 50ms jittered retry up to 15s while local FIFO serializes bursty same-replica browser traffic cleanly!).
- **Queue depth:** Max `20` waiting requests per app; wait timeout `15s` (overflow returns clean `503 Service Temporarily Busy` with `Retry-After: 2`).
- Combined with Static Asset Offload, a browser loading a page + 12 JS/CSS bundles + 2 API calls only queues the 2 API calls (~30ms total)!

### 5.3 Tier 3 Fargate Cold-Wake Controller (`[v1.0]`)
When an authenticated request arrives for a sleeping Tier 3 app (`desiredCount == 0`):
1. `easier-iap` acquires an in-cluster wake lock (via lightweight conditional S3/DynamoDB or Control Plane lease) and calls `ecs:UpdateService(desiredCount=1)` once.
2. **Browser HTML Request (`Accept` contains `text/html` and `GET`):**
   - Immediately returns `200 OK` (with `Cache-Control: no-store`) containing a minimal ~3 KB self-contained HTML splash page: *"Waking up `<app-name>`..."* connected to `GET /__easier/wake-status` (SSE).
   - As soon as the Fargate task passes `/healthz`, `/__easier/wake-status` emits `event: ready` and the page seamlessly reloads the original URL.
3. **API / Webhook / Non-HTML Request:**
   - Holds the HTTP connection open inside Go goroutine waiting on the wake broadcast channel for up to `25s`. Once healthy, proxies the original request transparently; if still waking at 25s, returns `503` with `Retry-After: 5`.
4. **WebSocket Upgrade (`Upgrade: websocket`):**
   - Authenticates session cookie on the initial HTTP upgrade handshake (critical for Streamlit/Gradio!), wakes task if needed, and splices the bidirectional TCP/WS stream while bumping `last_active_at` on frame activity.

---

## 6. Identity Header Injection & Provenance Security `[v0.1]`

Before forwarding any request to app compute, `easier-iap` **unconditionally strips** all client-supplied headers matching `X-Easier-*` (case-insensitive) and injects:

```http
X-Easier-User-Id: usr_01J9X8K2M4
X-Easier-User-Email: alice@acme.com
X-Easier-User-Name: Alice Chen
X-Easier-User-Role: editor
X-Easier-User-Groups: eng-platform,design
X-Easier-App-Id: app_01J9X8Z9Q1
X-Easier-Assertion: eyJhbGciOiJFZERTQSIsImtpZCI6ImVudi1rMSJ9...
```

- `X-Easier-Assertion` is an Ed25519-signed JWT (`exp = now + 60s`, `aud = app_id`, `iss = easier:<env_id>`) verifiable against the local IAP JWKS endpoint (`http://iap.easier.internal/.well-known/jwks.json`).
- **Default Response Security Headers:** IAP injects `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, and optional Environment **Provenance Trust Banner** injection on `text/html` responses when `policy.trust_ui.show_provenance_banner = true`.

---

## 7. Proxy-Layer Webhook & Cron Verification `[v0.1 / v1.0]`

For routes declared under `[[webhooks]]` in `easier.toml`:
1. `easier-iap` matches `(method, path)` against the app's active route config.
2. If `verify` is configured (`hmac-sha256` or `slack-signing`), `easier-iap` reads the body (up to `5 MB` cap), fetches the verification secret from AWS Secrets Manager (cached in memory for 5m), and validates the signature in constant time (`hmac.Equal`).
3. **Invalid signatures are rejected with `401 Unauthorized` at the IAP**—never waking sleeping containers or invoking Lambda!
4. For `[[crons]]`, EventBridge Scheduler calls `https://<app-host>/__cron/<name>` with an `X-Easier-Cron-Signature` header signed with a per-Environment cron key; `easier-iap` validates the signature and timestamp (< 60s skew), then invokes the app with `X-Easier-Actor-Type: cron`.
