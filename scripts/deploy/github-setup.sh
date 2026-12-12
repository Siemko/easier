#!/usr/bin/env bash
# GitHub side of the deploy setup (docs/operations/deploys-and-alerts.md, Setup steps 1 and 2), run once by a
# repository admin BEFORE scripts/deploy/ops-stack.sh, which refuses to run until both are in place. Safe to re-run.
#
#   1. The repository's OIDC subject becomes repo (with the immutable owner and repository IDs) + context
#      (environment:<name>, or ref:<ref> for jobs without one) + job_workflow_ref, e.g.
#      repo:Siemko@9118764/easier@1488773882:environment:production:job_workflow_ref:Siemko/easier/.github/workflows/deploy.yml@refs/heads/main
#      so an AWS role can trust one workflow file on one branch. This changes the subject of every workflow in the
#      repository; nothing else here uses OIDC.
#   2. The `production` environment, with deployments from main only where the plan allows it.
#
# Usage: scripts/deploy/github-setup.sh   (REPO defaults to Siemko/easier)
set -euo pipefail
REPO="${REPO:-Siemko/easier}"

echo "1. OIDC subject template for $REPO"
gh api -X PUT "repos/$REPO/actions/oidc/customization/sub" --input - >/dev/null <<'EOF'
{"use_default": false, "include_claim_keys": ["repo", "context", "job_workflow_ref"], "use_immutable_subject": true}
EOF
gh api "repos/$REPO/actions/oidc/customization/sub"
echo

echo "2. Environment production"
# Branch restrictions on a private repository need GitHub Pro or Team. The deploy role's trust already requires
# deploy.yml@refs/heads/main, so without them the environment is only a label.
if ! gh api -X PUT "repos/$REPO/environments/production" --input - >/dev/null <<'EOF'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOF
then
  echo "   branch restrictions unavailable on this plan; creating the environment without them"
  gh api -X PUT "repos/$REPO/environments/production" >/dev/null
fi
policy="$(gh api "repos/$REPO/environments/production" --jq '.deployment_branch_policy.custom_branch_policies // false')"
if [ "$policy" = true ]; then
  existing="$(gh api "repos/$REPO/environments/production/deployment-branch-policies" \
    --jq '[.branch_policies[] | select(.name == "main" and .type == "branch")] | length')"
  if [ "$existing" = 0 ]; then
    gh api -X POST "repos/$REPO/environments/production/deployment-branch-policies" -f name=main -f type=branch >/dev/null
  fi
  echo "   deployments from main only"
fi
gh api "repos/$REPO/environments/production" --jq '{name, deployment_branch_policy}'
