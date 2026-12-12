# Going public

In this order (each step is a setting of the repository, the npm packages or AWS; none needs a code change):

1. **Rulesets** (Settings → Rules), before anyone else gets write access; if the plan refuses them while the repository
   is private, create them right after step 5:
   - `main`: require a pull request (0 approvals: as the only maintainer you open pull requests to yourself and merge
     them once CI passes; raise it when there are other maintainers) and the CI status check `validate`, block force
     pushes and deletion. Leave the repository admin role on the bypass list only if you accept pushing straight to
     main in an emergency; every bypass is logged.
   - Tags `cli-v*`, `mcp-v*` (and any deploy tags such as `cp-v*` / `iap-v*`): only repository admins may create,
     update or delete them (a pushed release tag publishes to npm).
2. **Environments** (Settings → Environments):
   - `production`: deployments from `main` only (already), add yourself as required reviewer. Every Deploy run (and
     every rollback, `reuse_images`) then waits for your approval in the Actions UI before its job starts, so approve
     it promptly during an incident; the smoke test and its alerts don't wait (they don't use this environment).
   - `npm`: as in [Releasing the CLI and MCP server](releasing-cli-and-mcp.md) (tags `cli-v*` / `mcp-v*` only, required reviewer).
   - `smoke`: deployments from `main` only, holding `EASIER_SMOKE_TOKEN` (today a repository secret, readable by any
     workflow a writer runs). Moving it means `environment: smoke` on the smoke jobs of `smoke.yml` and `deploy.yml`,
     which changes their OIDC subject to `…:environment:smoke:job_workflow_ref:…`: the alerts role
     (`infra/ops/easier-ops.yaml`, `GitHubAlertsRole`) must trust that subject in the same change, or the failure
     alerts stop. Until that change is made, keep the repository secret.
3. **Actions** (Settings → Actions → General): workflow permissions read-only, Actions can't create or approve pull
   requests (both already so); after step 5, "Require approval for all external contributors" for fork pull requests.
   Optionally require actions pinned to a full SHA (every workflow already is).
4. **Re-scan the full history**; expect "no leaks found" (`.gitleaksignore` lists the reviewed test fixtures):

   ```bash
   docker run --rm -v "$PWD:/repo:ro" zricethezav/gitleaks:latest git /repo --log-opts="--all" --redact \
     --gitleaks-ignore-path /repo/.gitleaksignore
   ```

5. **Flip** the repository to public (Settings → General → Danger zone).
6. **Security**, right after the flip and before linking the repository anywhere (Settings → Code security):
   private vulnerability reporting first (SECURITY.md sends reporters there; its link only works once it is on), then
   secret scanning with push protection and Dependabot alerts.
7. **npm**: the trusted publishers and the tags (see [Releasing the CLI and MCP server](releasing-cli-and-mcp.md)), then deprecate the versions
   that predate production defaults:

   ```bash
   for p in easier-sh easier-sh-mcp; do
     npm deprecate "$p@0.1.0" "Defaults to a local control plane; use 0.1.1 or later"
     npm deprecate "$p@0.0.0-stage" "Placeholder; use the latest version"
   done
   ```

   Do this right after the flip: until 0.1.1 is on npm and the CLI release exists on GitHub, the README's "Try it"
   steps don't work (0.1.0 points at a local control plane; `install.sh` downloads from the latest GitHub release).
8. **Check**: `curl -fsSL https://www.easier.sh/install.sh | sh` installs the released CLI; the dashboard's MCP
   snippet works with a fresh agent token; and the next Deploy run still assumes its AWS role (the trust pins the
   repository's immutable owner and repository IDs, which the visibility doesn't change; a failure prints the OIDC
   subject to compare with the ops stack's `DeploySubject`).
9. **Announce**, only after step 8 passes.
