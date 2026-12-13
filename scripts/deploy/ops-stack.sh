#!/usr/bin/env bash
# Creates or updates the ops stack (infra/ops/easier-ops.yaml) with an admin's credentials
# (docs/operations/deploys-and-alerts.md, Setup step 3). Refuses to run until scripts/deploy/github-setup.sh has
# customised the repository's OIDC subject and created the `production` environment: the roles trust that subject
# format. Looks up the alarms' ALB and
# target-group dimensions and the Cloud Map zone, so re-run it whenever one of those is replaced. Prints the email
# subscription's state at the end.
#
# Usage: ALERT_EMAIL=you@example.com scripts/deploy/ops-stack.sh [extra Key=Value parameter overrides...]
# Env: AWS_PROFILE (default private), AWS_REGION (default eu-west-1), ENV_ID (default hosted-dev),
#      REPO (default Siemko/easier), ARTIFACT_BUCKET (where the template is uploaded, under templates/ops/; default
#      easier-cfn-artifacts-378529104742-euw1), CREATE_OIDC_PROVIDER (default: true unless the account already has the GitHub
#      provider from elsewhere), CP_ALB (auto, dedicated or shared: which ALB the control-plane alarms watch; auto
#      takes the control plane's own while it exists).
set -euo pipefail

export AWS_PROFILE="${AWS_PROFILE:-private}"
export AWS_REGION="${AWS_REGION:-eu-west-1}"
ENV_ID="${ENV_ID:-hosted-dev}"
REPO="${REPO:-Siemko/easier}"
ARTIFACT_BUCKET="${ARTIFACT_BUCKET:-easier-cfn-artifacts-378529104742-euw1}"
STACK="easier-${ENV_ID}-ops"
cd "$(dirname "$0")/../.."

fail() { echo "ops-stack.sh: $*" >&2; exit 1; }

# --- preflight: the GitHub side must already match what the roles trust
oidc="$(gh api "repos/$REPO/actions/oidc/customization/sub")" || fail "can't read $REPO's OIDC settings (gh auth?)"
if ! jq -e '.use_default == false and .use_immutable_subject == true
    and .include_claim_keys == ["repo", "context", "job_workflow_ref"]' >/dev/null <<<"$oidc"; then
  fail "$REPO's OIDC subject isn't customised yet ($(jq -c . <<<"$oidc")); run scripts/deploy/github-setup.sh first"
fi
gh api "repos/$REPO/environments/production" >/dev/null 2>&1 ||
  fail "$REPO has no 'production' environment; run scripts/deploy/github-setup.sh first"
subject_prefix="$(gh api "repos/$REPO" --jq '"repo:\(.owner.login)@\(.owner.id)/\(.name)@\(.id)"')"

# --- lookups
# "app/<name>/<id>" from an ALB ARN, "targetgroup/<name>/<id>" from a target group ARN.
lb_dimension() {
  aws elbv2 describe-load-balancers --names "$1" --query 'LoadBalancers[0].LoadBalancerArn' --output text |
    sed 's#^.*:loadbalancer/##'
}
tg_dimension() {
  aws elbv2 describe-target-groups --names "$1" --query 'TargetGroups[0].TargetGroupArn' --output text |
    sed 's#^.*:##'
}
# The control plane's API: on its own ALB, or on the IAP's (DedicatedAlb=disabled, docs/operations/load-balancer.md).
# CP_ALB=shared points the alarms at the IAP's ALB while the control plane's still exists (the cutover).
case "${CP_ALB:-auto}" in
  auto)
    if aws elbv2 describe-load-balancers --names "easier-${ENV_ID}-cp-alb" >/dev/null 2>&1; then cp_alb=dedicated
    else cp_alb=shared; fi ;;
  dedicated | shared) cp_alb="$CP_ALB" ;;
  *) fail "CP_ALB must be auto, dedicated or shared" ;;
esac
if [ "$cp_alb" = dedicated ]; then
  cp_lb="$(lb_dimension "easier-${ENV_ID}-cp-alb")"
  cp_tg="$(tg_dimension "easier-${ENV_ID}-cp-tg")"
else
  cp_lb="$(lb_dimension "easier-${ENV_ID}-alb")"
  cp_tg="$(tg_dimension "easier-${ENV_ID}-api-tg")"
fi
zone="easier-${ENV_ID}.internal."
zone_id="$(aws route53 list-hosted-zones-by-name --dns-name "$zone" --max-items 1 \
  --query "HostedZones[?Name=='$zone' && Config.PrivateZone] | [0].Id" --output text)"
[ -n "$zone_id" ] && [ "$zone_id" != None ] || fail "no private hosted zone $zone (the data plane's Cloud Map namespace)"

if [ -z "${CREATE_OIDC_PROVIDER:-}" ]; then
  account="$(aws sts get-caller-identity --query Account --output text)"
  if aws iam get-open-id-connect-provider \
    --open-id-connect-provider-arn "arn:aws:iam::${account}:oidc-provider/token.actions.githubusercontent.com" \
    >/dev/null 2>&1; then
    # Ours (an earlier run of this stack) or someone else's: keep whoever owns it.
    owner="$(aws cloudformation describe-stack-resources --stack-name "$STACK" \
      --logical-resource-id GitHubOidcProvider --query 'StackResources[0].LogicalResourceId' --output text 2>/dev/null || true)"
    if [ "$owner" = "GitHubOidcProvider" ]; then CREATE_OIDC_PROVIDER=true; else CREATE_OIDC_PROVIDER=false; fi
  else
    CREATE_OIDC_PROVIDER=true
  fi
fi

params=(
  "EnvId=${ENV_ID}"
  "GitHubSubjectPrefix=${subject_prefix}"
  "GitHubRepository=${REPO}"
  "CreateGitHubOidcProvider=${CREATE_OIDC_PROVIDER}"
  "CloudMapHostedZoneId=${zone_id#/hostedzone/}"
  "IapLoadBalancerFullName=$(lb_dimension "easier-${ENV_ID}-alb")"
  "IapTargetGroupFullName=$(tg_dimension "easier-${ENV_ID}-iap-tg")"
  "CpLoadBalancerFullName=${cp_lb}"
  "CpTargetGroupFullName=${cp_tg}"
)
# Unset keeps the stack's previous value (cloudformation deploy), so a re-run doesn't drop the subscription.
if [ -n "${ALERT_EMAIL:-}" ]; then params+=("AlertEmail=${ALERT_EMAIL}"); fi
printf '  %s\n' "${params[@]}"

# Through the artifact bucket: an inline template is capped at 51,200 bytes, and this one is close to that.
aws cloudformation deploy \
  --stack-name "$STACK" \
  --template-file infra/ops/easier-ops.yaml \
  --s3-bucket "$ARTIFACT_BUCKET" --s3-prefix templates/ops \
  --capabilities CAPABILITY_NAMED_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "${params[@]}" "$@"

aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs' --output table

topic="$(aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='AlertsTopicArn'].OutputValue | [0]" --output text)"
subs="$(aws sns list-subscriptions-by-topic --topic-arn "$topic" --query 'Subscriptions[].[Endpoint,SubscriptionArn]' --output text)"
if [ -z "$subs" ]; then
  echo "WARNING: nobody is subscribed to $topic (set ALERT_EMAIL)"
fi
while read -r endpoint arn; do
  [ -n "$endpoint" ] || continue
  if [ "$arn" = PendingConfirmation ]; then
    echo "WARNING: $endpoint hasn't confirmed the subscription yet: open the email from AWS Notifications; nothing is delivered until then"
  else
    echo "$endpoint: subscribed"
  fi
done <<<"$subs"
