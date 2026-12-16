# Easier

**Deploy and share Small Software on AWS the way you share a Google Doc.**

Easier is an open-source platform that wraps AWS so people and their coding agents can deploy internal tools,
dashboards and prototypes, then share them with a colleague, a team or the public. Every app starts private.

> **Status: early.** The hosted service runs at [www.easier.sh](https://www.easier.sh) and is used in production by
> its authors, but expect rough edges and breaking changes. Static sites, server apps and SQLite apps are open to every
> account, within your plan's limits ([docs/operations/quotas.md](docs/operations/quotas.md)). Found a vulnerability?
> See [SECURITY.md](SECURITY.md); please don't open a public issue.

## Why

AI coding agents have made *building* bespoke software cheap: a sprint tracker, a KPI dashboard or an approval
workflow takes an afternoon. Deploying, securing and sharing it is still hard. AWS is built for Big Software (high
availability, autoscaling, VPCs, IAM graphs, always-on databases), which is a lot of overhead and baseline cost for a
tool used by 12 people.

**Small Software** is apps for 1–500 users. Easier keeps AWS underneath but gives it a small, opinionated surface:

- **Sharing like a Google Doc.** Private by default; share with a person, your organization or the public in one
  click or one command. Sign-in and access checks happen in front of the app, so the app has no auth code.
- **Scale to zero.** Small Software is idle most of the day; hosting 500 tools shouldn't mean 500 idle servers.
- **Safe for agent-written code.** Isolation, origin separation, least-privilege IAM and human approval for
  sensitive actions are enforced by the platform, not left to app authors.
- **Zero config to start.** Point the CLI at a folder, drop a zip in the browser, or let an agent call `deploy_app`.
  Add `easier.toml` only when you need jobs, webhooks or more resources.

## Try it

1. Sign in at [www.easier.sh](https://www.easier.sh) (magic link) and create a **CLI token** or an **agent token**
   in the dashboard.
2. Deploy from a terminal with the CLI ([`easier-sh`](https://www.npmjs.com/package/easier-sh), Node.js 20+):

   ```bash
   npm install -g easier-sh                          # or run any command as: npx easier-sh <command>
   curl -fsSL https://www.easier.sh/install.sh | sh  # or a standalone binary, no Node.js needed

   easier login --token eas_…
   easier deploy ./dist --name my-dashboard
   easier share my-dashboard colleague@example.com
   ```

3. Or from your coding agent with the MCP server ([`easier-sh-mcp`](https://www.npmjs.com/package/easier-sh-mcp);
   [MCP registry](https://registry.modelcontextprotocol.io) name `io.github.Siemko/easier`, listed from 0.1.3). Then
   "put this online and share it with Anna" is enough.

   **Claude Code**: the plugin adds the server and a *deploy and share* skill, and asks for your agent token:

   ```text
   /plugin marketplace add Siemko/easier
   /plugin install easier@easier
   ```

   From a shell: `claude plugin install easier --marketplace Siemko/easier`. Or the server only:
   `claude mcp add easier --scope user -e EASIER_AGENT_TOKEN=eas_… -- npx -y easier-sh-mcp`.

   **Codex**:

   ```bash
   codex mcp add easier --env EASIER_AGENT_TOKEN=eas_… -- npx -y easier-sh-mcp
   ```

   **Cursor** ([one-click install](https://cursor.com/en/install-mcp?name=easier&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImVhc2llci1zaC1tY3AiXSwiZW52Ijp7IkVBU0lFUl9BR0VOVF9UT0tFTiI6Ijx5b3VyLWFnZW50LXRva2VuPiJ9fQ%3D%3D),
   then put your token in `~/.cursor/mcp.json`), **Windsurf** (`~/.codeium/windsurf/mcp_config.json`) and most other
   clients:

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

   **OpenCode** (`opencode.json`):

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

   **VS Code**: [one-click install](https://vscode.dev/redirect/mcp/install?name=easier&inputs=%5B%7B%22type%22%3A%22promptString%22%2C%22id%22%3A%22easier_agent_token%22%2C%22description%22%3A%22Easier%20agent%20token%20%28www.easier.sh%20%E2%86%92%20Settings%29%22%2C%22password%22%3Atrue%7D%5D&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22easier-sh-mcp%22%5D%2C%22env%22%3A%7B%22EASIER_AGENT_TOKEN%22%3A%22%24%7Binput%3Aeasier_agent_token%7D%22%7D%7D)
   (it asks for the token).

   [Easier for coding agents](docs/agents.md) has every agent (Gemini CLI, Zed, Claude Desktop, …), a
   `.vscode/mcp.json` you can commit, and an `AGENTS.md` / `CLAUDE.md` snippet that tells agents in your repository to
   deploy and share with Easier. Agents can also read [www.easier.sh/llms.txt](https://www.easier.sh/llms.txt). See the
   [CLI](apps/cli/README.md) and [MCP server](apps/mcp/README.md) READMEs for every command and tool.

## What you get

| | |
| --- | --- |
| **Static sites** | Upload files; served from S3 through the identity-aware proxy. |
| **Server apps** | Built in the cloud (CodeBuild) from a `server.ts`, `index.js`, `app.py`, a Node `package.json` with no `build` script (a `start` script that runs a file, or a server dependency), Next.js in server mode, or a Python file (or `app/main.py`) importing a web framework; the cloud build never runs a `build` script, except for Next.js; run on AWS Lambda, one immutable version per release. |
| **SQLite apps** | One ECS Fargate task per app with `/data` on its own EFS access point and daily backups. Apps sleep after an hour without requests and wake on the next one, in about a minute. The owner can keep an app awake (the app's Settings in the dashboard, or `easier always-on <app> on`); it counts toward the plan's database apps awake at once. |
| **Sharing** | Private, specific people (user or editor), organization or public; access requests; one-click revoke. |
| **Agent tokens** | Agents can deploy, read logs, set non-secret config and roll back. Widening sharing needs a human's approval through a link; agents can't write secrets, mint tokens, or delete or rename apps. |
| **Secrets** | Set by humans only (dashboard or `easier env set`), redacted from logs; `deploy` scans files for secrets before uploading. |
| **Jobs and webhooks** | `[[crons]]` and `[[webhooks]]` in `easier.toml`. Webhook signatures are verified at the proxy before the app wakes; crons run on their schedules (EventBridge Scheduler, any time zone; [runbook](docs/operations/crons.md)) and on demand from the dashboard ("Run now"), with each run's outcome in the Jobs tab. |
| **GitHub** | Connect GitHub, then create an app from one of your repositories (private ones too) in **New app → GitHub**, or from **Settings → GitHub → Create app**, through the Easier GitHub App (an existing app can be linked from its Settings tab); pushes to its branch deploy it, and each pull request gets a preview app with the parent's sharing and a comment with its link. On for the hosted service; a self-hosted control plane turns it on by configuring its GitHub App ([docs/operations/github-app.md](docs/operations/github-app.md)). A repository whose `package.json` has a `build` script deploys only where static builds are enabled for the account ([docs/operations/lambda.md](docs/operations/lambda.md)); otherwise link a branch that holds the files to serve. |
| **Operations** | Release history and rollbacks, redacted runtime and audit logs, and a kill switch (`easier quarantine`). |
| **Plans and limits** | Each account has a plan; the free one allows 10 apps, 5 open pull request previews, 50 deploys a day, 300 build minutes a month, 1 GB of releases (each app keeps its last 10), 3 public apps and 3 database apps awake at once. See your usage in Settings, with `easier usage`, or the MCP tool `get_usage`; need more? [Request a higher limit](https://github.com/Siemko/easier/issues/new?template=limit-increase.yml) ([docs/operations/quotas.md](docs/operations/quotas.md)). |
| **Your own AWS account** | A CloudFormation template ([`infra/byoc`](infra/byoc/cloudformation)) runs the data plane in your account; the hosted control plane manages it through a role with an ExternalId. Early. |

## How it works

```mermaid
flowchart LR
  you["Dashboard · CLI · MCP agent"] -->|API| cp["Control plane<br/>api.easier.sh"]
  visitors["App users"] -->|"*.easierapps.online"| iap
  subgraph dp["Data plane: an AWS account (hosted or yours)"]
    iap["Identity-aware proxy (IAP)"] --> static["Static files (S3)"]
    iap --> lambda["Server apps (Lambda)"]
    iap --> ecs["SQLite apps (ECS Fargate + EFS)"]
    build["Builds (CodeBuild)"]
  end
  cp -->|"routes and sharing (sync stream)"| iap
  iap -->|"activity, wakes, sign-in codes"| cp
  cp -->|"assumed role"| build
  cp -->|"assumed role"| lambda
  cp -->|"assumed role"| ecs
```

- The **control plane** (TypeScript on Bun, Postgres) is the API behind the dashboard, CLI and MCP server: accounts,
  tokens, sharing, releases, builds, approvals and the audit log. It changes the data plane by assuming a scoped role
  in the environment's AWS account.
- The **IAP** (Go) sits in front of every app. It signs users in, enforces sharing, verifies webhooks, and passes the
  user's identity to the app in headers. It gets routes and access lists from the control plane over a stream and
  keeps serving from what it has if that stream drops.
- Each app gets its own origin under `easierapps.online`, a domain separate from `easier.sh`; server apps also get
  their own IAM role, and SQLite apps their own EFS access point. Every server app image is wrapped by the **runtime
  shim** (Go), which redacts secret values from its logs.

The design is described in [docs](#documentation); [02 — Architecture & AWS Mapping](docs/02-architecture-and-aws.md)
is the place to start.

## Repository layout

| Path | Contents |
| --- | --- |
| [`apps/control-plane`](apps/control-plane) | Control-plane API (Bun, TypeScript) |
| [`apps/web`](apps/web) | Dashboard and landing page at www.easier.sh (SolidJS, Vite) |
| [`apps/cli`](apps/cli) | CLI, npm `easier-sh` |
| [`apps/mcp`](apps/mcp) | MCP server, npm `easier-sh-mcp`; its MCP registry entry is [`apps/mcp/server.json`](apps/mcp/server.json) |
| [`plugins/easier`](plugins/easier) | Claude Code plugin (MCP server and deploy-and-share skill), listed by [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json) |
| [`services/iap`](services/iap) | Identity-aware proxy (Go) |
| [`services/runtime-shim`](services/runtime-shim) | Wrapper and proxy sidecar for app containers (Go) |
| [`packages/`](packages) | Shared TypeScript: `schema`, `aws-reconciler`, `varlock-bridge` |
| [`infra/`](infra) | CloudFormation for the control plane, the data plane (`byoc`) and the ops stack (alarms, CI roles) |
| [`scripts/`](scripts) | Deploy, release and operator tools, and the production smoke test |
| [`docs/`](docs) | Product docs, RFCs, design notes and operations runbooks |

## Development

Requires [Bun](https://bun.sh) 1.4+ and [Go](https://go.dev) 1.24+.

```bash
bun install          # install all workspace dependencies
bun run build        # build every package (TypeScript, Solid/Vite, Go IAP and runtime shim)
bun run typecheck    # tsc --noEmit and go vet ./... across the monorepo
bun run test         # all Bun and Go test suites via Turborepo
bun run dev          # control plane (:4000), Go IAP (:8080) and dashboard (:3000)
```

`bun run dev` uses a local SQLite database and a development sign-in. To point the MCP server at it, use
`"environment": { "EASIER_API_URL": "http://localhost:4000" }`; it then signs in as `EASIER_DEV_EMAIL` (default
`alice@acme.com`). The CLI takes the same `EASIER_API_URL`.

## Documentation

**Product and architecture** (the original specification; some parts describe plans rather than what exists today):

| Document | Focus |
| --- | --- |
| [01 — Product Vision & Scope](docs/01-product-vision.md) | The Small Software thesis, personas, journeys, scope and non-goals |
| [02 — Architecture & AWS Mapping](docs/02-architecture-and-aws.md) | Control plane vs. data plane, hosted and BYOC, AWS primitives, scale to zero, costs |
| [03 — Environments & Customization](docs/03-environments-and-customization.md) | Company AWS environments, BYOC onboarding, networking, connectors, guardrails |
| [04 — Auth & Google-Doc Sharing](docs/04-auth-and-sharing.md) | The IAP, SSO, sharing roles, origin and cookie isolation, webhooks |
| [05 — Security & Isolation](docs/05-security-and-isolation.md) | Threat model for agent-written code, isolation, build sandboxing, egress, spend caps |
| [06 — Interfaces & Developer/Agent UX](docs/06-interfaces-and-ux.md) | CLI, MCP server, `easier.toml`, dashboard, Git deploys |
| [07 — Roadmap & Open Questions](docs/07-roadmap-and-open-questions.md) | Phases, trade-offs, success metrics, open questions |

**RFCs** ([`docs/rfc`](docs/rfc)): [000 System architecture](docs/rfc/RFC-000-system-architecture.md) ·
[001 Data plane and BYOC](docs/rfc/RFC-001-data-plane-and-byoc.md) ·
[002 IAP, auth and sharing](docs/rfc/RFC-002-iap-auth-and-sharing.md) ·
[003 Secrets and connectors](docs/rfc/RFC-003-secrets-varlock-and-connectors.md) ·
[004 API, CLI, MCP and data model](docs/rfc/RFC-004-api-cli-mcp-and-data-model.md)

**Design notes** ([`docs/design`](docs/design)): [4b — SQLite apps on ECS Fargate + EFS](docs/design/4b-ecs-efs.md)

**Using Easier from coding agents**: [Easier for coding agents](docs/agents.md) (setup for every agent, the
`AGENTS.md` / `CLAUDE.md` snippet, `llms.txt`).

**Operations** ([`docs/operations`](docs/operations/README.md)): runbooks for the hosted deployment: deploys and
alerts, releases, incidents, tokens, the smoke test, Lambda and container apps, and publishing the CLI. How sign-in,
sessions and tokens work is in [Sign-in, tokens and sign-out](docs/operations/sign-in-and-tokens.md).

**Terms** used throughout: [Glossary](docs/glossary.md).

## Contributing

Issues and pull requests are welcome. For anything larger than a fix, please open an issue first so we can agree on
the approach. Before sending a pull request, run:

```bash
bun run typecheck
bun run test
```

If you change the dashboard, also run its end-to-end tests (Playwright with axe; they start their own control plane
and need Chromium: `bunx playwright install chromium`):

```bash
cd apps/web && bun run test:e2e
```

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the same checks, the build and the dashboard's
end-to-end tests on every pull request.

## Security

Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE).
