# Changelog: easier-sh-mcp

## Unreleased

- **`list_templates`**: the starter templates (a prototype page, a dashboard from a CSV, a form saving to SQLite, a
  webhook logger), whether the account can deploy each here, and with `template` one template's files (to customize
  and deploy with `deploy_app`).
- **`deploy_template`**: creates a new private app from a template and deploys it in one call (never over an existing
  app); returns the app, `next_steps` for the user and, for server templates, the build to wait for.

## 0.1.2

- **`get_usage`**: the account's plan and, per limit, how much is used and the maximum. A call refused by a plan
  limit returns `quota_exceeded` with the limit, usage and a message to relay to the user.
- `get_app_status` tells the agent about `app.always_on` (an app with a database the owner keeps awake) and that only
  the owner can change it (dashboard or `easier always-on`); there is no tool for it.

## 0.1.1

- **Production by default.** The server talks to `https://api.easier.sh` (0.1.0 defaulted to a local control plane)
  and requires `EASIER_AGENT_TOKEN` there; it exits with a message saying where to create one when it's missing.
  The dev sign in (`EASIER_DEV_EMAIL`) only works against a local control plane.
- **Server apps**: `deploy_app` tells the agent the release isn't live until its build finishes, and
  `get_app_status` returns the build (`queued` … `succeeded` / `failed`) and, for apps using SQLite, the runtime
  state. `rollback_app` reports `pending` until such an app runs the release.
- Binary files (images, fonts, archives) upload intact.
- Reports its package version to the agent.
- Declares Node.js 20+ (`engines`), ships a README, license and this changelog.

## 0.1.0

- First release: nine tools (`list_environments`, `list_connectors`, `read_env_schema`, `deploy_app`,
  `get_app_logs`, `get_app_status`, `set_app_config`, `share_app`, `rollback_app`).
