# One load balancer

The hosted environment ran two ALBs: the IAP's (`easier-hosted-dev-alb`, apps) and the control plane's
(`easier-hosted-dev-cp-alb`, `api.easier.sh`). Each costs about $18 a month plus two public IPv4 addresses (about $7),
so the API moves onto the IAP's ALB as a host-header rule ([#18](https://github.com/Siemko/easier/issues/18)).

## Design

The control-plane stack (`infra/control-plane/easier-control-plane.yaml`) has three parameters for it:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `SharedAlbListenerArn` | empty | An HTTPS listener of another ALB in the VPC (hosted: the data plane's output `IapHttpsListenerArn`). When set, the stack adds the target group `easier-<env>-api-tg` and a rule on that listener: host `ApiHostname` (`api.easier.sh`) → that target group, priority `SharedAlbRulePriority` (100). The ALB's security group (`SharedAlbSecurityGroupId`, the data plane's output `IapAlbSecurityGroupId`) may then reach the tasks on port 4000. |
| `DedicatedAlb` | `enabled` | The control plane's own ALB, target group, listeners and ALB security group. `disabled` deletes them; it requires `SharedAlbListenerArn`. |
| `ApiHostname` | `api.easier.sh` | The rule's host, and `PUBLIC_CP_ORIGIN` (`https://<it>`, unchanged). |

With both set, the service registers its tasks in both target groups (a target group belongs to one ALB), so both
ALBs serve the API during the cutover. Everything else on the shared listener stays as it is: the IAP's default
action (forward to `easier-hosted-dev-iap-tg`) and the `easierapps.online` certificate. Nothing else on that listener
uses rules (December 2026: only the default), so priority 100 is free; `aws elbv2 describe-rules` shows it.

**BYOC.** There the data plane is in the customer's account and the control plane is hosted: leave
`SharedAlbListenerArn` empty and `DedicatedAlb=enabled` (the defaults). The control plane never depends on a
data-plane ALB unless it's given one, and only the hosted environment is.

Checked for the hosted environment (December 2026):

- **Certificates.** The IAP listener's default certificate `dd0cdcae…` covers `api.easier.sh`, `apps.easier.sh` and
  `*.apps.easier.sh` (`aws acm describe-certificate`: ISSUED, renewal eligible, valid to June 2027); the
  `easierapps.online` certificate is attached beside it (SNI). Same security policy as the control plane's listener
  (`ELBSecurityPolicy-2016-08`); HTTP/2 on, HTTP :80 redirects to HTTPS on both ALBs.
- **Idle timeout.** The control plane's ALB had 130 s (a manual cron run waits up to 120 s); the IAP's had the
  default 60 s. The data-plane template now sets 130 s on the IAP's ALB. Neither server closes idle connections first
  (the control plane's `idleTimeout` is 255 s; the IAP's Go server sets none), so the longer timeout adds no 502s.
  The IAP's sync stream to `api.easier.sh` sends a keepalive every 15 s, well inside either.
- **Health check.** The new target group copies the old one: `GET /healthz` (no database query) every 15 s, healthy
  after 2, deregistration delay 30 s.
- **Alarms.** `easier-hosted-dev-cp-5xx` and `cp-no-healthy-targets` take their dimensions from the ops stack's
  `CpLoadBalancerFullName` / `CpTargetGroupFullName`, which `scripts/deploy/ops-stack.sh` looks up: the control
  plane's own ALB while it exists, else the IAP's ALB and `easier-hosted-dev-api-tg` (`CP_ALB=shared` forces it). On
  the shared ALB, ALB-generated 5xx exist only per load balancer, so `cp-5xx` counts the API target group's own 5xx
  and the ALB's 502/503/504 for the API fall under `iap-alb-5xx`; `cp-no-healthy-targets` covers a control plane that
  is down.
- **References.** Nothing reads the output `ControlPlaneAlbDnsName` (now conditional). The Deploy workflow, smoke test
  and CLI use `https://api.easier.sh`. No WAF on either ALB.
- **Permissions.** The CI service role (`easier-hosted-dev-cfn`) may create the rule and target group
  (`easier-hosted-dev-*` names) and change the security group. It can also delete the ALB, but `cfn-update.ts` refuses
  to remove a load balancer, so that step is an admin's change set.

## Cutover

Prerequisite: this template change is live on both stacks (a Deploy with `component=both` after the merge). Check:

```bash
aws elbv2 describe-load-balancer-attributes --profile private --region eu-west-1 \
  --load-balancer-arn "$(aws elbv2 describe-load-balancers --profile private --region eu-west-1 --names easier-hosted-dev-alb --query 'LoadBalancers[0].LoadBalancerArn' --output text)" \
  --query "Attributes[?Key=='idle_timeout.timeout_seconds'].Value" --output text      # 130
aws cloudformation describe-stacks --profile private --region eu-west-1 --stack-name easier-hosted-dev \
  --query "Stacks[0].Outputs[?OutputKey=='IapHttpsListenerArn' || OutputKey=='IapAlbSecurityGroupId'].[OutputKey,OutputValue]" --output text
```

1. **Add the API to the IAP's ALB** (both ALBs serve it; DNS still points at the old one):

   ```bash
   out() { aws cloudformation describe-stacks --profile private --region eu-west-1 --stack-name easier-hosted-dev \
     --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text; }
   AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev-cp \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn --use-previous-template \
     --set SharedAlbListenerArn="$(out IapHttpsListenerArn)" --set SharedAlbSecurityGroupId="$(out IapAlbSecurityGroupId)"
   ```

   Expect: `CpApiTargetGroup` and `CpApiListenerRule` added; `CpTaskSecurityGroup` (an ingress rule) and `CpService`
   modified, not replaced (a rolling deployment that registers the task in both target groups); possibly
   `CpServiceDependencies`, a placeholder that only orders the service after the rule. Then the new target
   is healthy and the listener has the rule plus its unchanged default:

   ```bash
   aws elbv2 describe-target-health --profile private --region eu-west-1 --target-group-arn \
     "$(aws elbv2 describe-target-groups --profile private --region eu-west-1 --names easier-hosted-dev-api-tg --query 'TargetGroups[0].TargetGroupArn' --output text)" \
     --query 'TargetHealthDescriptions[].TargetHealth.State' --output text                    # healthy
   aws elbv2 describe-rules --profile private --region eu-west-1 --listener-arn "$(out IapHttpsListenerArn)" \
     --query 'Rules[].[Priority, Conditions[0].HostHeaderConfig.Values[0], Actions[0].TargetGroupArn]' --output text
   ```

   Rollback: the same command with `--set SharedAlbListenerArn= --set SharedAlbSecurityGroupId=` (removes the rule
   and target group; nothing used them).

2. **Test through the IAP's ALB** without touching DNS:

   ```bash
   ip=$(dig +short easier-hosted-dev-alb-252413412.eu-west-1.elb.amazonaws.com | head -1)
   curl -sS --resolve api.easier.sh:443:$ip https://api.easier.sh/healthz          # the control plane's JSON
   curl -sS --resolve api.easier.sh:443:$ip https://api.easier.sh/v1/meta
   curl -sS --resolve api.easier.sh:443:$ip -H "Authorization: Bearer $EASIER_TOKEN" https://api.easier.sh/v1/apps | head -c 300
   curl -sSI --resolve easier-smoke.easierapps.online:443:$ip https://easier-smoke.easierapps.online/  # still the IAP
   ```

   The certificate must verify (no `-k`). Rollback: as in step 1.

3. **Switch DNS.** `api.easier.sh` is a CNAME in Vercel DNS (record `rec_e56cc02b590351a97f0ec2ef`, TTL 60 s), today
   `easier-hosted-dev-cp-alb-1309030130.eu-west-1.elb.amazonaws.com.` (`mise exec vercel@64.5.0 -- vercel dns ls
   easier.sh`). Update it in place (no gap without a record):

   ```bash
   mise exec vercel@64.5.0 -- vercel dns update rec_e56cc02b590351a97f0ec2ef \
     --value easier-hosted-dev-alb-252413412.eu-west-1.elb.amazonaws.com.
   dig +short api.easier.sh          # after the TTL: easier-hosted-dev-alb-…
   gh workflow run smoke.yml
   ```

   Leave the `_b9e8…api` ACM validation record alone (the certificate's renewal needs it). Rollback: the same command
   with `--value easier-hosted-dev-cp-alb-1309030130.eu-west-1.elb.amazonaws.com.`; both ALBs still serve.

4. **Wait for the old ALB to drain.** New connections follow DNS after 60 s, but a busy keep-alive connection stays on
   the ALB it was opened to: the IAP's sync stream and its API calls (Go reuses pooled connections), until the ALB
   closes it after its client keep-alive duration (3600 s by default). Either wait an hour, or move the IAP's
   connections now by rolling it (readiness-gated; apps keep serving):
   `aws ecs update-service --profile private --region eu-west-1 --cluster easier-hosted-dev --service easier-hosted-dev-iap --force-new-deployment`.
   Then watch the old ALB's requests per minute (health checks don't count) until they stay at 0 for 15 minutes:

   ```bash
   aws cloudwatch get-metric-statistics --profile private --region eu-west-1 --namespace AWS/ApplicationELB \
     --metric-name RequestCount --dimensions Name=LoadBalancer,Value=app/easier-hosted-dev-cp-alb/8b9a6d45297d9d48 \
     --start-time "$(date -u -v-30M +%FT%TZ)" --end-time "$(date -u +%FT%TZ)" --period 60 --statistics Sum \
     --query 'sort_by(Datapoints,&Timestamp)[].[Timestamp,Sum]' --output text
   ```

   The same query with `Name=TargetGroup,Value=targetgroup/easier-hosted-dev-api-tg/<id>` added (and the IAP ALB's
   `LoadBalancer` value) shows the traffic arriving. `GET /healthz`'s `iap_subscribers` stays at least 1; the IAP's
   log shows no stream reconnecting every 60–130 s (an idle-timeout problem). Rollback: step 3's.

5. **Repoint the alarms** (admin) before the old target group disappears, or `cp-no-healthy-targets` (missing data
   counts as down) fires:

   ```bash
   CP_ALB=shared scripts/deploy/ops-stack.sh
   aws cloudwatch describe-alarms --profile private --region eu-west-1 \
     --alarm-names easier-hosted-dev-cp-5xx easier-hosted-dev-cp-no-healthy-targets \
     --query 'MetricAlarms[].[AlarmName, StateValue, to_string(Dimensions), to_string(Metrics[].MetricStat.Metric.Dimensions)]' --output text
   ```

   Both name `app/easier-hosted-dev-alb/…` and `targetgroup/easier-hosted-dev-api-tg/…`, and are OK. Rollback:
   `CP_ALB=dedicated scripts/deploy/ops-stack.sh`.

6. **Remove the control plane's ALB** (admin). `cfn-update.ts` refuses to remove a load balancer, so make the change
   set yourself, still with the CI service role (the stateful guard doesn't cover load balancers), keeping every other
   parameter:

   ```bash
   aws=(aws --profile private --region eu-west-1)
   params=$("${aws[@]}" cloudformation describe-stacks --stack-name easier-hosted-dev-cp --query 'Stacks[0].Parameters[].ParameterKey' --output json |
     jq -c 'map(if . == "DedicatedAlb" then {ParameterKey: ., ParameterValue: "disabled"} else {ParameterKey: ., UsePreviousValue: true} end)')
   "${aws[@]}" cloudformation create-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-drop-cp-alb \
     --use-previous-template --parameters "$params" --capabilities CAPABILITY_NAMED_IAM \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn
   "${aws[@]}" cloudformation wait change-set-create-complete --stack-name easier-hosted-dev-cp --change-set-name admin-drop-cp-alb
   "${aws[@]}" cloudformation describe-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-drop-cp-alb \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   "${aws[@]}" cloudformation execute-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-drop-cp-alb
   "${aws[@]}" cloudformation wait stack-update-complete --stack-name easier-hosted-dev-cp
   ```

   Expect: `CpAlb`, `CpHttpListener`, `CpHttpsListener`, `CpTargetGroup` and `CpAlbSecurityGroup` removed;
   `CpTaskSecurityGroup` and `CpService` modified, not replaced (a rolling deployment with only the API target group);
   possibly `CpServiceDependencies`. Anything else is an unrelated pending change: stop. Then: the smoke test passes, the alarms are OK, and
   `aws elbv2 describe-load-balancers --names easier-hosted-dev-cp-alb` answers `LoadBalancerNotFound`.
   Rollback: `bun scripts/deploy/cfn-update.ts … --use-previous-template --set DedicatedAlb=enabled` recreates it
   with a **new** DNS name (output `ControlPlaneAlbDnsName`): point the Vercel record there only if the IAP's ALB is
   the problem, then `CP_ALB=dedicated scripts/deploy/ops-stack.sh`.

Afterwards, update the baseline in [Costs](costs.md#baseline) with a measured day.
