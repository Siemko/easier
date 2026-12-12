# Data-plane tokens

Each environment's IAPs authenticate to the control plane's data-plane API (`/v1/dataplane/environments/<env>/…`:
the sync stream, activity reports and wakes; and the auth-code exchange `/v1/auth/exchange`) with **that
environment's own token**, `edp_` + 48 hex characters:

- The control plane looks the bearer up by its SHA-256 (table `dataplane_tokens`: the hash, the display prefix
  `edp_1a2b3c4d`, who issued it, last use, revocation; never the token) and resolves it to exactly one environment.
  Every data-plane route refuses another environment's path with 403 `dataplane_env_mismatch`, and the exchange
  refuses another environment's app (404 for an unknown app) before touching the code; a code is consumed only by
  one atomic delete matching its hash, its app and the caller's environment, so a code presented for anything else
  stays usable by its own app. Unknown or revoked: 401 `unauthorized_dataplane`. A user token is never a data-plane token, nor the other way round.
- Tokens don't expire. An environment has at most **two** active tokens (current and next), so a rotation needs no
  downtime. Revoking one closes the environment's IAP streams on every control-plane task, and a new stream checks
  its token again once it is subscribed (before its snapshot), so nothing keeps streaming on a revoked token, not even
  one that was being opened during the revocation (the IAPs reconnect and authenticate again).
- Issuing, writing the secret and revoking are audited (`dataplane_token.issued|secret_written|revoked`, under
  `env:<env>`, with the operator and reason). Logs name tokens by prefix only.

**Where the token lives.** The data-plane stack creates the secret `easier/<EnvId>/dataplane-token` (environment KMS
key; output `DataPlaneTokenSecretArn`) with a random placeholder that matches no token. The IAP's task definition
injects it as `EASIER_DATAPLANE_TOKEN` (ECS `Secrets` / `valueFrom`, resolved at every task start): it is no stack
parameter and isn't visible in the task definition. IAM:

- the IAP's execution role (`EasierIapExecRole-<env>`): `secretsmanager:GetSecretValue` on that secret, and
  `kms:Decrypt` on the environment key (as for its other secrets);
- the environment's `EasierControlPlaneRole-<env>`: `secretsmanager:PutSecretValue` on that secret only, with
  `kms:GenerateDataKey`/`kms:Decrypt` on the environment key only through Secrets Manager and for that secret
  (`kms:EncryptionContext:SecretARN`); reading it (`GetSecretValue`) is explicitly denied. The control plane writes the
  token as that role and keeps only its hash.

Locally the IAP reads a plain `EASIER_DATAPLANE_TOKEN` (or none: a development control plane without
`EASIER_DATAPLANE_TOKEN` accepts any data-plane call). The IAP logs which kind of token it has (`per-environment
token edp_1a2b3c4d`), and a refused stream says whether the token is unknown/revoked (401) or another
environment's (403).

**`scripts/ops/dataplane-token.ts`** manages them. Run it as a one-off task of the control plane's task definition,
like `hold` in [Maintenance hold](containers.md#maintenance-hold-and-restoring-an-apps-data): it has `DATABASE_URL` and the
environment role (`EASIER_ENV_ROLE_ARN`, `EASIER_ENV_EXTERNAL_ID`; the control-plane stack sets them with
`DynamicRuntime=lambda`). Its output never contains a token (`--print`, which writes it to stdout instead of the
secret, is refused in production):

```bash
bun scripts/ops/dataplane-token.ts --env hosted-dev --list
bun scripts/ops/dataplane-token.ts --env hosted-dev --rotate --operator you@example.com --reason "quarterly rotation"
bun scripts/ops/dataplane-token.ts --env hosted-dev --finish --operator you@example.com --reason "IAPs switched"
bun scripts/ops/dataplane-token.ts --env hosted-dev --revoke edp_1a2b3c4d --operator you@example.com --reason "leaked"
```

Changes to one environment's tokens are serialized: `--rotate` (issue and secret write), `--finish` and `--revoke`
hold the environment's lock (`dataplane_token_locks`, a 10-minute lease) for their whole run, so a second operator
gets "another data-plane token operation … is in progress" instead of interleaving; `--finish` revokes exactly the
tokens it checked. `--rotate` renews the lease right before its secret write (nothing is written if it was lost) and
every 30 s while the write is in flight, and the write (credential resolution included) is aborted after 60 s, before
it is sent if it wasn't yet. A one-off task that crashes or is stopped mid-operation leaves its lock behind: token
changes for that environment are refused ("in progress (<holder>; its lock expires …)") until the lease runs out, at
most 10 minutes after its last renewal. Wait, then `--list` and the audit trail (below) show what it got done. Refused tokens are logged by prefix, at most once a minute per prefix (unknown tokens: once a
minute in all): `[dataplane] refused data-plane token edp_1a2b3c4d: revoked` (or `unknown`, `env mismatch (…)`,
`none: no bearer token`).

Run the tools as one-off tasks. This helper takes any command, waits for the task to stop, and prints its exit code
and the end of its output (the control plane's log group, stream `cp/control-plane/<task id>`), so a refused or failed
operation (lock busy, secret write failed, lease lost) shows at once; check the exit code before going on:

```bash
ops() {  # ops <command> [args…]
  local aws=(aws --profile private --region eu-west-1) task
  task=$("${aws[@]}" ecs run-task --cluster easier-hosted-dev --launch-type FARGATE \
    --task-definition easier-hosted-dev-cp \
    --network-configuration "awsvpcConfiguration={subnets=[subnet-0a6971c6e8d872095],securityGroups=[<CpTaskSecurityGroup id>],assignPublicIp=ENABLED}" \
    --overrides "$(jq -nc '{containerOverrides:[{name:"control-plane",command:$ARGS.positional}]}' --args -- "$@")" \
    --query 'tasks[0].taskArn' --output text) || return
  echo "task ${task##*/}: waiting for it to stop…"
  "${aws[@]}" ecs wait tasks-stopped --cluster easier-hosted-dev --tasks "$task"
  "${aws[@]}" ecs describe-tasks --cluster easier-hosted-dev --tasks "$task" \
    --query 'tasks[0].[containers[0].exitCode, stoppedReason]' --output text | sed 's/^/exit code, stop reason: /'
  "${aws[@]}" logs get-log-events --log-group-name /easier/hosted-dev/control-plane \
    --log-stream-name "cp/control-plane/${task##*/}" --limit 60 --query 'events[].message' --output text | tr '\t' '\n'
}
ops bun scripts/ops/dataplane-token.ts --env hosted-dev --list
# The environment's token audit trail:
ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT created_at, actor_email, event_type, message FROM audit_events WHERE app_id = ${"env:hosted-dev"} ORDER BY created_at DESC LIMIT 50`); process.exit(0)'
```

**Readiness.** With a control plane configured, the IAP's `/healthz` (the ALB target group's health check: every 15
s, unhealthy after 2 failures) answers 503 until its **first** snapshot; an IAP that loses the stream later stays
healthy and serves what it has. The IAP service gives new tasks a 60 s grace period. So a task that can't
authenticate never becomes healthy: a deployment rolling out a bad token (the cutover, a rotation's force-deploy) fails
and the ECS circuit breaker rolls it back (after 3 failed tasks, a few minutes), while the old tasks keep serving.

**Pre-check a token before IAPs use it** (an admin, after `--rotate` and before rolling the IAPs). The secret must
hold the token `--list` names ("The secret … should hold edp_…": the newest active one; `--list` also shows the last
recorded write and warns when they may differ), and the control plane must accept it for this environment:

```bash
TOKEN=$(aws secretsmanager get-secret-value --profile private --region eu-west-1 \
  --secret-id easier/hosted-dev/dataplane-token --query SecretString --output text)
echo "${TOKEN:0:12}"   # must equal the prefix --list says the secret should hold
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://api.easier.sh/v1/dataplane/environments/hosted-dev/activity \
  -H @<(printf 'Authorization: Bearer %s\n' "$TOKEN") -H 'Content-Type: application/json' -d '{}'
unset TOKEN
```

`400` (`invalid_report`: authenticated, the empty report refused, nothing recorded) means accepted; `401` unknown or
revoked; `403` another environment's token. (`POST /v1/auth/exchange` with `{}` also answers 400 when the token is
accepted, but can't tell another environment's token from a valid one.)

**Rotation** (also the first token of a new environment):

1. `--rotate`: issues the next token (refused while two are active) and writes it to `easier/<env>/dataplane-token`
   as its new current version. Both tokens work from now on. If the write fails, the new token stays active (harmless
   while unused); the message says how to check the secret's versions. If it reports **LEASE LOST** (the lock
   changed hands during the write: database or clock trouble), the secret may hold a token that isn't the newest
   active one: don't roll the IAPs; `--list`, then `--rotate` again (after revoking an unused token if two are
   active), so the secret holds the newest active token.
2. Pre-check it (above).
3. Roll the IAPs so new tasks read it: `aws ecs update-service --cluster easier-<env> --service easier-<env>-iap
   --force-new-deployment`, then `aws ecs wait services-stable` with the same names.
4. `--list` until the new token shows a use and the old one none for 3 minutes, then `--finish`: revokes all but the
   newest. It refuses while the new token is unused or the old one was used in the last 3 minutes (an IAP still on
   it); `--force` overrides both. `last used` lags real use by up to about 2 minutes (each control-plane task writes it
   at most once a minute), which is why the guard waits 3; it is best-effort for an IAP that only holds an old stream
   open without reporting (sleep disabled): check that the deployment completed. For a leaked token, rotate, pre-check
   and roll, then `--revoke` it at once.

A new environment: create its stack, run `--rotate` (the IAP keeps retrying with 401s, and stays unhealthy, until
then), pre-check, then roll the IAP. Any IAP task that restarts after step 1 already gets the new token.

**Migration from the shared token (cutover).** Before this, one `DataPlaneToken` parameter on both stacks
authenticated every IAP for every environment. During the migration the control plane still accepts it, **for its
own environment only** (`EASIER_LEGACY_DATAPLANE_ENV`, set to `EnvId` while `DataPlaneToken` is non-empty; refused in
production without it), and each control-plane task logs `[dataplane] DEPRECATED: …` every 10 minutes while it is
used. The data-plane stack injects the shared token while its `DataPlaneToken` is non-empty and the secret once it is
empty. The undo value of the switch, the shared token, is kept by an admin outside AWS's parameters (NoEcho): in this
deployment, the operator's local `.easier-dev/dataplane-token.json` (the control-plane task definition also carries it
until step 5). For `hosted-dev`, one step at a time:

0. **Only hosted-dev uses the shared token.** No other environment may depend on it (it is accepted for one only from
   step 1): `aws cloudformation describe-stacks --profile private --region eu-west-1 --query
   "Stacks[?Parameters[?ParameterKey=='DataPlaneToken']].StackName"` lists only `easier-hosted-dev` and
   `easier-hosted-dev-cp`, and the database knows no other environment:

   ```bash
   ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT id FROM environments`, await sql`SELECT DISTINCT env_id FROM apps`); process.exit(0)'
   ```

   Expected: no environments rows (or none with a running data plane) and only `hosted-dev` apps.
1. **Control plane.** Deploy it as usual (`gh workflow run deploy.yml -f component=cp -f cp_version=<next>`). CI keeps
   `DataPlaneToken` (`UsePreviousValue`); the new task definition adds `EASIER_LEGACY_DATAPLANE_ENV=hosted-dev`. The
   IAP keeps working on the shared token. The migration only adds tables, so a rollback is safe, but only down to
   `cp-v0.1.32` (item 6's roll-forward-only release). Verify: the run's smoke test passes; the control plane's log
   shows `[dataplane] DEPRECATED: environment hosted-dev authenticated with the shared EASIER_DATAPLANE_TOKEN` within
   10 minutes and no `refused data-plane token` lines.
2. **Data-plane template (admin).** It touches IAM (the two roles above), so CI refuses it: an admin deploys it with
   the admin service role, keeping every parameter (templates over 51,200 bytes can't be passed inline, so it goes
   through the artifact bucket like every deploy):

   ```bash
   aws cloudformation deploy --profile private --region eu-west-1 --stack-name easier-hosted-dev \
     --template-file infra/byoc/cloudformation/easier-dataplane.yaml \
     --s3-bucket easier-cfn-artifacts-378529104742-euw1 --s3-prefix templates/admin \
     --capabilities CAPABILITY_NAMED_IAM --no-execute-changeset \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   # it prints the change set's ARN; review it, then execute it:
   aws cloudformation describe-change-set --profile private --region eu-west-1 --change-set-name <ARN> \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   aws cloudformation execute-change-set --profile private --region eu-west-1 --change-set-name <ARN>
   aws cloudformation wait stack-update-complete --profile private --region eu-west-1 --stack-name easier-hosted-dev
   ```

   Expect: `DataPlaneTokenSecret` added; `IapExecutionRole`, `ControlPlaneRole` and `IapService` (the health-check
   grace period) modified; the IAP task definition not replaced. The stack keeps the admin service role for every
   later operation (rollbacks included) until a deploy passes another: the next CI deploy (step 2b) or step 4.
   Until this step is done, CI deploys of the IAP are refused.
   **2b. IAP image.** Deploy the IAP from this release (`gh workflow run deploy.yml -f component=iap
   -f iap_version=<next>`): it has the readiness gate that makes step 4 fail safe. Still on the shared token.
3. **Token.** `ops bun scripts/ops/dataplane-token.ts --env hosted-dev --rotate --operator … --reason …`. Nothing uses
   it yet. Then the **pre-check** (above): the prefix matches `--list`, and the call answers 400.
4. **Switch the IAP (admin, parameter only).** Clear the data-plane stack's `DataPlaneToken`, which replaces the IAP
   task definition with one reading the secret and rolls the service:

   ```bash
   AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn --use-previous-template --set DataPlaneToken=
   ```

   A token the control plane refuses fails the rollout (readiness) and CloudFormation rolls the parameter back.
   Verify: `--list` shows the token used; the IAP logs `data-plane credential: per-environment token edp_…`; an app
   sign-in through the IAP works; the smoke test passes. To undo, set `DataPlaneToken` back to the shared value from
   the admin's copy (`--set DataPlaneToken=<value>`, typed into the admin's own shell).
5. **Stop accepting the shared token**, only once step 4 is verified, `--list` shows the token used in the last 2
   minutes, and no control-plane task has logged `DEPRECATED` for more than 10 minutes:

   ```bash
   aws logs filter-log-events --profile private --region eu-west-1 --log-group-name /easier/hosted-dev/control-plane \
     --start-time $(( ($(date +%s) - 900) * 1000 )) --filter-pattern '"DEPRECATED"' --query 'events[].message'
   ```

   Then the same `cfn-update.ts` command for `--stack easier-hosted-dev-cp` with `--set DataPlaneToken=`: the control
   plane's task definition no longer carries the token or `EASIER_LEGACY_DATAPLANE_ENV`. Verify: the rollout
   completes; `GET https://api.easier.sh/healthz` reports `iap_subscribers` ≥ 1 again (the IAP reconnected to the new
   task with its own token); `--list` shows a fresh use; no `refused data-plane token` lines; an app sign-in works;
   the smoke test passes. From now on, don't roll the control plane back below the release of step 1 (an older one
   only knows the shared token and would refuse every IAP). Manual deploys must pass an empty `DataPlaneToken` from
   now on (`.easier-dev/deploy.ts`: `SHARED_DP_TOKEN=0`), or they bring the shared token back.
6. **Later.** Remove the `DataPlaneToken` parameters from both templates and the shared-token path from the control
   plane. Dropping a parameter is a template change for an admin to review (CI simply stops passing it); do it only
   once both stacks have it empty.
