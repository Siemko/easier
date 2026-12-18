# 04 — Auth & Google-Doc-Style Sharing

Authentication and authorization are the #1 reason Small Software never leaves `localhost`. Implementing OAuth, session rotation, CSRF protection, and role checks for a 10-person tool is wasted work—and frequently done insecurely when written quickly by a user or AI agent.

Easier eliminates app-level auth boilerplate by putting an **Identity-Aware Proxy (IAP)** in front of every app and providing a **Google-Doc sharing model**.

---

## 1. The Sharing Model

Every App has an Access Control List (ACL) with the exact mental model of Google Docs.

### 1.1 Visibility Modes
1. **Restricted (Default on every new app):** Only explicitly added people and groups can open the app. On initial deploy, that is solely the creator.
2. **Organization ("Anyone at Acme Corp"):** Any authenticated user belonging to the Organization (verified via corporate SSO / domain) can access the app as a `user` (or `editor` if configured).
3. **Public ("Anyone with the link"):** Unauthenticated visitors can open the app. *Disabled by default in Enterprise/BYOC environments unless explicitly allowed by Environment policy.*

### 1.2 Roles
| Role | Open & Use App | View Logs / Status | Deploy Releases / Edit Env | Manage Sharing | Attach Sensitive Connectors / Delete |
| --- | :---: | :---: | :---: | :---: | :---: |
| **User** | Yes | No | No | No | No |
| **Editor** | Yes | Yes | Yes | Yes (up to `editor`) | No |
| **Owner** | Yes | Yes | Yes | Yes (full) | Yes |

*Organization Admins* implicitly hold emergency governance privileges (inspect metadata, view audit logs, revoke public links, pause/quarantine apps, transfer ownership if an employee leaves).

### 1.3 Principals
Access can be granted to:
- **Individual users** by email (`alice@acme.com`) — supports invite-before-signup.
- **Groups / Teams** synced from Google Workspace, Okta, or Microsoft Entra ID via **SCIM 2.0** (`group:design`, `group:eng-platform`). When someone leaves a team or the company, access is revoked automatically without touching the app.
- **Service Tokens** (optional scoped bearer tokens for automated scripts/CI hitting an app API).

---

## 2. Origin Isolation & Cookie Security (Critical)

Serving multiple user-authored apps under the same origin (e.g., `easier.app/app-a` and `easier.app/app-b`) is a fatal security flaw: arbitrary JS in App A could steal cookies, read `localStorage`, or hijack sessions for App B.

Easier enforces **strict per-app origin isolation**:
1. **Unique Subdomain per App:** Every app is served exclusively on its own origin:
   - Hosted: `https://<slug>.easierapps.online`
   - BYOC: `https://<slug>.apps.acme.com`
2. **Public Suffix List (PSL) Separation:** The Hosted app domain (`easierapps.online`) is a registrable domain separate from the Control Plane's `easier.sh`, so no app can set cookies on the Auth Broker or the API. Submitting it to the Mozilla Public Suffix List (issue #6) will also keep apps from setting domain-wide cookies on sibling apps; until then the IAP's `__Host-` session cookie can't be set or overwritten by another app.
3. **Host-Only App Session Cookies:** The Identity-Aware Proxy issues an `HttpOnly; Secure; SameSite=Lax` session cookie bound strictly to that single app's hostname (no `Domain=` attribute) and signed with a per-app derived HMAC/Ed25519 key.
4. **No Cross-App Credential Leakage:** Even if an attacker achieves full XSS inside App A, they cannot read the user's SSO session on the Auth Broker or pivot to App B.

---

## 3. Request & Authentication Flow

```text
Browser                    App IAP (Edge/Proxy)               Easier Auth Broker (auth.easier.dev)
  |                                |                                          |
  |-- GET https://kpi.apps.acme.com/ -------->|                               |
  |                                |-- Check host-only session cookie         |
  |                                |   (missing or expired)                   |
  |<-- 302 Redirect to Auth Broker + state + app_id --------------------------|
  |                                                                           |
  |-- Follow redirect to Auth Broker ---------------------------------------->|
  |                                           |-- Check SSO session (Okta/Google/Magic Link)
  |                                           |-- Evaluate ACL: Does user have access to app_id?
  |                                           |   - If NO: render "Request Access" page (1-click
  |                                           |     email/Slack ping to App Owner, just like Google Docs!)
  |                                           |   - If YES: issue short-lived single-use auth code (30s TTL)
  |<-- 302 Redirect to https://kpi.apps.acme.com/__easier/callback?code=... --|
  |                                |
  |-- GET /__easier/callback ----->|
  |                                |-- Exchange code with Auth Broker (backchannel)
  |                                |-- Set host-only HttpOnly cookie (app-scoped, e.g., 1h sliding / 12h max)
  |<-- 302 Redirect to / ----------|
  |                                |
  |-- GET / (with cookie) -------->|
  |                                |-- Verify cookie + cached ACL epoch (fast local check, <1ms)
  |                                |-- Strip client X-Easier-* headers
  |                                |-- Inject signed X-Easier-User-* headers + X-Easier-Assertion JWT
  |                                |-- Forward to App Runtime (waking it if asleep)
```

### Fast Revocation ("Kill Access Now")
When an owner removes a user from an app, or SCIM offboards an employee:
- The Control Plane increments the app's `acl_epoch` (and/or adds the user ID to a pushed revocation bloom/set synced to all Data Plane IAPs within seconds).
- The IAP checks the cached ACL epoch on every request; stale sessions are immediately rejected without waiting for cookie expiry.

### Consent Before an App Learns Who You Are
The Auth Broker's session cookie is `SameSite=Lax`, so it rides a top-level navigation from *any* site to `/auth/authorize`. Without a check, a page of any site could send a visitor with a live Easier session there and have the app they name handed their email address and name (the `X-Easier-User-*` headers) without the visitor doing anything. That holds however the visitor came by the app: it can be **public**, open to their **organization**, or shared with them **by email** (an owner can share with any address, with no acceptance and no notice, so a list of addresses would otherwise show which of them visit).

So, with a browser session, everyone **except the app's owner** is asked once per app. `GET /auth/authorize` renders a consent page unless the user owns the app or has already agreed:

> **Continue to `kpi.easierapps.online` as `ada@acme.com`?** *kpi* is open to anyone who visits it / is open to everyone in your organization / was shared with you. If you continue, the app will see your email address and name. [Continue] [Cancel]

- The wording follows why the user can open the app: public, organization-wide, or shared with them (a grant by user or invited email).
- **Continue** is a `POST /auth/consent`. It is refused unless `Origin` is the Control Plane's own origin **and** the form carries a token derived from the user's session and that app (a page on another site has neither). It then records the consent and issues the code, redirecting to the app's callback exactly as the GET would have. The consent and the code are written in **one transaction** that takes the user-row lock "sign out everywhere" takes and re-checks the session (it still exists, hasn't expired, belongs to the user's current `session_ver`). A POST paused past a sign-out everywhere therefore records nothing and issues no code (HTTP 401): the consent can't be brought back, and a fresh session isn't given a code silently.
- **Cancel** is a plain link back to the app's `return_to` with no code, so the IAP serves the anonymous view of a public app. Any other app has no anonymous view, so its Cancel goes to the dashboard.
- The consent is remembered per (user, app) in `app_sign_in_consents`, so a returning user is not asked again. "Sign out everywhere" deletes the user's consents.
- The page is never framed (`X-Frame-Options: DENY`) and its form may only redirect to the app's callback origin (CSP `form-action`).
- Signing in on the app's own sign-in page (email link or Google) is itself the user's act and is not interrupted by this page.
- **Bearer tokens skip it.** A request that presents its token in an `Authorization: Bearer` header (the CLI, the MCP server, an agent token, the eval harness and the end-to-end journey's `probeUrl`) is the holder acting on purpose: a page of another site can make a browser send the cookie, never that header. Only cookie sign-ins are asked. The check is `Session.viaBearer` (`http/context.ts`, `authenticate`).

`return_to` is always cleaned (`cleanReturnTo`): it must be a path in the app, else it becomes `/`. The rules are on the **path**: it starts with a single `/` (also once percent-decoded, up to four times), has no `.`/`..` segment, and no backslash or control character, raw or percent-encoded. Ordinary escapes pass in the path and the query (`/search?q=50%25+off`, `/p/caf%E9`, `/files?path=C%3A%5CUsers`); an encoded backslash inside the query string is harmless and allowed. A raw backslash or control character anywhere is refused.

### Reserved App Names
Apps share one parent domain (`easierapps.online`), so an app called `login` or `auth` could pose as part of the sign-in flow. These names can't be given to a new app or to a renamed one (`name_reserved`, HTTP 400): `www`, `api`, `app`, `apps`, `auth`, `login`, `signin`, `sign-in`, `signup`, `sign-up`, `log-in`, `logout`, `log-out`, `register`, `verify`, `password`, `reset`, `account`, `accounts`, `admin`, `dashboard`, `console`, `support`, `help`, `status`, `docs`, `mail`, `email`, `billing`, `security`, `abuse`, `oauth`, `sso`, `id`, `identity`, `easier`, `static`, `assets`, `cdn`. Apps that already have one keep it; once such an app is renamed away the name is released for good (a rename of the same app that was already in flight can't take it back: the exception is judged under the app's row lock).

### "Request Access" Flow
Just like Google Docs: when an authenticated colleague opens a private app link they don't have access to, they see a clean screen: *"You need access to `q3-sprint-board`. [Request access]"*. Clicking it notifies the app Owner (email / Slack / Dashboard) with 1-click **Approve as User** or **Approve as Editor**.

---

## 4. Identity Injection (Zero-Code User Awareness)

Apps never need to implement login UI or OAuth callbacks. The IAP strips any incoming client-supplied `X-Easier-*` headers and injects trusted headers on every authenticated request:

```http
X-Easier-User-Id: usr_01J9X8K2M4
X-Easier-User-Email: alice@acme.com
X-Easier-User-Name: Alice Chen
X-Easier-User-Role: editor
X-Easier-User-Groups: eng-platform,all-hands
X-Easier-Org-Id: org_acme
X-Easier-Assertion: <Ed25519-signed short-lived JWT with aud=app_id, exp=+60s>
```

- **Simple apps** just read `req.headers["x-easier-user-email"]` (safe because the app is only reachable through the IAP inside a private network / signed origin).
- **Defense-in-depth apps** (or apps using the optional `@easier/sdk` / `easier-py` package) verify `X-Easier-Assertion` against the Environment's public JWKS endpoint (`/.well-known/easier-jwks.json`).

Example in 4 lines of Python (FastAPI):
```python
@app.get("/api/me")
def whoami(request: Request):
    return {
        "email": request.headers["x-easier-user-email"],
        "role": request.headers["x-easier-user-role"],
    }
```

---

## 5. Handling Non-Human Traffic: Webhooks, Cron, & API Tokens

A real-world subtlety of Small Software: an app's **UI** should be private behind corporate SSO, while external services (GitHub, Stripe, Linear, Slack) need to `POST` webhooks to it—and scheduled cron jobs need to invoke it.

Easier handles this declaratively in `easier.toml`:

```toml
# Only these specific paths bypass human SSO login
[[webhooks]]
path = "/webhooks/github"
methods = ["POST"]
# Optional platform-verified signature check BEFORE waking the app!
verify = { type = "hmac-sha256", header = "X-Hub-Signature-256", secret_env = "GITHUB_WEBHOOK_SECRET", prefix = "sha256=" }

[[webhooks]]
path = "/webhooks/slack"
methods = ["POST"]
verify = { type = "slack-signing", secret_env = "SLACK_SIGNING_SECRET" }

[[crons]]
name = "daily-digest"
schedule = "cron(0 9 ? * MON-FRI *)"
timezone = "America/New_York"
path = "/__cron/daily-digest"
```

**Security Win:** Because the IAP verifies HMAC/Slack signatures *at the proxy layer* before forwarding:
1. Unauthenticated internet scanners cannot wake sleeping containers or DoS the app.
2. Cron routes (`/__cron/*`) only accept requests carrying an internal `X-Easier-Cron-Token` signed by EventBridge Scheduler + the Control Plane—never reachable from the public internet.
3. All other paths (`/*`) remain strictly locked behind Google-Doc auth.

**Replays:** a signature proves who sent a request, not when. `hmac-sha256` (GitHub's scheme) signs the body only, so a captured delivery can be sent again and still verifies: apps should handle each delivery once, keyed by the sender's delivery id (GitHub's `X-GitHub-Delivery`). `slack-signing` includes the timestamp in what it signs, and the IAP refuses one more than 5 minutes off.
