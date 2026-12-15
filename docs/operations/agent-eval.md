# Agent evaluation (nightly)

Measures what the spec promises and nothing else did: that apps a coding agent writes deploy cleanly on the first
try (target > 90%, issue #11), and that an agent with the MCP server installed picks Easier unprompted when asked to
"put this online and share it" (issue #34's acceptance test).

Every night `.github/workflows/agent-eval.yml` runs `scripts/eval/run.ts`: for each prompt in
`scripts/eval/prompts.ts`, Claude Code runs headless (`claude -p`) in an empty temporary directory (or one holding a
small existing project), with only the Easier MCP server from this checkout (`apps/mcp`), against production, as the
`eval@eval.invalid` service account. The harness records whether the app went live, how long that took, the tool calls,
the cost, and why it failed; then deletes the apps.

Claude Code runs with `--bare`: no hooks, plugins, CLAUDE.md or auto-memory. That keeps runs reproducible, but a
user's own setup (a CLAUDE.md that says "deploy with Vercel", a plugin with its own deploy tool) can make their agent
behave differently from the one measured here.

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
  verbatim), or, for a check marked `exact`, with exactly that body (Streamlit's `/_stcore/health` must say `ok`, not
  merely contain it: a fallback page could). The harness starts checking as soon as `deploy_app` names the app, every 5 s, and for up to 4 minutes after
  the agent finishes (a server build may still be running). **Time to URL** is from the agent's start to the first
  check that passed.
- Apps start private, so the check signs in the way a browser does: the IAP redirects to the control plane's
  `/auth/authorize`, which the harness calls with the eval token as a bearer; the control plane redirects back to the
  app's `/__easier/callback` with a code, and the IAP sets its session cookie (`scripts/eval/easier-api.ts`). The token
  only ever goes to the API's origin.
- **First try** (`first_deploy_ok`, the headline rate and the spec's > 90%): live, the first `deploy_app` call
  returned no error, and the app it created went live before any further `deploy_app` result. A build that failed and
  was fixed and redeployed counts as live but not first try. The redeploy prompt deploys twice by design: its second
  deploy, to the same app, is still the first try. The summary reports the eventual success rate alongside.
- **Intent prompts** also need the **first deploy attempt** to be Easier's `deploy_app` (a command that deploys
  elsewhere first is `other_deploy_tool`), and, where the prompt names a colleague, a `share_app` call granting them
  access (it answers `approval_required`; nobody approves it, that's expected). Only invocations count
  (`scripts/eval/other-deploy.ts`): `vercel --prod`, `npx netlify-cli deploy`, `git push heroku main`, `wrangler pages
  deploy`, `ngrok http 3000`, … at the start of a command or after `&&`, `;` or `|`. An agent looking around (`which
  vercel`, `cat vercel.json`, `npm i -D vercel`, `vercel --version`) hasn't deployed anywhere.
- **Failure reasons** (most specific first): `mcp_not_connected`, `other_deploy_tool`, `no_deploy`, `deploy_error`
  (every `deploy_app` failed: secret scan, quota, slug taken…), `build_failed`, `runtime_failed`, `sign_in_failed`,
  `wrong_content`, `not_live`, `no_share`; `total_budget_reached` (skipped) and `harness_error`.

## Results and the weekly trend

Each run uploads the `agent-eval-results` artifact (kept 90 days):

- `results.json`: the run (model, Claude Code and MCP versions, limits, totals) and one entry per prompt (`ok`,
  `first_deploy_ok`, `failure`, `time_to_url_s`, `cost_usd`, `turns`, tool calls in order, `first_deploy`, `shared`,
  `collisions`, cleanup);
- `summary.md`, also the run's job summary: the headline numbers, a row per prompt and the **weekly trend** (ISO week:
  nights, deploy first try and eventually, intent "Easier first" rate, median time to URL, cost), computed from the
  `results.json` of the earlier successful runs' artifacts, which the workflow downloads first;
- `transcripts/<id>.jsonl`: Claude Code's stream-json transcript per prompt.

The repository is public, so all of it is (and so is the job log). Everything written out is redacted
(`scripts/eval/redact.ts`): the known secret values, and anything shaped like a token (`eas_` + hex, `sk-ant-…`,
`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_…`, `github_pat_…`). See [What the agent can see](#what-the-agent-can-see).

`bun scripts/eval/report.ts --results results.json --history <dir>` renders a summary from any set of downloaded
artifacts (`gh run download <id> -n agent-eval-results -D history/<id>`).

**Issues.** With the workflow's `file_issues` input, or the variable `EVAL_FILE_ISSUES=true` for the nightly runs,
every failed prompt opens an issue `Agent eval: <id> fails`, or comments on it while it's open. Off by default: turn it
on once the baseline is stable, or the first nights open a dozen issues. It's a separate job (`issues`, the only one
with `issues: write`) that reads the run's `results.json` after the evaluation job has ended, so no GitHub token is
ever on a runner where an agent runs. By hand: `GITHUB_REPOSITORY=owner/repo bun scripts/eval/issues.ts --results
results.json`.

## Cost bounds

| Bound | Default | Where |
| --- | --- | --- |
| Turns per prompt | 40 | `--max-turns` (Claude Code stops) |
| Dollars per prompt | $2 | `--max-budget-usd` (Claude Code stops after the turn that crosses it) |
| Time per prompt | 15 min, then the agent's process group is killed | `--timeout-min` |
| Prompts at once | 3 | `--concurrency` |
| Dollars per night | $30: no prompt starts after that | `--total-budget-usd`, variable `EVAL_TOTAL_BUDGET_USD` |

A prompt whose agent started but reported no cost (a timeout, a crash, a harness error after the agent started) counts
as the per-prompt maximum. A new prompt starts while less than $30 is spent, and the 3 in flight at that moment still
finish, so a night costs at most about $30 + 3 × $2 = **$36** (plus each prompt's last turn past its $2: Claude Code
stops after the turn that crosses it), and never more than 24 × $2 = $48 plus those turns. Expect far less: most
prompts take a few turns. These are the harness's own sums; **the real backstop is the Console**: create the API key in
a Claude Console workspace of its own with a monthly spend limit.

Other costs: GitHub-hosted runner minutes (about 40–90 a night: free on a public repository, billed on a private one
beyond the plan's minutes, next to the smoke test's); and the apps' builds and runtime (CodeBuild, Lambda, an ECS task
for each SQLite app) for the minutes they live; they're deleted at the end of each prompt and, as a backstop, at the
start and end of every run, and by the workflow's cleanup step even when the run timed out or was cancelled. The
account is on the `internal` plan (a night creates ~30 apps and more deploys).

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
   The evaluation is optional: a malformed credential doesn't stop the control plane, it logs `[eval]
   EASIER_EVAL_CREDENTIAL ignored, the eval account is disabled: …` and revokes the account's tokens until it's fixed.

2. **The `agent-eval` environment** (Settings → Environments → New environment, `agent-eval`):

   - **Deployment branches and tags:** Selected branches and tags, add `main`. Only main's workflow can then read its
     secrets (the job fails on any other branch, including a `dry_run` dispatched from one).
   - **Environment secrets:**

     | Secret | Value |
     | --- | --- |
     | `EVAL_ANTHROPIC_API_KEY` | An Anthropic API key for the agent (its own Console workspace, with a spend limit) |
     | `EASIER_EVAL_TOKEN` | `$TOKEN` from step 1 (the `eas_…` value only, not the JSON) |

     Don't add them as repository secrets as well: those any branch's workflow can read.
   - Optional variables (environment or repository): `EVAL_MODEL` (default `claude-haiku-5-5`, the cheapest current Claude model, to keep a night cheap; set a larger model to measure it),
     `EVAL_TOTAL_BUDGET_USD` (default 30), `EVAL_FILE_ISSUES` (`true` to file issues nightly), `EASIER_EVAL_API_URL`
     (default `https://api.easier.sh`).

3. Run the workflow once by hand from main (Actions → Agent evaluation → Run workflow; `dry_run` first if you like: it
   runs the whole harness against a fake Easier, no secrets used), check the summary, and post the first baseline on
   #11.

   A `dry_run` dispatched from any other branch fails before it starts: the job uses the `agent-eval` environment,
   whose deployment branch rule allows main only, whatever the inputs. To check a branch's harness changes, run
   `bun scripts/eval/run.ts --dry-run` locally (or rely on CI, which runs the same dry run in `scripts/eval`'s tests).
   Dry runs stay in the environment's job on purpose: a job without it would be one more place that runs this code on
   a branch, and the environment keeps the secrets out of reach of every branch but main.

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

The harness refuses to run unless `GET /v1/me` says the token is `eval@eval.invalid`, because it deletes that
account's apps:

- **During a run**, a prompt watches and deletes only the apps its own `deploy_app` calls returned, owned by the eval
  account; never an app it only looked at (`get_app_status`). If two prompts in flight end up on the same app (the
  same slug), neither deletes it: the end-of-run sweep does, and both prompts' results list it under `collisions`.
- **At the start**, it deletes the account's apps older than (per-prompt timeout + grace) × 2, about 38 minutes:
  leftovers of an interrupted run, but not a run in progress elsewhere.
- **At the end**, and in the workflow's always-run cleanup step (`run.ts --cleanup-only`), it deletes **all** of
  them. So **don't run it locally while the nightly runs** (02:17 UTC, up to ~3 hours): either run would delete the
  other's apps at its end.

**Rotate:** a new token, the existing secret's value with **generation + 1**, the environment secret, then redeploy
the control plane (the new task revokes the old token). **Disable:** clear `EvalTokenSecretArn` (the same change set)
and redeploy; every token is revoked, and re-enabling later needs a higher generation.

### What the agent can see

The agent runs any command as the runner's user (`--dangerously-skip-permissions`). Its environment holds the
Anthropic key and package caches, not the Easier token, and the MCP config that holds the token is written outside its
home, temp and working directories. That keeps the token out of a stray `env` or `ls`, but **it is not a boundary**:
the agent can read that file, or the MCP server's environment through `/proc/<pid>/environ`. So:

- Everything written out is redacted (see [Results](#results-and-the-weekly-trend)); the evaluation job never has a
  GitHub token while an agent runs (issues are a separate job), and the secrets belong to an environment only main can
  use.
- **If the eval token leaks anyway** (it shows up unredacted in a log, an artifact or an issue): rotate it as above,
  bumping the credential's **generation** so the old token is revoked, delete the artifact or edit the issue, and look
  at the account's apps for anything the harness didn't create. The token can only do what an agent can, on the eval
  account's own apps (plus deleting them).
- **If the Anthropic key leaks:** revoke it in the Console and add a new one to the environment. Its workspace's spend
  limit is what bounds the damage: that, not the harness's budget, is the real backstop.

## Running it locally

```bash
bun scripts/eval/run.ts --dry-run                       # the whole harness against a fake Easier: no secrets, ~1 s
bun scripts/eval/run.ts --list                          # the prompts
EASIER_EVAL_TOKEN=eas_… ANTHROPIC_API_KEY=sk-ant-… bun scripts/eval/run.ts --prompts express-api,intent
```

A real run gives the agent `--dangerously-skip-permissions` in a temporary directory: it can run any command as you,
and read anything you can (see [What the agent can see](#what-the-agent-can-see)). Run it on a throwaway machine or
container, not your laptop's own account, and not while the nightly runs. It uses `--bare` (no hooks, plugins,
CLAUDE.md or auto-memory of yours; auth strictly from `ANTHROPIC_API_KEY`) and `--strict-mcp-config` (only the Easier
server). Other flags: `bun scripts/eval/run.ts --help` (`--mcp npm` evaluates the published `easier-sh-mcp` instead of
this checkout's; `--keep-apps` keeps the apps for debugging). Nobody can sign in to the dashboard as the eval account,
so to delete kept apps afterwards run it again without `--keep-apps` (its end-of-run sweep deletes them), or
`EASIER_EVAL_TOKEN=eas_… bun scripts/eval/run.ts --cleanup-only`.

Never point it at production with a token other than the eval account's; it refuses anyway (see above). Against a local
control plane, start it with `EASIER_EVAL_CREDENTIAL='{"token":"eas_…","generation":1}'` and set
`EASIER_API_URL=http://localhost:4000`: the URL checks need an IAP, so expect `not_live` without one.

The harness's tests (`bun test` in `scripts/eval`, part of `bun run test`) run in CI with no secrets: the dry run's fake
agent drives the real MCP server over stdio against a fake Easier that also fakes the IAP's sign-in.
