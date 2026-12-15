# easier-sh-mcp

A stdio [MCP](https://modelcontextprotocol.io) server that lets coding agents (Claude Code, OpenCode, Codex, Cursor, …)
deploy, debug, share and roll back apps on [Easier](https://www.easier.sh). Apps start **private**; widening access
to your organization or the public needs a human's approval.

## Setup

1. Sign in at [www.easier.sh](https://www.easier.sh) and create an **agent token** in the dashboard (the dashboard
   also shows ready-made snippets for each agent).
2. Register the server with your agent, for example:

```bash
# Claude Code
claude mcp add easier --scope user -e EASIER_AGENT_TOKEN=eas_… -- npx -y easier-sh-mcp

# Codex
codex mcp add easier --env EASIER_AGENT_TOKEN=eas_… -- npx -y easier-sh-mcp
```

OpenCode (`opencode.json`):

```json
{
  "mcp": {
    "easier": {
      "type": "local",
      "command": ["npx", "-y", "easier-sh-mcp"],
      "environment": { "EASIER_AGENT_TOKEN": "eas_…" }
    }
  }
}
```

Requires Node.js 20 or later.

## Tools

| Tool | What it does |
| --- | --- |
| `list_environments` | Hosted / BYOC environments, policies and allowed connectors |
| `list_connectors` | Managed connectors and their usage docs (no credentials) |
| `read_env_schema` | The app's `.env.schema` declarations and which keys are set (never values) |
| `deploy_app` | Secret scan, build and deploy a directory or inline files as a private app |
| `get_app_status` | State, URL, sharing, releases, build progress, runtime state and whether the app is kept awake (always on; only its owner can change that) |
| `get_app_logs` | Redacted runtime, deploy and audit logs |
| `set_app_config` | Set non-sensitive config; refuses secret values |
| `share_app` | Share with people; widening to org/public asks a human to confirm |
| `rollback_app` | Roll back to a previous release |
| `get_usage` | Your plan's limits and how much of each is used |
| `list_templates` | Starter templates (prototype page, CSV dashboard, form → SQLite, webhook logger) and whether you can deploy each; with `template`, its files to customize |
| `deploy_template` | A new private app from a template in one step, with next steps for the user |

A call refused by a plan limit returns `error: "quota_exceeded"` with `limit`, `used`, `max`, `plan` and a `message`
to relay to the user (and `upgrade_url` when there is one).

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `EASIER_AGENT_TOKEN` | – | Agent token from the dashboard (required unless the API is local) |
| `EASIER_API_URL` | `https://api.easier.sh` | Control plane to talk to (e.g. `http://localhost:4000` for local development) |
| `EASIER_DEV_EMAIL` | `alice@acme.com` | Dev-only sign in, accepted only by a local control plane |

## Links

- Humans: the CLI [`easier-sh`](https://www.npmjs.com/package/easier-sh)
- Source, issues and security reports: [github.com/Siemko/easier](https://github.com/Siemko/easier)
- [Changelog](./CHANGELOG.md)

Licensed under the [Apache License 2.0](./LICENSE).
