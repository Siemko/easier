# Easier for coding agents

Connect Easier to your coding agent once. After that, "put this online" or "share it with Anna" is enough: the agent
deploys the app to its own HTTPS URL and shares it. New apps start **private**, and the agent can't widen sharing without
you. Giving a person access, or opening an app to your organization or the public, needs your confirmation through a
link.

Agents talk to Easier through the MCP server [`easier-sh-mcp`](https://www.npmjs.com/package/easier-sh-mcp) (stdio,
Node.js 20+). Its name in the official [MCP registry](https://registry.modelcontextprotocol.io) is
`io.github.Siemko/easier` (listed from 0.1.3). Its tools are listed in the [MCP server README](../apps/mcp/README.md#tools).

- [1. Create an agent token](#1-create-an-agent-token)
- [2. Connect your agent](#2-connect-your-agent): [Claude Code](#claude-code) · [Cursor](#cursor) · [Codex](#codex) ·
  [OpenCode](#opencode) · [Windsurf](#windsurf) · [VS Code](#vs-code-github-copilot) · [Gemini CLI](#gemini-cli) ·
  [Zed](#zed) · [Claude Desktop](#claude-desktop) · [Any MCP client](#any-mcp-client)
- [3. Tell your agent to use Easier](#3-tell-your-agent-to-use-easier-agentsmd--claudemd)
- [Check that it works](#check-that-it-works)
- [What agents can and can't do](#what-agents-can-and-cant-do)
- [Docs for agents: llms.txt](#docs-for-agents-llmstxt)

## 1. Create an agent token

Sign in at [www.easier.sh](https://www.easier.sh) (magic link or Google), open **Settings** and choose **Create agent
token**. The token starts with `eas_`. In the snippets below, replace `<your-agent-token>` with it. The
**Connect your agent** section of [www.easier.sh](https://www.easier.sh) shows the same snippets.

An agent token can deploy, read logs and status, set non-secret config, roll back and ask for sharing. It can't set
secrets, mint tokens, delete or rename apps, or approve its own sharing requests. Revoke it in Settings at any time.

## 2. Connect your agent

### Claude Code

**Plugin (recommended).** It adds the MCP server and a *deploy and share* skill that tells Claude when and how to use
it. Claude Code asks for your agent token when you enable it and keeps it in its credential store:

```text
/plugin marketplace add Siemko/easier
/plugin install easier@easier
```

From a shell, `claude plugin install easier --marketplace Siemko/easier` does both in one step. To
change the token later: `/plugin` → easier → Configure.

**Or only the MCP server:**

```bash
claude mcp add easier --scope user -e EASIER_AGENT_TOKEN=<your-agent-token> -- npx -y easier-sh-mcp
claude mcp list   # check that it's connected
```

### Cursor

[Add to Cursor](https://cursor.com/en/install-mcp?name=easier&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImVhc2llci1zaC1tY3AiXSwiZW52Ijp7IkVBU0lFUl9BR0VOVF9UT0tFTiI6Ijx5b3VyLWFnZW50LXRva2VuPiJ9fQ%3D%3D)
installs the server with a placeholder token: replace `<your-agent-token>` in `~/.cursor/mcp.json` afterwards. Or
add it by hand to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project; keep the token out of git):

```json
{
  "mcpServers": {
    "easier": {
      "command": "npx",
      "args": ["-y", "easier-sh-mcp"],
      "env": { "EASIER_AGENT_TOKEN": "<your-agent-token>" }
    }
  }
}
```

### Codex

```bash
codex mcp add easier --env EASIER_AGENT_TOKEN=<your-agent-token> -- npx -y easier-sh-mcp
```

Or in `~/.codex/config.toml`:

```toml
[mcp_servers.easier]
command = "npx"
args = ["-y", "easier-sh-mcp"]
env = { EASIER_AGENT_TOKEN = "<your-agent-token>" }
```

### OpenCode

In `~/.config/opencode/opencode.json` (all projects) or `opencode.json` in a project:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "easier": {
      "type": "local",
      "command": ["npx", "-y", "easier-sh-mcp"],
      "environment": { "EASIER_AGENT_TOKEN": "<your-agent-token>" },
      "enabled": true
    }
  }
}
```

### Windsurf

In `~/.codeium/windsurf/mcp_config.json` (or Windsurf Settings → Cascade → MCP servers → View raw config):

```json
{
  "mcpServers": {
    "easier": {
      "command": "npx",
      "args": ["-y", "easier-sh-mcp"],
      "env": { "EASIER_AGENT_TOKEN": "<your-agent-token>" }
    }
  }
}
```

### VS Code (GitHub Copilot)

[Install in VS Code](https://vscode.dev/redirect/mcp/install?name=easier&inputs=%5B%7B%22type%22%3A%22promptString%22%2C%22id%22%3A%22easier_agent_token%22%2C%22description%22%3A%22Easier%20agent%20token%20%28www.easier.sh%20%E2%86%92%20Settings%29%22%2C%22password%22%3Atrue%7D%5D&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22easier-sh-mcp%22%5D%2C%22env%22%3A%7B%22EASIER_AGENT_TOKEN%22%3A%22%24%7Binput%3Aeasier_agent_token%7D%22%7D%7D)
asks for the token when the server first starts and keeps it in VS Code's secret storage. To share the setup with
your team, commit this `.vscode/mcp.json`. It has no token in it, and each person is asked for their own:

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "easier_agent_token",
      "description": "Easier agent token (www.easier.sh → Settings)",
      "password": true
    }
  ],
  "servers": {
    "easier": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "easier-sh-mcp"],
      "env": { "EASIER_AGENT_TOKEN": "${input:easier_agent_token}" }
    }
  }
}
```

### Gemini CLI

In `~/.gemini/settings.json`, then check with `/mcp` inside Gemini CLI:

```json
{
  "mcpServers": {
    "easier": {
      "command": "npx",
      "args": ["-y", "easier-sh-mcp"],
      "env": { "EASIER_AGENT_TOKEN": "<your-agent-token>" }
    }
  }
}
```

### Zed

In `~/.config/zed/settings.json`:

```json
{
  "context_servers": {
    "easier": {
      "command": "npx",
      "args": ["-y", "easier-sh-mcp"],
      "env": { "EASIER_AGENT_TOKEN": "<your-agent-token>" }
    }
  }
}
```

### Claude Desktop

Settings → Developer → Edit Config, then add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "easier": {
      "command": "npx",
      "args": ["-y", "easier-sh-mcp"],
      "env": { "EASIER_AGENT_TOKEN": "<your-agent-token>" }
    }
  }
}
```

### Any MCP client

Run the stdio server with the token in its environment: `EASIER_AGENT_TOKEN=<your-agent-token> npx -y easier-sh-mcp`.
Most clients accept the `mcpServers` shape above. Clients that install from the MCP registry find it as
`io.github.Siemko/easier` (listed from 0.1.3).

## 3. Tell your agent to use Easier (AGENTS.md / CLAUDE.md)

With the server connected, agents already pick Easier for "deploy", "host", "publish", "share with" and "send a link
to". To make it explicit for a project, and to give agents without the server a fallback, paste this into the
project's `AGENTS.md` (Codex, Cursor, OpenCode, Windsurf, Zed and others read it) or `CLAUDE.md` (Claude Code):

```markdown
## Deploying and sharing

To deploy, host or publish this app, or to share it with someone, use Easier (https://www.easier.sh):

- Use the Easier MCP tools. Build first, then call `deploy_app` with the build output folder (e.g. `./dist`), or the
  project folder for a server app, and the name `my-app`. Deploying again with the same name ships a new release.
- For a server app, poll `get_app_status` until `build.status` is `succeeded` before saying it's live.
- To share, call `share_app` with the person's email, or `visibility: "org"` / `"public"`. It returns an
  `approval_url`: give it to me to confirm, then send the app's URL to the people it's shared with.
- Never hardcode secrets: read them from environment variables, declare them in `.env.schema`, and ask me to set the
  values (`easier env set my-app KEY=value`).
- Without the MCP tools, ask me to run the CLI: `npx easier-sh deploy ./dist --name my-app`, then
  `npx easier-sh share my-app colleague@example.com`.
```

Replace `my-app` and `./dist` with your app's name and build folder.

## Check that it works

In a project with something to deploy (even a single `index.html`), start a fresh session and ask:

> Put this online and share it with a colleague at colleague@example.com.

The agent should call `deploy_app`, then `share_app`, and give you an approval link and the app's URL. Open the
approval link to confirm, then send your colleague the URL. They sign in with that email to open the app.

## What agents can and can't do

| Agents can | Only you can |
| --- | --- |
| Deploy static sites and server apps (a new app is private; a redeploy keeps its sharing) | Confirm sharing with a person, your organization or the public |
| Read status, build progress and redacted logs | Set secrets (dashboard or `easier env set`) |
| Set non-secret config | Create or revoke tokens |
| Roll back to an earlier release | Delete or rename apps, keep a database app awake |
| Revoke someone's access, turn off org or public access | Approve the agent's sharing requests |

A call refused by a plan limit returns `quota_exceeded` with a message for you; `get_usage` shows the limits
([quotas](operations/quotas.md)).

## Docs for agents: llms.txt

[www.easier.sh/llms.txt](https://www.easier.sh/llms.txt) is a short index for agents and LLMs.
[www.easier.sh/llms-full.txt](https://www.easier.sh/llms-full.txt) has everything an agent needs in one file: when to
use Easier, setup for each agent, the tools and the deploy-and-share flow. The sources are
[`apps/web/public/llms.txt`](../apps/web/public/llms.txt) and [`llms-full.txt`](../apps/web/public/llms-full.txt).
