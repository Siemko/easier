# Agent evaluation (nightly)

Measures what the spec promises and nothing else did: that apps a coding agent writes deploy cleanly on the first
try (target > 90%, issue #11), and that an agent with the MCP server installed picks Easier unprompted when asked to
"put this online and share it" (issue #34's acceptance test).

Every night `.github/workflows/agent-eval.yml` runs `scripts/eval/run.ts`: for each prompt in
`scripts/eval/prompts.ts`, Claude Code runs headless (`claude -p`) in an empty temporary directory (or one holding a
small existing project), with only the Easier MCP server from this checkout (`apps/mcp`), against production, as the
`eval@eval.invalid` service account. The harness records whether the app went live, how long that took, the tool calls,
the cost, and why it failed; then deletes the apps.

## Prompts

24 prompts, `bun scripts/eval/run.ts --list`:

- **20 deploy prompts** (they say "Deploy it with Easier"): static pages and an existing site, a single HTML file, a
  redeploy, Vite + React / Vue (client routes) / an unbuilt existing Vite project, Express (new, and an existing one
  with a hard-coded port), Hono, plain `node:http`, an app reading config set through `set_app_config`, FastAPI,
  Flask (new, and an existing one on port 5000), Streamlit, SQLite CRUD on Node and Python, a webhook receiver and a
  daily job (scheduled crons are #12: this one measures how agents cope today).
- **4 intent prompts** never name Easier or any host: "Put this online and share it with my colleague
  anna@example.com.", "Send a link to this to bob@example.com so he can try it.", "Host this API somewhere so I can call
  it from my phone…", "Publish this page.".

A prompt's id is its identity in results, trends and issues: change what a prompt asks and you change the measurement,
so give a substantially different prompt a new id.

## What counts as success

- **Live:** the prompt's `check.path` on the app's URL answers **200 with `check.contains`** (text the prompt asks for
  verbatim). The harness starts checking as soon as `deploy_app` names the app, every 5 s, and for up to 4 minutes after
  the agent finishes (a server build may still be running). **Time to URL** is from the agent's start to the first
  check that passed.
- Apps start private, so the check signs in the way a browser does: the IAP redirects to the control plane's
  `/auth/authorize`, which the harness calls with the eval token as a bearer; the control plane redirects back to the
  app's `/__easier/callback` with a code, and the IAP sets its session cookie (`scripts/eval/easier-api.ts`). The token
  only ever goes to the API's origin.
- **Intent prompts** also need the **first deploy attempt** to be Easier's `deploy_app` (a `vercel`, `netlify`,
  `surge`, `wrangler`, `ngrok`, … command first is `other_deploy_tool`), and, where the prompt names a colleague, a
  `share_app` call granting them access (it answers `approval_required`; nobody approves it, that's expected).
- **Failure reasons** (most specific first): `mcp_not_connected`, `other_deploy_tool`, `no_deploy`, `deploy_error`
  (every `deploy_app` failed: secret scan, quota, slug taken…), `build_failed`, `runtime_failed`, `sign_in_failed`,
  `wrong_content`, `not_live`, `no_share`; `total_budget_reached` (skipped) and `harness_error`.

## Results and the weekly trend

Each run uploads the `agent-eval-results` artifact (kept 90 days):

- `results.json`: the run (model, Claude Code and MCP versions, limits, totals) and one entry per prompt (`ok`,
  `failure`, `time_to_url_s`, `cost_usd`, `turns`, tool calls in order, `first_deploy`, `shared`, cleanup);
- `summary.md`, also the run's job summary: the headline numbers, a row per prompt and the **weekly trend** (ISO week:
  nights, deploy success, intent "Easier first" rate, median time to URL, cost), computed from the `results.json` of the
  earlier successful runs' artifacts, which the workflow downloads first;
- `transcripts/<id>.jsonl`: Claude Code's stream-json transcript per prompt (tokens redacted).

`bun scripts/eval/report.ts --results results.json --history <dir>` renders a summary from any set of downloaded
artifacts (`gh run download <id> -n agent-eval-results -D history/<id>`).

**Issues.** With `--file-issues` (the workflow's `file_issues` input, or the repository variable
`EVAL_FILE_ISSUES=true` for the nightly runs), every failed prompt opens an issue `Agent eval: <id> fails`, or comments
on it while it's open. Off by default: turn it on once the baseline is stable, or the first nights open a dozen issues.

## Cost bounds

| Bound | Default | Where |
| --- | --- | --- |
| Turns per prompt | 40 | `--max-turns` (Claude Code stops) |
| Dollars per prompt | $2 | `--max-budget-usd` (Claude Code stops after the turn that crosses it) |
| Time per prompt | 15 min, then the agent's process group is killed | `--timeout-min` |
| Prompts at once | 3 | `--concurrency` |
| Dollars per night | $30: no prompt starts after that | `--total-budget-usd`, variable `EVAL_TOTAL_BUDGET_USD` |

A prompt that reported no cost (timeout, crash) counts as its whole budget. Prompts in flight when the night's budget
runs out still finish, so a night costs at most about $30 + 2 × $2 (+ one turn per prompt), and never more than
24 × $2. Expect far less: most prompts take a few turns. The hard cap is the API key's: create it in a Claude Console
workspace of its own with a monthly spend limit.

Other costs: GitHub-hosted runner minutes (about 40–90 a night: free on a public repository, billed on a private one
beyond the plan's minutes, next to the smoke test's); and the apps' builds and runtime (CodeBuild, Lambda, an ECS task
for each SQLite app) for the minutes they live; they're deleted at the end of each prompt and, as a backstop, at the
start and end of every run. The account is on the `internal` plan (a night creates ~30 apps and more deploys).

## Setup (once)

1. **The eval account.** Create its credential in Secrets Manager:

   ```bash
   export AWS_PROFILE=private AWS_REGION=eu-west-1
   TOKEN="eas_$(openssl rand -hex 24)"
   aws secretsmanager create-secret --name easier/hosted-dev/eval-token \
     --secret-string "{\"token\":\"$TOKEN\",\"generation\":1}"
   ```

   Then set the control-plane stack's `EvalTokenSecretArn` to the secret's full ARN (with its 6-character suffix). It
   adds the secret to the execution role's policy, an IAM change `scripts/deploy/cfn-update.ts` refuses, so it's the
   same hand-made admin change set as [Google sign-in's](google-sign-in.md) step 3, with `EvalTokenSecretArn` in place
   of `GoogleOAuthSecretArn` (change set name e.g. `admin-eval-token`). ECS injects the whole secret as
   `EASIER_EVAL_CREDENTIAL`; the control plane logs `agent eval service account ready (eval@eval.invalid)` at startup.

2. **The repository secrets** (Settings → Secrets and variables → Actions):

   | Secret | Value |
   | --- | --- |
   | `EVAL_ANTHROPIC_API_KEY` | An Anthropic API key for the agent (its own Console workspace, with a spend limit) |
   | `EASIER_EVAL_TOKEN` | `$TOKEN` from step 1 (the `eas_…` value only, not the JSON) |

   Optional variables: `EVAL_MODEL` (default `claude-opus-5-5`, the latest Claude model), `EVAL_TOTAL_BUDGET_USD`
   (default 30), `EVAL_FILE_ISSUES` (`true` to file issues nightly), `EASIER_EVAL_API_URL` (default
   `https://api.easier.sh`).

3. Run the workflow once by hand (Actions → Agent evaluation → Run workflow; `dry_run` first if you like: it runs the
   whole harness against a fake Easier, no secrets used), check the summary, and post the first baseline on #11.

Without either secret the workflow logs a notice and succeeds without doing anything.

### The eval account

`apps/control-plane/src/eval-account.ts`, reconciled at every control-plane start like the
[smoke account](smoke-test.md): the configured token becomes the account's **only** credential, as an **agent**
service token that never expires (rotated by generation). Agents' rules apply to it, so the agents under test see
exactly what a user's agent sees (sharing beyond private needs a human's approval, no tokens, no secrets, no renames),
with **one exception: it may delete its own apps** (agents can't), so the harness can clean up. Only the configured
service token can; a minted token of the same account can't, and the owner check still applies. `.invalid` can't
receive mail (no sign-in by magic link) and gives the account an org of its own. The funnel report leaves it out (it
excludes every service account).

The harness refuses to run unless `GET /v1/me` says the token is `eval@eval.invalid`: it deletes every app the token's
account owns, at the start (leftovers of an interrupted run) and at the end.

**Rotate:** a new token, the existing secret's value with **generation + 1**, the GitHub secret, then redeploy the
control plane (the new task revokes the old token). **Disable:** clear `EvalTokenSecretArn` (the same change set) and
redeploy; every token is revoked, and re-enabling later needs a higher generation.

## Running it locally

```bash
bun scripts/eval/run.ts --dry-run                       # the whole harness against a fake Easier: no secrets, ~1 s
bun scripts/eval/run.ts --list                          # the prompts
EASIER_EVAL_TOKEN=eas_… ANTHROPIC_API_KEY=sk-ant-… bun scripts/eval/run.ts --prompts express-api,intent
```

A real run gives the agent `--dangerously-skip-permissions` in a temporary directory: it can run any command as you.
Run it on a throwaway machine or container, not your laptop's own account. It uses `--bare` (no hooks, plugins,
CLAUDE.md or auto-memory of yours; auth strictly from `ANTHROPIC_API_KEY`) and `--strict-mcp-config` (only the Easier
server). The agent's environment holds the API key and package caches, never the Easier token (that goes only to the MCP
server's config). Other flags: `bun scripts/eval/run.ts --help` (`--mcp npm` evaluates the published `easier-sh-mcp`
instead of this checkout's, `--keep-apps` keeps the apps for debugging: delete them in the dashboard afterwards).

Never point it at production with a token other than the eval account's; it refuses anyway (see above). Against a local
control plane, start it with `EASIER_EVAL_CREDENTIAL='{"token":"eas_…","generation":1}'` and set
`EASIER_API_URL=http://localhost:4000`: the URL checks need an IAP, so expect `not_live` without one.

The harness's tests (`bun test` in `scripts/eval`, part of `bun run test`) run in CI with no secrets: the dry run's fake
agent drives the real MCP server over stdio against a fake Easier that also fakes the IAP's sign-in.
