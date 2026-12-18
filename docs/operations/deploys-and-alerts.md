# Deploys and alerts

The `Deploy` workflow (`.github/workflows/deploy.yml`, started by hand on main) ships the control plane, the IAP or
both:

1. checks that CI passed on the commit and that both stacks are idle, and records the images running now (the
   rollback target, printed in the job summary);
2. builds `linux/arm64` images on a native arm64 runner and pushes `platform:cp-vX.Y.Z` / `platform:iap-vX.Y.Z`. Tags
   are immutable, so an existing tag stops the run. With `shim_version`, it also publishes
   `runtime-shim:runtime-shim-X.Y.Z` if missing and sets `RuntimeShimVersion` on the stacks it updates. The runner is
   `ubuntu-24.04-arm` (standard arm64 runners have served private repositories since January 2026): if a run sits in
   "Waiting for a runner", switch the job to `ubuntu-latest` and add `docker/setup-qemu-action` (pinned by SHA) before
   the build; emulated builds are several times slower but produce the same images;
3. uploads both templates to `s3://easier-cfn-artifacts-378529104742-euw1/templates/ci/<sha>/`;
4. updates the data-plane stack (IAP image), then the control-plane stack, through change sets
   (`scripts/deploy/cfn-update.ts`): every parameter keeps its previous value (`UsePreviousValue`, so CI never sees
   the database password, data-plane token or ExternalId) except the image and shim parameters. It refuses change
   sets that touch IAM at all (see "Which service role"), that would remove or replace the database, a bucket, EFS,
   the KMS key, an ECR repository, a secret, the Cloud Map namespace, the VPC, a load balancer or a listener (the API
   may be a rule on the IAP's; [One load balancer](load-balancer.md)), and any change it can't classify;
5. checks that each service runs the new image (`scripts/deploy/ecs-verify.ts`; a service that settles on another
   image, i.e. ECS rolled back, fails within a minute), then runs the smoke test, which alerts on failure.

The control-plane image bakes in its version: the build passes `cp_version` as the build argument `EASIER_VERSION`, and
`GET https://api.easier.sh/healthz` (and `/v1/meta`) report it as `version`. A `reuse_images` rollback redeploys the
older image, so `version` is that image's. A local run, or an image built without the argument, reports
`apps/control-plane/package.json`'s version (`0.1.0`, which isn't bumped per release). The IAP's `/healthz` has no
version: check its image tag (`ecs-verify.ts`'s output, or the task definition).

`reuse_images` is the rollback: it builds nothing, doesn't need CI on the current main, and keeps each stack's
current template (fetched with `GetTemplate` and re-uploaded to `templates/rollback/<run>/`, so every change set
still uses a template from the bucket), changing only the image parameters. A failed run's summary prints the command,
e.g.:

```bash
gh workflow run deploy.yml -f component=both -f cp_version=0.1.30 -f iap_version=0.1.9
gh workflow run deploy.yml -f component=both -f cp_version=0.1.29 -f iap_version=0.1.8 -f reuse_images=true  # rollback
gh run watch "$(gh run list --workflow deploy.yml -L 1 --json databaseId --jq '.[0].databaseId')"
```

The commit's templates ship with the images. A template change that needs new parameter values, touches IAM, or
needs resources outside the CI service role's limits (below) goes through an admin. A failed ECS rollout is rolled
back by the circuit breaker, a failed stack update by CloudFormation, and both alert. If the deploy job can't assume
its role, it prints the OIDC token's decoded `sub` and `aud` (never the token) to compare with the ops stack's
`DeploySubject` output.

**AWS access.** The ops stack (`infra/ops/easier-ops.yaml`, stack `easier-hosted-dev-ops`) holds:

- `easier-hosted-dev-github-deploy`. Its trust accepts exactly one OIDC subject,
  `repo:Siemko@9118764/easier@1488773882:environment:production:job_workflow_ref:Siemko/easier/.github/workflows/deploy.yml@refs/heads/main`:
  the job must be in `deploy.yml` as it is on main, in the `production` environment. It can push to the `platform`
  and `runtime-shim` repositories, write `templates/` in the artifact bucket, and create, execute and delete change
  sets named `ci-*` on the two stacks, always passing `easier-hosted-dev-cfn` (it can't pass the admin role) and
  always with a template from that bucket. Otherwise it only reads stack and service status, the stacks' templates
  (for rollbacks; they hold no secrets), tasks and alarm states. It can't read task definitions (the control plane's
  carries secrets in plain environment variables) or secrets;
- `easier-hosted-dev-cfn`, the CI CloudFormation service role that changes the stacks' resources. Only
  CloudFormation can assume it. It has **no IAM write permission**: it can read the seven roles the templates create
  and pass the five that ECS and CodeBuild use, nothing more. The rest is limited to the environment's names, tags or
  IDs where the service allows it. Resource `*` remains for describe/list calls, EC2 networking (an explicit action
  list: VPC, subnets, routes, security groups, endpoints, ENIs), ECS task-definition registration, and creating the
  KMS key, EFS file system, Cloud Map namespace (all three only with the environment's tag) and Route 53 zones. **The
  account must therefore hold only Easier;**
- `easier-hosted-dev-cfn-admin`, the admin CloudFormation service role (`AdministratorAccess`), for admins' manual
  deploys only;
- both service roles get the stateful guard while `ProtectStatefulResources=true` (the default): they can't delete
  the database, data bucket, EFS, KMS key, ECR repositories, secrets, Cloud Map namespace or VPC, or change the data
  bucket's lifecycle or policy. The database's own `DeletionProtection` is a separate prerequisite: it is to be set
  to `true` on the Aurora cluster in the control-plane template (not done here);
- `easier-hosted-dev-github-alerts`, assumed by `smoke.yml` and `deploy.yml` jobs on main without an environment (the
  smoke tests) and by the `alert` job of `e2e-journey.yml` on main in the `e2e-journey` environment (a failed
  [daily journey](e2e-journey.md)), which may only publish to the alerts topic.

So pushing to main is production access: whoever can change `deploy.yml` or the templates there can change the
stacks. Required reviewers on the environment would add an approval, but a private repository needs GitHub
Enterprise for them.

**Which service role.** A stack keeps using the service role it was last given, for every later operation
including rollbacks and manual deploys that pass none (`.easier-dev/deploy.ts` doesn't), so that role's limits
apply to admins too.

- CI deploys always pass `easier-hosted-dev-cfn`: images, the runtime shim, and template changes inside its limits.
- A template change that touches IAM (any `AWS::IAM::*` resource: the stacks' roles, their policies, the app
  permissions boundary), or that the CI role can't make otherwise, is an admin's manual deploy passing
  `--role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin` (`aws cloudformation deploy` and
  `create-change-set` accept it). CI refuses such change sets: "IAM changes need an admin deploy with the admin
  service role". The next CI deploy passes `easier-hosted-dev-cfn` again.
- The admin role is also the break-glass for a rollback stuck in `UPDATE_ROLLBACK_FAILED`:

  ```bash
  aws cloudformation continue-update-rollback --profile private --region eu-west-1 --stack-name easier-hosted-dev-cp \
    --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
  ```

- A deliberate destructive change (replacing the database, any change to the data bucket's lifecycle) is denied to
  both roles by the guard: `scripts/deploy/ops-stack.sh ProtectStatefulResources=false`, the admin deploy, then set it
  back to `true`.

**Alerts** go to the SNS topic `easier-hosted-dev-alerts` (email, every message starts with `[easier]`):

| Source | Fires on |
| --- | --- |
| ECS deployment events (`-cp`, `-iap`) | `SERVICE_DEPLOYMENT_FAILED`, and a circuit-breaker rollback starting |
| ECS service events (`-cp`, `-iap`) | tasks failing to start (`SERVICE_TASK_START_IMPAIRED`), be placed, or be configured |
| CloudFormation (both stacks) | a rollback completed or failed, a deletion started |
| `easier-hosted-dev-iap-alb-5xx` | ≥ 5 ALB-generated 5xx in 5 minutes: the IAP is down or timing out |
| `easier-hosted-dev-iap-target-5xx` | ≥ 30% of IAP responses 5xx in 5 minutes, with ≥ 100 requests (includes server apps' own 5xx) |
| `easier-hosted-dev-cp-5xx` | ≥ 5 control-plane 5xx (ALB + target) in 5 minutes; with the API on the IAP's ALB, the API target group's only (the ALB's own count in `iap-alb-5xx`; [One load balancer](load-balancer.md)) |
| `easier-hosted-dev-{iap,cp}-no-healthy-targets` | no healthy task for 3 minutes, even without traffic |
| Smoke test (`smoke.yml`) | the first failing run and the first passing run after it, never while a Deploy runs |
| Smoke test (`deploy.yml`) | every failure right after a deploy |
| Budget `easier-hosted-dev-monthly` | the account's spend this month passing 80% and 100% of `MonthlyBudgetUsd`, or its forecast passing 100% |

Alarms also notify when they clear (the budget doesn't). The database has no alarm of its own (Aurora auto-pauses,
so its metrics go missing in normal operation; the RDS instance's metrics to watch are in
[Control-plane database](database.md)): a database problem shows up as control-plane 5xx and a failing smoke test.
Thresholds are parameters of the ops stack.

**Budget.** Usage by anyone with an account is billed to this AWS account, so the ops stack sets a monthly cost
budget on it (`MonthlyBudget`, AWS Budgets): all services, tax included, the whole account (not just this
environment). It alerts the topic once per threshold and month: actual spend above 80% and above 100% of
`MonthlyBudgetUsd`, and AWS's forecast for the month above 100%. Budgets reads billing data, which lags by up to a
day and is updated up to three times a day, so it is a guardrail against a runaway month, not a real-time alarm; the
forecast alert needs some billing history before AWS forecasts at all. The topic policy lets
`budgets.amazonaws.com` publish only for this account's `easier-hosted-dev-monthly` budget.

- **Default $300.** A steady day in December 2026, once the environment was up, cost about $5.70 before tax:
  Aurora ≈ $2.50, load balancers ≈ $1.20, ECS (Fargate) ≈ $0.78, VPC (public IPv4) ≈ $0.76, S3 ≈ $0.34, KMS and
  Secrets Manager ≈ $0.10. That is ≈ $175 a month, ≈ $215 with VAT (23%, which the budget includes). The $0.50 Route 53
  and AWS Backup days were monthly charges, not daily. So 80% of $300 fires only on real growth; 80% of $250 would
  have fired every month. October and November were about $13.40 each (S3 and Route 53 only). Raise the budget when
  usage grows for a known reason.
- **Changing the threshold:** `scripts/deploy/ops-stack.sh MonthlyBudgetUsd=400` (an update in place; the
  notifications keep their percentages). Parameters not passed keep their values. `MonthlyBudgetUsd=0` removes the
  budget, e.g. for a second environment in the same account (one budget per account is enough).
- **Test-firing it** sends real alerts to everyone subscribed, and takes up to a day: set the budget below this
  month's spend (`scripts/deploy/ops-stack.sh MonthlyBudgetUsd=5`), wait for the 80% and 100% actual emails (Budgets
  updates up to three times a day), then set it back. Each threshold alerts once a month, so a test late in a month
  uses that month's alerts up. An `aws sns publish` test checks the subscription, not the budget's permission to
  publish.
- The budget is visible with `aws budgets describe-budget --profile private --account-id 378529104742
  --budget-name easier-hosted-dev-monthly` (Budgets is global; the stack declares it from `eu-west-1`).

**A budget email arrived.** First, what grew, by service and day (Cost Explorer is global, `us-east-1`):

```bash
aws ce get-cost-and-usage --profile private --region us-east-1 --granularity DAILY --metrics UnblendedCost \
  --time-period Start=$(date -u -v-7d +%F),End=$(date -u +%F) --group-by Type=DIMENSION,Key=SERVICE \
  --query 'ResultsByTime[].[TimePeriod.Start, Groups[?to_number(Metrics.UnblendedCost.Amount) > `0.1`].[Keys[0], Metrics.UnblendedCost.Amount]]'
```

(`date -d '7 days ago'` on Linux.) Then whose: `scripts/ops/usage-estimate.ts --env hosted-dev` and, once the tags
are active, Cost Explorer by `easier:account` ([Costs](costs.md)). Usual causes:

- **Container apps kept awake**: always-on apps, or apps whose owners aren't in the sleep allowlist. Each costs
  $0.36–1.07 a day (0.25 vCPU / 512 MB to 1 vCPU / 2 GB, with its public IPv4 address): Amazon Elastic Container
  Service and Amazon Virtual Private Cloud grow together.
- **A crash loop**: a container app failing to start is restarted with backoff and bills each attempt; its status
  shows the failures.
- **A mass wake** (many apps woken at once, e.g. by a crawler or `container-wake.ts --all`): ECS, briefly.
- **A Lambda loop** (an app calling itself or being hammered): AWS Lambda and CloudWatch Logs.

Levers: quarantine the app (`easier quarantine <app>`, or `POST /v1/apps/<id>/quarantine` as its owner or an editor),
which stops its task; make sure idle apps sleep: `ContainerSleep=enabled` with the owner in `ContainerSleepAllowlist`
(`*` for everyone; [containers](containers.md)); a maintenance hold (`scripts/ops/container-hold.ts`) for a container app you need
stopped now.

**Setup**, in this order (an admin, with `gh` authenticated and the `private` AWS profile):

`scripts/deploy/github-setup.sh` does steps 1 and 2 (safe to re-run):

1. Customise the repository's OIDC subject: it gains the context (`environment:<name>`, or `ref:<ref>` for jobs
   without an environment) and `job_workflow_ref`; the owner and repository IDs stay. This changes the subject for
   every workflow of the repository (none other uses OIDC):

   ```bash
   gh api -X PUT repos/Siemko/easier/actions/oidc/customization/sub --input - <<'EOF'
   {"use_default": false, "include_claim_keys": ["repo", "context", "job_workflow_ref"], "use_immutable_subject": true}
   EOF
   ```

2. Create the `production` environment, restricted to deployments from main where the plan allows it (GitHub Pro or
   Team for a private repository; the trust policy pins `deploy.yml@refs/heads/main` regardless).
3. Create the ops stack. It refuses to run until steps 1 and 2 are done, looks up the alarms' ALB and target-group
   dimensions and the Cloud Map zone, creates the GitHub OIDC provider unless the account already has one from
   elsewhere, uploads the template to the artifact bucket (`templates/ops/`; inline templates are capped at 51,200
   bytes) and prints the subscription state. Re-run it after an ALB, target group or the Cloud Map namespace is
   replaced, or to change a parameter (`scripts/deploy/ops-stack.sh Cp5xxThreshold=10`). The service roles, the
   OIDC provider and (once created) nothing else are retained if the stack is deleted, so recreating it fails on
   their fixed names until they are deleted (after no stack uses them) or imported into the new stack:

   ```bash
   ALERT_EMAIL=<on-call email> scripts/deploy/ops-stack.sh
   ```

4. Confirm the subscription in the email from AWS ("AWS Notification - Subscription Confirmation"); nothing is
   delivered until then (the script warns while it's `PendingConfirmation`). Then check delivery:
   `aws sns publish --profile private --region eu-west-1 --topic-arn arn:aws:sns:eu-west-1:378529104742:easier-hosted-dev-alerts --subject test --message test`.
5. Watch the first deploys, smallest first. Each must finish before the next starts:

   ```bash
   # a. image-only roll back of the IAP to an older tag that still exists (iap-v0.1.7 when written; check it still
   #    works with the running control plane), then forward again to the current one (iap-v0.1.8): exercises the
   #    trust, GetTemplate, the change set through easier-hosted-dev-cfn, a real ECS rollout and the smoke test
   gh workflow run deploy.yml -f component=iap -f iap_version=0.1.7 -f reuse_images=true
   gh workflow run deploy.yml -f component=iap -f iap_version=0.1.8 -f reuse_images=true
   # b. a normal IAP deploy: build, push, the commit's data-plane template
   gh workflow run deploy.yml -f component=iap -f iap_version=0.1.9
   # c. the control plane
   gh workflow run deploy.yml -f component=cp -f cp_version=0.1.30
   ```

The smoke token is the existing repository secret `EASIER_SMOKE_TOKEN`; the deploy workflow needs no other secret.
