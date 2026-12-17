# easier-sh-mcp

A stdio [MCP](https://modelcontextprotocol.io) server that lets coding agents (Claude Code, Cursor, Codex, OpenCode,
Windsurf, VS Code, …) deploy, host, share, debug and roll back apps on [Easier](https://www.easier.sh). Ask your agent
to "put this online and share it with a colleague" and it uses these tools. A new app starts **private** (redeploying keeps its sharing); sharing an app with
someone, or widening access to your organization or the public, needs a human's approval.

Official [MCP registry](https://registry.modelcontextprotocol.io) name: `io.github.Siemko/easier` (listed from 0.1.3).

## Setup

1. Sign in at [www.easier.sh](https://www.easier.sh) and create an **agent token** (Settings → Create agent token).
2. Register the server with your agent, for example:

```bash
# Claude Code: the plugin adds the server and a deploy-and-share skill, and asks for the token
/plugin marketplace add Siemko/easier
/plugin install easier@easier

# Claude Code, server only
claude mcp add easier --scope user -e EASIER_AGENT_TOKEN=eas_… -- npx -y easier-sh-mcp

# Codex
codex mcp add easier --env EASIER_AGENT_TOKEN=eas_… -- npx -y easier-sh-mcp
```

Cursor (`~/.cursor/mcp.json`), Windsurf (`~/.codeium/windsurf/mcp_config.json`) and most other clients:

```json
{
  "mcpServers": {
    "easier": {
      "command": "npx",
      "args": ["-y", "easier-sh-mcp"],
      "env": { "EASIER_AGENT_TOKEN": "eas_…" }
    }
  }
}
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

Every agent, with one-click install links for Cursor and VS Code and an `AGENTS.md` / `CLAUDE.md` snippet for your
repositories: [Easier for coding agents](https://github.com/Siemko/easier/blob/main/docs/agents.md).

Requires Node.js 20 or later.

## Tools

| Tool | What it does |
| --- | --- |
| `list_environments` | Hosted / BYOC environments, policies and allowed connectors |
| `list_connectors` | Managed connectors and their usage docs (no credentials); `available: false` where they're coming soon (the hosted cloud, for now) |
| `read_env_schema` | The app's `.env.schema` declarations and which keys are set (never values) |
| `deploy_app` | Deploy, host or publish: secret scan, build and deploy a directory, `.html` file or inline files (a new app starts private; a redeploy keeps its sharing) |
| `get_app_status` | URL, state, sharing, releases, build progress, runtime state and whether the app is kept awake (always on; only its owner can change that) |
| `get_app_logs` | Redacted runtime, deploy and audit logs |
| `get_manifest_reference` | The `easier.toml` format: scheduled jobs (`[[crons]]`), webhooks, a static site's build, memory |
| `set_app_config` | Set non-sensitive config (a key must be declared `# @sensitive=false` in the app's `.env.schema`, else it counts as a secret and the refusal says what to add); refuses secret values |
| `share_app` | Share with a person by email, the organization or the public: answers `approval_required` with a link for a human to confirm; revoking applies at once |
| `rollback_app` | Roll back to a previous release |
| `get_usage` | Your plan (Free or Pro) and subscription status, its limits and how much of each is used |
| `list_templates` | Starter templates (prototype page, CSV dashboard, form → SQLite, webhook logger) and whether you can deploy each; with `template`, its files to customize |
| `deploy_template` | A new private app from a template (a fresh name unless you pass `name`; never an existing app), deployed in one step, with next steps for the user |

A call refused by a plan limit returns `error: "quota_exceeded"` with `limit`, `used`, `max`, `plan` and a `message`
to relay to the user (and `upgrade_url` when there is one: with `upgrade_plan: "pro"` it's the dashboard page where
the user can upgrade; agents can't change the plan).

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
