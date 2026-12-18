# 05 — Security & Isolation

Allowing non-technical colleagues and AI coding agents to deploy arbitrary code inside a company's cloud is the hardest engineering challenge in Easier.

We assume **app code is untrusted by default**—not because employees are malicious, but because:
- AI agents make subtle security mistakes (SQL injection, XSS, missing auth checks, infinite loops).
- Agents can hallucinate or pull compromised npm/PyPI packages.
- Prompt injection via user-supplied data can trick an LLM-powered app into attempting data exfiltration.
- Non-technical users can accidentally share sensitive internal tools too broadly.

Security in Easier is therefore **structural (enforced by AWS and the platform perimeter)** rather than **procedural (hoping app authors write secure code)**.

---

## 1. Threat Model & Mitigations

| # | Threat | Impact | Platform Mitigation |
| --- | --- | --- | --- |
| T1 | **Cross-app lateral movement** | App A reads App B's DB, files, memory, or env secrets. | Dedicated Firecracker microVM (Lambda / Fargate), per-app ABAC IAM role, per-app EFS Access Point UID/GID, per-app KMS encryption context. |
| T2 | **AWS metadata / credential theft** | App curls `169.254.169.254` to steal Environment admin role. | Compute never runs with the Control Plane role; app task role has strict least-privilege ABAC limited to `app_id` prefix only; IMDS disabled on Fargate/Lambda. |
| T3 | **XSS / Cookie theft / Phishing** | App A steals SSO cookies or spoofs an internal Okta login page to harvest passwords. | Unique PSL-separated origin per app, host-only cookies, default CSP headers, optional non-spoofable Easier Provenance Banner ("Built by Jane Doe · Internal Tool"). Hosted apps live on their own registrable domain (`*.easierapps.online`, apart from the API's `easier.sh`), so they can't toss cookies onto the API; its session cookie is `__Host-easier_cp_sess` regardless, the only name it reads, and cookie-authenticated mutations need an allowed `Origin`. Until `easierapps.online` is on the Public Suffix List (#6), apps are same-site with each other and can set cookies for the whole domain: the IAP's session cookie is `__Host-easier_sess`, which they can't set or overwrite (see [Sign-in, tokens and sign-out](operations/sign-in-and-tokens.md)). |
| T4 | **Data exfiltration via Connectors** | Compromised app dumps `analytics-warehouse` data to `evil.com`. | Default-deny or allowlist egress policy per Environment; Connector Proxy enforces read-only/path limits, rate limits, and full audit logging. |
| T5 | **Supply-chain / Build-time attack** | Malicious `postinstall` script steals prod secrets or poisons other builds. | Ephemeral isolated CodeBuild container per build with zero access to prod env vars or other apps' artifacts; optional lockfile & CVE policy gate. Static sites with a build script build in their own CodeBuild project and role (no S3 or KMS permission once `StaticBuildS3Access=presigned`: the control plane presigns one GET for the source and one POST for the output per build; no Docker, no ECR); the output goes through the same secret and phishing scans as an upload ([Lambda](operations/lambda.md#static-sites-with-a-build-script)). |
| T6 | **Runaway costs / Crypto mining / Loops** | Buggy agent loop runs up a $10,000 AWS bill overnight. | Per-app concurrency caps, CPU/memory limits, execution timeouts, egress caps, and hard monthly spend ceilings that auto-sleep the app. |
| T7 | **Accidental public exposure** | Analyst shares a revenue dashboard with "Anyone with the link." | Every app defaults to Private; Enterprise Environments disable public links at the policy layer; AI agents require human confirmation to widen sharing. |

---

## 2. Compute & IAM Isolation (ABAC)

No two apps ever share a runtime process, container filesystem, or IAM session.

### Per-App IAM Role via Attribute-Based Access Control (ABAC)
Every app runs under a dynamically scoped IAM role tagged with `easier-env-id` and `easier-app-id` (and bound by an **IAM Permissions Boundary** deployed by the Environment Bootstrap stack).

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AppScopedS3FilesAndBackups",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:ListBucket"],
      "Resource": [
        "arn:aws:s3:::easier-${aws:PrincipalTag/easier-env-id}-data/apps/${aws:PrincipalTag/easier-app-id}/*"
      ]
    },
    {
      "Sid": "AppScopedSecretsReadOnly",
      "Effect": "Allow",
      "Action": ["secretsmanager:GetSecretValue"],
      "Resource": "arn:aws:secretsmanager:*:*:secret:easier/${aws:PrincipalTag/easier-env-id}/${aws:PrincipalTag/easier-app-id}/*"
    },
    {
      "Sid": "ExplicitDenyEverythingElse",
      "Effect": "Deny",
      "Action": ["iam:*", "sts:AssumeRole", "organizations:*", "ec2:*", "rds:*"],
      "Resource": "*"
    }
  ]
}
```

### Filesystem Isolation (Tier 3 Container Runtime)
- Each Fargate task mounts an **EFS Access Point** pinned to a unique POSIX `Uid`/`Gid` and root directory `/apps/<app-id>/data`.
- Even if a container breakout attempt tries to traverse `../`, EFS enforces the chroot at the NFS server layer—other apps' directories are unreachable.
- Container root filesystem is mounted **read-only** (`readonlyRootFilesystem: true`) except `/tmp` and `/data`.

---

## 3. Build Sandbox Hardening

Building code (`npm install`, `pip install`, `docker build`) executes untrusted third-party scripts.

1. **Zero Secret Leakage at Build Time:** Production secrets (`easier env set`) are **not** mounted during build by default. If a frontend build needs public build-time flags (e.g., `VITE_MAP_STYLE`), they must be explicitly marked as build args.
2. **Ephemeral Single-Use Builders:** Every build runs in a fresh, unprivileged CodeBuild / rootless BuildKit container destroyed immediately on completion.
3. **Network Restrictions During Build:** Build containers have zero access to internal VPC resources or Connectors—only package registries (or the company's private Artifactory/CodeArtifact mirror in BYOC).
4. **Static Scanning Hook (Configurable):** Optional Trivy / Semgrep / secret-scanner pass runs on the built image and source tree before release promotion, blocking hardcoded AWS keys (`AKIA...`) from being deployed.

---

## 4. Browser & Phishing Protections

When anyone in a company can host HTML/JS on `*.apps.acme.com`, internal phishing becomes a real concern (e.g., a compromised account deploys a fake "Okta Re-login" page).

Easier mitigates this at the browser layer:
1. **Default Security Headers** injected by the IAP (strict unless explicitly relaxed in `easier.toml`):
   - `X-Frame-Options: DENY` (prevents clickjacking)
   - `X-Content-Type-Options: nosniff`
   - `Referrer-Policy: strict-origin-when-cross-origin`
   - `Permissions-Policy` disabling camera/mic/geolocation unless declared.
2. **Optional Provenance Trust Bar:** Enterprise Environments can enable a lightweight, top-level shadow-DOM or framed provenance indicator (or reserved `/__easier/info` badge) informing employees: *"Internal app deployed by Jane Doe (`jane@acme.com`) · Not an official IT login page · [Report]"*.
3. **Separate App Domain:** Apps are never hosted on the company's primary corporate SSO or marketing domain (`acme.com` or `sso.acme.com`)—always a dedicated sandboxed domain (e.g., `*.acme-apps.internal` or `*.apps.acme.com` with PSL/cookie isolation).
4. **Cross-site requests with the viewer's session are refused.** Every app is a subdomain of one app domain that isn't on the Public Suffix List (yet), so a browser treats `evil.apps.example` and `victim.apps.example` as the same site, and SameSite cookies don't keep the victim's session off a POST or a WebSocket opened from the first. The IAP answers 403 to any request that is not a GET, HEAD or OPTIONS (compared case-insensitively), or is a WebSocket upgrade, and carries the proxy's session cookie and has `Sec-Fetch-Site: same-site` or `cross-site` (or, without that header, an `Origin` that isn't the app's own). Webhooks and crons don't use the session and are exempt; an app opts out with `[security] allow_cross_site_requests = true` in `easier.toml` ([manifest](manifest.md)).
5. **Apps are told the truth about the request.** The IAP overwrites `X-Forwarded-Host` (with the host the request was addressed to) and `X-Forwarded-Proto` (`https`), drops the `Forwarded` header, and sets `X-Easier-Actor-Type` (`user`, `anonymous`, `webhook` or `cron`) on every request. `X-Forwarded-For` arrives as the ALB left it: the ALB appends the address it saw connect, so only the **last** entry is trustworthy (a trusted-proxy count of 1); earlier entries are whatever the client sent.
6. **The control plane's own API** (`api.easier.sh`) sends `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` on every response a route doesn't set them on (answers are per person and some carry a raw token), and in production `Strict-Transport-Security: max-age=63072000; includeSubDomains` (the site's HSTS doesn't cover `api.`). Its HTML pages add a CSP, `X-Frame-Options: DENY` and `Referrer-Policy: same-origin` (`apps/control-plane/src/http/respond.ts`).

---

## 5. Cost, Resource & DoS Guardrails

Every App is bounded by hard ceilings configured at the Environment level:

| Guardrail | Default (Hosted Free/Team) | Default (BYOC Org) | Action on Breach |
| --- | --- | --- | --- |
| **Max Concurrency (serverless apps)** | 20 invocations in flight per app, 150 in all, per IAP task | 20 and 150 (`EASIER_APP_MAX_INFLIGHT`, `EASIER_LAMBDA_MAX_INFLIGHT` on the IAP) | Return HTTP `429 Too Many Requests` (the app's cap) or `503` (the task's) with `Retry-After` at the IAP, before the app is invoked |
| **Buffered Bodies and Responses** | 128 MB held in memory at once, across all apps, per IAP task; one app may hold 25% of it | 128 MB, 25% (`EASIER_BODY_BUFFER_MB`, `EASIER_BODY_BUFFER_APP_PERCENT`) | Return HTTP `503` with `Retry-After` for the request that would exceed the budget, `429` for an app over its share |
| **Request Timeout** | 30s (HTTP) / 15m (Job) | 60s (HTTP) / 15m (Job) | Terminate request cleanly |
| **Storage Quota** | 1 GB DB + 5 GB Files | 5 GB DB + 25 GB Files | Reject writes + alert owner |
| **Monthly Spend Soft Limit** | $5 | $10 | Notify owner (email/Slack) |
| **Monthly Spend Hard Limit** | $20 | $25 | Auto-sleep app + notify owner & admin |
| **Idle Auto-Sleep** | 15 minutes | 15 minutes | Scale compute to 0 |
| **Stale Auto-Archive** | 90 days unused | 90 days unused | Archive DB/files to S3 Glacier, release compute, keep 1-click restore |

**What the IAP enforces.** The IAP is one small task shared by every app, so the first two rows protect the other apps as much as the one that is busy:

- *Concurrency.* A serverless (Lambda) app may have 20 invocations in flight (per IAP task: two tasks allow 40), and an IAP task 150 in all. It bounds how much of the account's shared Lambda concurrency one app can use; there is no reserved concurrency per function (the account limit couldn't cover hundreds of apps). A slot is taken once the request body has been read and held until the response has been written, never while a client is still sending. Everything that reaches the app counts, whatever its path (`/__easier/…` paths the app serves too) or headers (a WebSocket upgrade is just a request to a Lambda); only what the IAP answers itself doesn't. Container apps aren't capped: their responses are streamed (SSE, long-polling, token streaming) and live as long as the viewer stays, and they don't use Lambda concurrency. Static sites aren't capped either (their files stream from S3 without buffering).
- *Bodies and responses.* A Lambda request is buffered whole (the body, its base64 form, the JSON event), so the IAP charges **4×** the memory held for the body to the 128 MB budget, **as the bytes arrive** (the buffer doubles as it fills and each growth is charged; a Content-Length reserves nothing, so a client that declares 4 MB and sends nothing holds almost nothing). The Lambda's response is buffered too (the payload, its parsed body, the decoded body): **3×** the payload Lambda returned is charged when it comes back, and given back when the response has been written; a slow reader has the write cut after 60 s. A webhook body (read to check its signature, at most 5 MB, on either tier) is charged 1×. One app can hold only a quarter of the budget: over it that app gets `429`, the others are unaffected. A body may stall for 30 s without a byte (`408` right then) and may take 5 minutes in all. A Lambda body is accepted up to 4 MiB, because base64 inflates it by a third inside the invocation event and Lambda's synchronous payload limit is 6 MB; a request whose event wouldn't fit gets `413`, never a silently cut body. Container apps' bodies are streamed and aren't counted.
- *Memory.* The IAP runs as two tasks of 1024 MB, each with `GOMEMLIMIT=800MiB` (80%), set in `infra/byoc/cloudformation/easier-dataplane.yaml`; the per-app cap is per task, so an app gets up to 40 requests in flight across both.
- *A silent control plane.* After 10 minutes without contact from the control plane the IAP stops serving apps that aren't public (503) and serves public apps as anonymous only (no session is read); see [IAP sync](operations/iap-sync.md#when-the-control-plane-is-unreachable).

*Important:* Because the IAP authenticates requests *before* forwarding or waking compute, unauthenticated bots on the internet cannot wake apps or exhaust app budgets.

---

## 6. Agent Safety Guardrails

When an AI coding agent operates via `easier-mcp` or a scoped CLI token:
- **Scoped Agent Tokens:** Agents use OAuth device/scoped tokens bound to the invoking user's permissions—never org-admin tokens.
- **Draft-Safe Default:** `deploy_app` always preserves existing visibility (or defaults to `private` for new apps).
- **Human-in-the-Loop Escalation:** By default, an agent **cannot** unilaterally:
  - Set visibility to `org` or `public`
  - Attach a Connector marked `approval: human-required`
  - Delete an app or drop its database
  Instead, the MCP tool returns `{ status: "approval_required", approval_url: "https://app.easier.dev/approve/apr_..." }` so the human reviews and confirms in 1 click.

---

## 7. Audit Logging & Admin Kill Switch

### Immutable Audit Log
Every control-plane and sensitive data-plane event is emitted in structured JSON (exportable to Datadog, Splunk, CloudTrail, or S3):
- `app.deployed` (who, git SHA / content hash, runtime tier, connectors attached, via CLI/MCP/Web)
- `app.share.updated` (who changed visibility or added/removed principals)
- `app.env.updated` (key names only, never secret values)
- `connector.invoked` (app_id, acting_user_email, connector_name, target operation, latency)
- `admin.app.quarantined` / `admin.app.resumed`

### Instant Kill Switch
From the Admin Dashboard or CLI (`easier admin quarantine <app-id>`), a security admin can **quarantine** any app in < 2 seconds:
1. IAP immediately stops routing traffic and returns a clean `451 / 503 App Paused by Administrator` page.
2. Active Lambda concurrency is set to `0` / Fargate service scaled to `0`.
3. All EventBridge cron schedules and Connector tokens for the app are disabled.
4. Data and logs remain intact in S3/CloudWatch for forensic inspection.
