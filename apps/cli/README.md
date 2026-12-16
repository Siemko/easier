# easier-sh

The command-line client for [Easier](https://www.easier.sh): deploy, secure and share Small Software on AWS like a
Google Doc. Every app starts **private**; sharing it with a colleague, your organization or the public is one command.

## Install

```bash
npx easier-sh --help        # run without installing
npm install -g easier-sh    # installs the `easier` command
```

Requires Node.js 20 or later. Standalone binaries (no Node.js needed) are attached to each
[GitHub release](https://github.com/Siemko/easier/releases); `curl -fsSL https://www.easier.sh/install.sh | sh`
installs the right one for your machine.

## Quick start

1. Sign in at [www.easier.sh](https://www.easier.sh) and create a **CLI token** in the dashboard.
2. Sign in and deploy a folder:

```bash
easier login --token eas_…
easier deploy ./dist --name my-dashboard
easier share my-dashboard colleague@example.com
```

No app yet? Start from a template: `easier init` lists them, and `easier init prototype --deploy` writes a working
one-page app into `./prototype` and deploys it, private to you.

`deploy` scans the files for secrets before uploading. Server apps (a `server.ts`, `index.js`, `app.py`; a Node
`package.json` with no `build` script whose `start` script is `node <file>`, or that lists a server framework such as
express or hono and has a `start` script or `main` file; Next.js in server mode; a Python file importing flask, fastapi
or streamlit; its `app/main.py` too) are built in the cloud (never by a `build` script, except for Next.js); a release that may have been meant as a server but went out as static files
prints a warning; `deploy` waits for the build and prints its log tail if it fails.

## Commands

| Command | What it does |
| --- | --- |
| `easier login --token <token>` | Sign in with a token from the dashboard (or set `EASIER_TOKEN`) |
| `easier logout [--all [--agent-tokens]]` | Sign out here; `--all` signs out everywhere; `--agent-tokens` revokes agent tokens too |
| `easier tokens list` / `easier tokens revoke <prefix>` | List your sessions and tokens, revoke one by its prefix |
| `easier init [template] [dir] [--name <slug>] [--deploy]` | Write a starter template (prototype page, CSV dashboard, form → SQLite, webhook logger) into a folder; `--deploy` deploys it too. No template: list them |
| `easier deploy [dir\|file] [--name <slug>] [--yes]` | Secret scan and deploy (static or server app), private by default. The app's name: `--name`, else `name` in `easier.toml`, else the folder's name. It says which app before deploying; a name only `easier.toml` gives deploys over an app that already exists only if this folder deployed it before (remembered in the CLI's config dir, by the folder's real path and the API), with `--name <that app>` or with `--yes` |
| `easier apps` | Your apps and the apps shared with you |
| `easier whoami` / `easier usage` | Who you're signed in as; your plan (and subscription: renews, canceled, payment failed), its limits and how much of each you use |
| `easier share <app> <email> [--role user\|editor]` | Share with a colleague |
| `easier share <app> --org\|--public\|--private` | Change general access |
| `easier unshare <app> <email>` | Revoke a colleague's access |
| `easier logs <app>` | Redacted runtime and audit logs |
| `easier env set <app> KEY=VAL` | Store a secret for the app |
| `easier rollback <app> [release_id]` | Roll back to the previous (or a given) release |
| `easier always-on <app> [on\|off]` | Keep an app with a database awake (it never sleeps; it counts toward your plan's always-on apps, none on Free and one on Pro, and its database apps awake at once), or let it sleep when idle again; without `on`/`off`, show which. Owner only, not with an agent token |
| `easier quarantine <app>` / `easier resume <app>` | Kill switch: take an app offline and bring it back |
| `easier version` | Print the CLI version |

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `EASIER_TOKEN` | – | Token for `easier login` (instead of `--token`) |
| `EASIER_API_URL` | `https://api.easier.sh` | Control plane to talk to (e.g. `http://localhost:4000` for local development) |
| `EASIER_CONFIG_DIR` | `~/.config/easier` (if it exists), else `$XDG_CONFIG_HOME/easier` | Where the credentials file (`credentials.json`) and the folder → app record (`apps.json`) are kept |

## Links

- Agents: the MCP server [`easier-sh-mcp`](https://www.npmjs.com/package/easier-sh-mcp)
- Source, issues and security reports: [github.com/Siemko/easier](https://github.com/Siemko/easier)
- [Changelog](./CHANGELOG.md)

Licensed under the [Apache License 2.0](./LICENSE).
