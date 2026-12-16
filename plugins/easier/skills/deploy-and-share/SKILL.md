---
name: deploy-and-share
description: Deploy, host or publish a web app, static site, dashboard, prototype or HTML file with Easier and share it with people. Use when the user asks to deploy, host, publish, ship, put online, go live, get a link or URL for what was built, share it with a colleague, teammate, client or team, send someone a link, make it public, or revoke access.
---

# Deploy and share with Easier

Easier puts an app online at its own HTTPS URL on AWS and shares it like a Google Doc. A new app starts **private**
(only its owner can open it); redeploying an existing app keeps the sharing it has. Sharing it with a person, the
user's organization or the public needs the user's confirmation. People it's shared with sign in with their email, so
the app needs no login code of its own.

Use the Easier MCP tools (`deploy_app`, `get_app_status`, `share_app`, `get_app_logs`, `rollback_app`, `get_usage`).
They come with this plugin. If they're missing, the agent token isn't set: ask the user to create one at
https://www.easier.sh (Settings → Create agent token) and enter it with `/plugin` → easier → Configure, then restart
the session.

## Deploy

1. **Build first** if the project has a build step (`npm run build`, `vite build`, …). Deploy the build output
   (`dist/`, `build/`, `out/`), not the source. A single `.html` file can be deployed directly.
2. **Server apps** deploy from the project folder. Easier builds them in the cloud. A folder is a server app when it has
   a root `server.ts`, `index.ts`, `server.js`, `index.js` or `app.py`; or a `package.json` with **no `build` script**
   whose `start` script is `node <file>` (also `bun`, `tsx`, `ts-node`) for a file in the folder, or that lists a server
   framework in `dependencies` (express, hono, fastify, koa, …) and has a `start` script or a `main` file (so
   `src/index.js` works); or Next.js in server mode (`next` in `dependencies`, no `output: "export"`); or a top-level
   `.py` file (or `app/main.py`) that imports flask, fastapi, streamlit, gradio, … (with a `requirements.txt` or
   `pyproject.toml`, or named `main.py`, `app.py`, `server.py`, `api.py`, …). A project with a `build` script (Vite,
   CRA, `tsc`, a Next export) is a static build, not a server: the server image never runs a `build` script (Next.js in
   server mode excepted), so a server that needs one (NestJS, `tsc` + `node dist/index.js`, SvelteKit's adapter-node)
   has to ship its built output **and remove the `build` script** (any build script keeps it a static build), or remove the build script and start the source with `bun src/index.ts`, or bring a `Dockerfile`. A Python entry in a subfolder (`backend/main.py`, `src/main.py`, `server/app.py`) isn't started: put it at the root as `main.py` or at `app/main.py`. Next.js with a static-server `start` (`serve out`, also `npx serve@latest out` or `… && serve out`) is a static export, not Next server mode. A Python app with a `pyproject.toml` and no `requirements.txt` (uv, Poetry) has its dependencies installed; a dependency pinned to a local `path` (or uv workspace member) must be in the deploy, `git`/`url` sources must be https without credentials, and an `index` pin (`[tool.uv.sources]` + `[[tool.uv.index]]`, Poetry `source`) needs a public index URL: otherwise `deploy_app` is refused (422) with what to do. Add a `requirements.txt` (with `--extra-index-url …` if needed) or bring a `Dockerfile` then. If `deploy_app` answers with a `warning`, the release went out as static files: if the project is
   meant to run as a server, do what the warning says and deploy again; if it is a static site, ignore it. The server
   must listen on the port in the `PORT` environment variable. An app that keeps
   data in SQLite opens the database at `EASIER_DB_PATH` (under `/data`, which persists and is backed up daily).
3. **No secrets in files.** Deploys are scanned and refused with `secret_leak_detected` if a key or token is
   hardcoded. Read secrets from environment variables and declare them in `.env.schema`. Only a human can set secret
   values (dashboard or `easier env set <app> KEY=value`), so tell the user which ones to set. Non-secret config
   (a greeting, a feature flag) you can set with `set_app_config`, once `.env.schema` declares the key with
   `# @sensitive=false` on the line above `KEY=` and that release has deployed: undeclared keys count as secrets.
4. Call `deploy_app` with `dir` (the folder or `.html` file) and a short `name` (lowercase, dashes). The same name
   again ships a new release of that app, with its sharing unchanged.
5. A static app is live when `deploy_app` returns. A server app answers `build.status: "building"`. Poll
   `get_app_status` every ~5 seconds until `build.status` is `succeeded`, or `failed` (read `build.error` and
   `get_app_logs`, fix, redeploy). Don't tell the user it's live before that.
6. Give the user the app's URL (`app.url`) and who can open it, from the `app.visibility` that `deploy_app` returned
   (and the grants `get_app_status` lists). Don't assume a redeployed app is private.

## Share

- **With a person:** `share_app` with `grant: { email, role: "user" }` (`"editor"` lets them edit and share it too).
- **With the organization or the public:** `share_app` with `visibility: "org"` or `"public"`.
- From an agent, both answer `status: "approval_required"` with an `approval_url`. That's expected, not an error. Don't
  retry. Give the user the link and ask them to open it and confirm. Then they send the app's URL to the people it's
  shared with. Easier doesn't email them.
- **Revoke:** `share_app` with `remove_email` applies at once. Send it, and any narrowing, in a call of its own: a call that also has a `grant` or widens
  visibility waits for approval, its `remove_email` is dropped and a narrowing in it waits too.
- **Back to private:** `visibility: "restricted"` applies at once and turns off org and public access, but the people
  the app is shared with keep it. For owner-only, also remove each of them with `remove_email` (`get_app_status`
  lists the grants).

## When something is refused

- `quota_exceeded`: relay the `message` (and `upgrade_url` if there is one). Don't retry until something was freed;
  `get_usage` shows the plan's limits.
- A preview app of a pull request follows its parent's sharing: share the parent app.
- Agents can't delete or rename apps, set secrets or keep a database app awake. Point the user to the dashboard at
  https://www.easier.sh or the `easier` CLI for those.
