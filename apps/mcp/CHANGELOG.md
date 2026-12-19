# Changelog: easier-sh-mcp

## 0.2.1

- `get_manifest_reference`: `[[webhooks]]` with `hmac-sha256` verification can be replayed (the signature has no
  time in it), so the reference tells apps to handle each delivery once, by the sender's delivery id.
- `list_connectors` says where connectors are coming soon (the hosted cloud, for now): the API answers
  `available: false` with none listed, and the description tells agents not to plan an app around one there.
- `get_manifest_reference` describes what the proxy now enforces: webhook and cron paths are matched exactly (allowed
  characters, no two spellings of one path, no webhook and cron on one path), which near-miss paths get 400, the 405
  for an unlisted method and the unsigned `GET` handshake, `X-Easier-Actor-Type`, and the refusal of cross-site
  writes with its `[security] allow_cross_site_requests` opt-out.

## 0.2.0

- **`get_manifest_reference`** (new): the `easier.toml` format, so an agent can write `[[crons]]` (name, schedule,
  optional timezone, path), `[[webhooks]]`, `build`, `[static] output` and `[resources] memory` on the first try
  instead of guessing from a refusal (#75). `deploy_app`'s description and the server instructions point to it, with a
  `[[crons]]` example. An invalid `easier.toml` is refused with `problems`, one plain line per field; keys Easier
  doesn't know are listed in the deploy's `manifest_warnings`.
- **`set_app_config`**: a key that isn't declared in the app's `.env.schema` counts as a secret, and the tool's description now says so (declare it `# @sensitive=false` above `KEY=`, deploy, then set it). The refusal for such a key lists the lines to add (`undeclared_keys`, `schema_snippet`) instead of only pointing at the human channel. Names that look like secrets (KEY, TOKEN, PASSWORD, DATABASE_URL…) get no snippet, only the human channel (`easier env set` or the Dashboard, `secrets_url`); the refusal also says a server app's new schema applies only once its build succeeded.
- **`deploy_app`**: Streamlit and Gradio apps run on containers (they need WebSockets) and are refused with `websocket_runtime_unavailable` where those aren't enabled.
- **`get_usage`** reports the subscription when billing is on (`billing`: active, past due with its grace period,
  ended; the period's end and whether it cancels) and the new `always_on_apps` limit. Refusals on the Free plan carry
  `upgrade_plan: "pro"` with `upgrade_url` pointing at the dashboard's upgrade.
- **`list_templates`**: the starter templates (a prototype page, a dashboard from a CSV, a form saving to SQLite, a
  webhook logger), whether the account can deploy each here, and with `template` one template's files (to customize
  and deploy with `deploy_app`).
- **`deploy_template`**: creates a new private app from a template and deploys it in one call (never over an existing
  app); returns the app, `next_steps` for the user and, for server templates, the build to wait for.

## 0.1.3

- **Agents reach for Easier when asked to deploy or share.** The server sends MCP `instructions` saying when to use
  it ("deploy", "host", "publish", "put online", "share with", "send a link to") and the usual flow. `deploy_app` and
  `share_app` descriptions name those intents too. Tool names are unchanged.
- `share_app` says what really happens: from an agent, sharing with a person, like widening to org or public, returns
  `approval_required` with a link for the user to open. It isn't an error and shouldn't be retried. Revoking applies
  at once.
- Tools have titles and `readOnlyHint` annotations; the server reports a title (`Easier`) and its website.
- Listed in the official MCP registry as `io.github.Siemko/easier` (`mcpName` in `package.json`, `server.json`).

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
