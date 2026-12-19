# Changelog: easier-sh (CLI)

## 0.2.1

- A name Easier keeps for its own pages (`name_reserved`: `app`, `api`, `admin`, `dashboard`, `docs` and a few more,
  which `deploy` can pick up from the folder's name) and an invalid `easier.toml` (`invalid_manifest`, one line per
  problem) print the server's explanation instead of raw JSON.

## 0.2.0

- A deploy of a Streamlit or Gradio app that can't run here (no containers for the account) shows the server's explanation (`websocket_runtime_unavailable`), and so do the other container refusals (`persistent_storage_unavailable`, `container_runtime_unavailable`) and a refused `set_app_config` (`sensitive_keys_require_human_channel`).
- A deploy refused with `unsupported_python_dependency` (a `pyproject.toml` dependency the builder can't install: a local path that isn't in the deploy, a git or URL source with credentials, an unusable index) shows the server's explanation instead of raw JSON.
- **`easier usage` / `easier whoami`** show the subscription next to the plan (Pro renewing or canceled on a date, a
  failed payment with the date Pro limits last until, an ended subscription) and, on Free with billing on, where to
  upgrade (`Upgrade to Pro: …`). The new `always_on_apps` limit is listed with the others.
- **`easier init [template] [dir]`**: start from a template (a prototype page, a dashboard from a CSV, a form saving
  to SQLite, a webhook logger). It writes the files into a folder (`./<template>` by default, which must be empty)
  with the app's name in `easier.toml` (a fresh `<template>-xxxx`, or `--name`); `--deploy` deploys it right away.
  `easier init` alone lists the templates. Works signed out (only `--deploy` needs a sign-in).
- **`deploy` reads the app's name from `easier.toml`** (`name = "…"` or `name = '…'`) when `--name` isn't given,
  before falling back to the folder's name. **Behaviour change:** `deploy` now prints which app it deploys to (and
  whether it's new) before deploying, and when only `easier.toml` names the app and that app already exists (a copied
  folder, a cloned repo), it refuses instead of replacing the app's live release: "easier.toml names an existing app
  X; deploy with --name X to update it". `--name X` or `--yes` deploys over it.
- **The CLI remembers which app each folder deployed to**, in its config dir (`apps.json` next to `credentials.json`,
  written atomically with 0600 permissions; the app's id and slug, keyed by the folder's real path and the API's
  origin; no token). When easier.toml names an existing app that this same folder deployed before, on the same API,
  `deploy` updates it without asking, so `easier init` → `easier deploy` → edit → `easier deploy` just works. A cloned
  repo, a copied folder (another real path) or another API is still refused as above. Nothing is kept in the folder
  itself, so a repository can't carry a record that skips the check.
- The config dir follows `$XDG_CONFIG_HOME` (`$XDG_CONFIG_HOME/easier`) when `~/.config/easier` doesn't exist yet;
  `EASIER_CONFIG_DIR` still wins, and an existing `~/.config/easier` stays where it is.
- `init --name` checks the name the way the API names apps (lowercase letters, digits and dashes, at most 42
  characters) and suggests one that is.

## 0.1.2

- **`easier usage`**: your plan's limits and how much of each you use. **`easier whoami`**: who you're signed in as,
  with which kind of token, plus the same usage. A deploy or share refused by a plan limit prints the reason (which
  limit, your usage) and the link where you can ask for a higher limit.
- **`easier always-on <app> on|off`**: keep an app with a database awake (it never sleeps, and counts toward your
  plan's database apps awake at once, so it can be refused at that limit), or let it sleep when idle again.
  `easier always-on <app>` shows which. Only the owner can change it; agent tokens are refused.
- A deploy whose upload took too long prints the server's explanation (what can cause it, what to do) instead of the
  raw response.
- **Changed (server side):** apps now live at `https://<app>.easierapps.online`. Links to the old
  `https://<app>.apps.easier.sh` addresses no longer work; the CLI prints the new address after each deploy.

## 0.1.1

- **Production by default.** The CLI talks to `https://api.easier.sh` (0.1.0 defaulted to a local control plane);
  `EASIER_API_URL` still overrides it.
- **Sign in with a token**: `easier login --token <token>` (or `EASIER_TOKEN`), with a token created in the
  dashboard. `easier login --email` is now for a local development control plane only.
- **Sign out**: `easier logout` revokes this CLI's token; `easier logout --all` signs you out everywhere (browser
  sessions, CLI tokens, app sessions); `--agent-tokens` revokes agent tokens too.
- **Tokens**: `easier tokens list` shows your sessions and tokens (prefix, kind, expiry, last use);
  `easier tokens revoke <prefix>` revokes one.
- **Clear messages for expired or revoked tokens**, saying which kind expired and where to create a new one.
- **Rollback**: `easier rollback <app> [release_id]` goes back to the previous (or a given) release, and waits until
  an app with persistent storage runs it.
- **Server apps**: `deploy` waits for the cloud build (AWS Lambda or Amazon ECS), shows its progress and prints the
  end of the build log when it fails; build output is stripped of terminal control sequences.
- Binary files (images, fonts, archives) upload intact.
- `easier version` reports the package version.
- Declares Node.js 20+ (`engines`), ships a README, license and this changelog.

## 0.1.0

- First release: `login`, `deploy`, `apps`, `share` / `unshare`, `logs`, `env set`, `quarantine` / `resume`.
