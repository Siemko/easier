# 06 — Interfaces & Developer / Agent UX

Easier must feel effortless across three distinct workflows:
1. **Developers & Coding Agents** (CLI + MCP Server)
2. **Non-Technical Makers** (Web Dashboard + Drag-and-Drop / Zip Upload)
3. **Teams Using Git** (GitHub/GitLab Push + PR Previews)

All three interfaces compile down to the exact same Control Plane API and Release model.

---

## 1. Zero-Config Auto-Detection

Users should not have to write a Dockerfile or config file to deploy 90% of Small Software. When given a directory or repository, Easier inspects it in priority order:

| Detected Signature | Runtime Tier | Build & Run Strategy |
| --- | --- | --- |
| Single `.html` file or `index.html` without server files | `static` | Upload directly to S3 + CloudFront (< 3s). |
| `package.json` with Vite / Astro / CRA static output | `static` | `npm ci && npm run build` → publish `dist/` or `build/`. |
| `package.json` with Next.js / Remix / Express / Hono / Fastify | `serverless` (or `container` if WebSocket deps detected) | Install deps, build, wrap with Lambda Web Adapter on `$PORT`. |
| `pyproject.toml` / `requirements.txt` with Streamlit or Gradio | `container` | Auto-start `streamlit run` / `gradio` on `$PORT` (WebSockets supported). |
| `pyproject.toml` / `requirements.txt` with FastAPI / Flask / Django | `serverless` | Auto-start behind Lambda Web Adapter: the entry script is run as `__main__` with its `app.run(...)` / `uvicorn.run(...)` moved to `$PORT` when it has start-up code (`init_db()`, `if __name__ == "__main__":`), otherwise `uvicorn` (FastAPI, Starlette) / `gunicorn` (Flask, Django) serves `module:object`; the app object is found in the source, whatever the file or variable is called ([how](operations/lambda.md#how-python-apps-start)). |
| `go.mod` | `serverless` | Static Go binary compiled for `linux/arm64` + Lambda Web Adapter. |
| `Dockerfile` | `container` (or `serverless` if opted in) | Build OCI image via rootless BuildKit, run exposing `$PORT`. |

---

## 2. Optional Manifest (`easier.toml`)

Only needed when customizing storage, cron jobs, webhooks, connectors, or runtime overrides. Designed to be readable by both humans and LLMs:

```toml
name = "pr-turnaround-tracker"
env = "acme-internal"           # Optional; defaults to user's active Environment
runtime = "auto"                # auto | static | serverless | container

[resources]
memory = "512mb"                # 128mb | 256mb | 512mb | 1gb | 2gb
idle_timeout = "15m"

[storage]
database = "sqlite"             # none | sqlite | postgres
files = true                    # Provisions private S3 prefix + EASIER_FILES_* env

[connectors]
analytics = { use = "analytics-warehouse", reason = "Fetch weekly PR metrics" }
slack = { use = "slack-bot", reason = "Post Monday digest to #eng" }

[[webhooks]]
path = "/webhooks/github"
methods = ["POST"]
verify = { type = "hmac-sha256", header = "X-Hub-Signature-256", secret_env = "GITHUB_SECRET", prefix = "sha256=" }

[[crons]]
name = "monday-digest"
schedule = "cron(0 9 ? * MON *)"
timezone = "America/New_York"
path = "/__cron/monday-digest"
```

---

## 3. CLI (`easier`)

Installed via Homebrew / `npm` / single Go or Rust binary (`brew install easier`).

### Core Commands
```bash
# Authenticate via browser SSO (Google / Okta / GitHub)
easier login

# Deploy current directory (creates app on first run, defaults to Private)
easier deploy
# Output:
#   Detected: Python (FastAPI) -> serverless runtime
#   Provisioned: SQLite database (S3-backed)
#   Live (Private - only you): https://pr-turnaround-tracker.apps.acme.com
#   Share it: easier share alice@acme.com   or   easier share --org

# Google-Doc-style sharing from the terminal
easier share alice@acme.com                   # Grant User role
easier share bob@acme.com --role editor       # Grant Editor role
easier share group:eng-platform               # Grant SCIM/SSO group
easier share --org                            # Anyone in org can use
easier unshare alice@acme.com
easier share list

# Secrets & env vars (written directly to Environment Secrets Manager)
easier env set GITHUB_SECRET=whsec_...
easier env list                               # Shows keys only, never values

# Observability & debugging
easier logs --follow
easier status                                 # Wake state, URL, DB size, MTD cost
easier rollback                               # Instant rollback to previous release

# Database & file utilities
easier db download ./backup.sqlite            # Pull SQLite snapshot locally
easier db shell                               # Ephemeral read-only query shell (if allowed)

# Eject to raw AWS (anti-lock-in escape hatch)
easier eject --format cdk                     # Exports standalone CDK/Terraform + Dockerfile
```

---

## 4. Agent MCP Server (`easier-mcp`)

Coding agents (OpenCode, Claude Code, Cursor, Codex) connect to Easier via a first-class MCP server (`npx -y easier-sh-mcp`, published on npm as [`easier-sh-mcp`](https://www.npmjs.com/package/easier-sh-mcp) with the official MCP registry name `io.github.Siemko/easier`, listed from 0.1.3; a remote streamable HTTP MCP with OAuth is planned). Setup for each agent, the Claude Code plugin and an `AGENTS.md` snippet: [Easier for coding agents](agents.md).

### Exposed Tools
| Tool | Inputs | Behavior & Safety |
| --- | --- | --- |
| `list_environments` | `{}` | Lists available Environments, policies, and allowed Connectors so the agent writes valid `easier.toml` on the first try. |
| `list_connectors` | `{ env? }` | Returns available Connectors, their types (SQL/HTTP), and usage docs/schemas (without any credentials!). |
| `deploy_app` | `{ path, name?, env? }` | Packages & deploys local directory; streams build logs; returns live URL, detected runtime, and visibility. Always safe (defaults to Private). |
| `get_app_logs` | `{ app, since?, limit?, level? }` | Returns structured recent stdout/stderr/HTTP logs so the agent can self-heal runtime bugs. |
| `get_app_status` | `{ app }` | Returns health, wake state, current release, cron run history, and MTD spend. |
| `set_app_env` | `{ app, vars }` | Sets non-secret config vars; rejects setting values that look like raw corporate secrets when a Connector exists. |
| `share_app` | `{ app, grant, role }` | Applies share grant OR returns an `approval_url` for the human when policy requires human confirmation for widening access. |
| `rollback_app` | `{ app, release_id? }` | Reverts to a previous healthy release. |

### Agent Loop Experience
Because `deploy_app` and `get_app_logs` work in one tight loop, an agent can:
1. Discover company Connectors (`list_connectors`).
2. Write the app + `easier.toml`.
3. Call `deploy_app`.
4. Smoke-test or check `get_app_logs`, fix any runtime error, redeploy.
5. Hand the user a working, private HTTPS URL + a 1-click approval link to share with the team.

---

## 5. Web Dashboard & Non-Technical Flows

Designed to feel closer to **Google Drive / Notion** than the AWS Console.

### 5.1 Home ("My Apps" & "Shared with Me")
- Clean grid/list of apps with live status dot (`Awake`, `Sleeping`, `Building`, `Paused`), last accessed time, visibility badge (`Private`, `3 people`, `Acme Corp`), and owner avatar.
- Prominent **"+ New App"** button with three zero-friction paths:
  1. **Drop a folder, `.zip`, or `.html` file** (ideal for non-technical users with AI-generated artifacts).
  2. **Connect a GitHub / GitLab repo** (auto-deploys on push to `main`; optional PR preview URLs that inherit the app's ACL so previews are never accidentally public!).
  3. **Deploy via CLI / AI Agent** (shows copy-paste `easier deploy` and MCP setup snippet).

### 5.2 The Google-Doc Share Modal
Clicking **Share** on any app opens a familiar modal:
- **Add people or groups:** Autocomplete powered by org SSO/SCIM directory + role selector (`User` / `Editor`).
- **People with access:** List of current principals with inline role dropdown and `Remove`.
- **General access:**
  - `Restricted` — Only people added can open.
  - `Anyone at Acme Corp` — Anyone signed in with `@acme.com`.
  - `Anyone with the link` — *(Grayed out with tooltip "Disabled by Acme security policy" if forbidden by Environment policy).*
- **Copy link** button.

### 5.3 App Detail View
Tabbed, minimalist interface—zero AWS jargon:
- **Overview:** Live URL, Wake/Sleep status, quick Share button, attached Connectors, MTD spend meter (`$0.14 / $25.00 cap`).
- **Releases:** Timeline of deploys (author, timestamp, source commit/upload) with **1-click Rollback**.
- **Data:** Built-in SQLite table browser + "Download `.sqlite` backup" + File storage browser.
- **Jobs & Webhooks:** Cron schedules with last run status + "Run now" button; verified webhook URLs.
- **Settings:** Environment variables (masked), custom subdomain slug, idle timeout, transfer ownership, delete app.
- **Logs:** Live-tailing filterable logs (HTTP requests + app stdout/stderr).

### 5.4 Org Admin Console (BYOC / Team Tier)
- **Environments:** Health status of linked AWS accounts, template version, budget burn.
- **All Apps Inventory:** Searchable directory of every Small Software app in the company (owner, visibility, last used, monthly cost, attached Connectors) with 1-click **Quarantine** or **Transfer Owner**.
- **Connectors & Approvals:** Create Connectors, review pending agent/user requests for sensitive Connector access.
- **Audit Log:** Filterable stream + SIEM export settings.
