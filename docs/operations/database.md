# Control-plane database: Aurora to RDS

The control plane's database was Aurora PostgreSQL 16 Serverless v2 (`easier-hosted-dev-cp-pg`, 0–2 ACU). Running
tasks keep it at the 0.5 ACU floor, about $73 a month, for a database of about 55 MB (`VolumeBytesUsed`, December
2026). It moves to an RDS PostgreSQL instance, `db.t4g.micro`, about $13 a month plus $2.50 of storage
([#18](https://github.com/Siemko/easier/issues/18)).

## Design

Parameters of the control-plane stack (`infra/control-plane/easier-control-plane.yaml`):

| Parameter | Default | Meaning |
| --- | --- | --- |
| `AuroraDatabase` | `enabled` | The Aurora cluster and its instance. `disabled` deletes them; the cluster keeps a final snapshot (`DeletionPolicy: Snapshot`). |
| `RdsDatabase` | `disabled` | The RDS instance `easier-hosted-dev-cp-db`. |
| `DatabaseEngine` | `aurora` | Which one `DATABASE_URL` points at (`aurora` needs `AuroraDatabase=enabled`, `rds` needs `RdsDatabase=enabled`). |
| `DbInstanceClass` | `db.t4g.micro` | The RDS instance class. |

The instance: PostgreSQL 16.15 (Aurora's version; minor upgrades automatic), single-AZ, gp3 20 GB growing by itself
up to 50 GB, encrypted with the account's RDS key (`aws/rds`, as Aurora), automated backups for 7 days (Aurora kept
1), deletion protection, Performance Insights and enhanced monitoring off, `DeletionPolicy`/`UpdateReplacePolicy:
Snapshot`. Same subnet group, security group, database name (`easier`), user (`easier_admin`) and password
(`DbMasterPassword`, a stack parameter, as before; `DATABASE_URL` is still a plain environment variable of the task
definition). The default parameter group (`default.postgres16`) fits 1 GB: `max_connections` is
`DBInstanceClassMemory/9531392` (about 80–100) against one task's pool of 10 plus one-off tasks, `shared_buffers` 25%
of memory, `rds.force_ssl=1` (`DATABASE_URL` has `sslmode=require`). T4g instances run in unlimited mode: sustained
CPU above the baseline costs extra rather than throttling.

While both databases exist **and `DatabaseEngine=aurora`**, the stack also has the task definition
`easier-hosted-dev-cp-dbcopy`: the stock `postgres:16` image (the control-plane image has no `pg_dump`), with both
host names and the password, run by an admin in the control plane's subnets and security group. The switch to RDS
deregisters it, so nothing can copy over or empty the database the control plane writes to; switching back to Aurora
brings it back. Its `MODE` (a container override) is:

- `copy`: refuses while anything else is connected to the Aurora database (`ALLOW_LIVE_SOURCE=1` skips that, for a
  rehearsal), while anything is connected to the RDS database, or while the RDS database holds any object (another
  schema, an extension other than `plpgsql`, any relation, function, type, operator or collation in `public`, an
  event trigger; it lists them); then `pg_dump` (custom format, one consistent snapshot) and `pg_restore` in one
  transaction (`--no-owner --no-privileges --exit-on-error`), `ANALYZE`, then `verify`;
- `verify`: the row count of every table, and `last_value` and `is_called` of every sequence read from the sequence
  itself, on both sides; exits 1 on any difference;
- `reset`: drops those objects and recreates `public` on the RDS database, only with `RESET_CONFIRM` set to its host
  name and nothing else connected to it.

The task's exit code is the outcome; the wrapper below returns it.

Permissions: the CI service role may create and change the instance and the task definition once the ops stack has
this change (`db:easier-hosted-dev-cp-db`, family `easier-hosted-dev-cp-dbcopy`). Deleting either database needs the
stateful guard off, and the Aurora removal's final snapshot the admin service role.

## Migration

**Prerequisites.** The template change is live (a Deploy after the merge); an admin has run
`scripts/deploy/ops-stack.sh` (the CI service role's new permissions). Pre-checks, read-only:

```bash
# Size and extensions, as a one-off task (the `ops` helper from dataplane-tokens.md):
ops bun -e 'const sql = new Bun.SQL(process.env.DATABASE_URL); console.log(await sql`SELECT pg_size_pretty(pg_database_size(current_database())) AS size, (SELECT string_agg(extname, ${","}) FROM pg_extension) AS extensions, version()`); process.exit(0)'
aws rds describe-orderable-db-instance-options --profile private --region eu-west-1 --engine postgres \
  --engine-version 16.15 --db-instance-class db.t4g.micro --query 'OrderableDBInstanceOptions[?StorageType==`gp3`] | length(@)'
```

Expect tens of MB, only `plpgsql`, and a non-zero count (December 2026: 16.15 and 16.16 are offered with gp3).

1. **Create the instance** (no traffic, nothing copied):

   ```bash
   AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev-cp \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn --use-previous-template --set RdsDatabase=enabled
   aws rds describe-db-instances --profile private --region eu-west-1 --db-instance-identifier easier-hosted-dev-cp-db \
     --query 'DBInstances[0].[DBInstanceStatus,EngineVersion,DBInstanceClass,StorageType,AllocatedStorage,MaxAllocatedStorage,StorageEncrypted,BackupRetentionPeriod,DeletionProtection,PerformanceInsightsEnabled,MultiAZ]'
   ```

   Expect `ControlPlaneRdsInstance` and `DbCopyTaskDefinition` added and nothing else (about 10 minutes); the
   instance `available`. It costs from now on. Note its host name; steps 2 and 3 use it as `$rds_host`:

   ```bash
   rds_host=$(aws cloudformation describe-stacks --profile private --region eu-west-1 --stack-name easier-hosted-dev-cp \
     --query "Stacks[0].Outputs[?OutputKey=='RdsEndpoint'].OutputValue | [0]" --output text)
   echo "$rds_host"     # easier-hosted-dev-cp-db.<id>.eu-west-1.rds.amazonaws.com
   ```

   Shell variables and functions last only in the shell that set them: in a new terminal (the maintenance window
   often is one), run this command and step 2's `dbcopy` definition again.

   To back out later: leave it empty, or remove it as in step 6 with `RdsDatabase=disabled` (deletion protection off
   first: `aws rds modify-db-instance --db-instance-identifier easier-hosted-dev-cp-db --no-deletion-protection
   --apply-immediately`).

   **If the update fails and rolls back** after the instance was created, the rollback has to delete it and can't:
   deletion protection and the stateful guard both refuse, and the CI service role may not write its final snapshot.
   The stack ends in `UPDATE_ROLLBACK_FAILED`. Recover as an admin:

   ```bash
   aws=(aws --profile private --region eu-west-1)
   "${aws[@]}" rds modify-db-instance --db-instance-identifier easier-hosted-dev-cp-db --no-deletion-protection --apply-immediately
   scripts/deploy/ops-stack.sh ProtectStatefulResources=false
   "${aws[@]}" cloudformation continue-update-rollback --stack-name easier-hosted-dev-cp \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   "${aws[@]}" cloudformation wait stack-rollback-complete --stack-name easier-hosted-dev-cp   # UPDATE_ROLLBACK_COMPLETE
   scripts/deploy/ops-stack.sh ProtectStatefulResources=true
   ```

   The rollback leaves a final snapshot of the empty instance (delete it). If the instance is in a state where
   `modify-db-instance` is refused (`failed`, `incompatible-…`), add `--resources-to-skip ControlPlaneRdsInstance` to
   `continue-update-rollback` instead and delete the instance by hand once it allows it: until then a new
   `RdsDatabase=enabled` fails on the name. Then fix the cause and run step 1 again.

2. **Rehearse** (required, about 2–3 minutes): copies a consistent snapshot while the control plane runs, to time
   the copy and catch restore errors before the window. This helper runs the task, prints its log (`dbcopy/dbcopy/<task id>`) and
   returns the container's exit code (non-zero, or no exit code because the task never ran, is a failure: stop):

   ```bash
   dbcopy() {  # dbcopy KEY=VALUE…   (environment overrides)
     local aws=(aws --profile private --region eu-west-1) sg env task code
     sg=$("${aws[@]}" cloudformation describe-stacks --stack-name easier-hosted-dev-cp \
       --query "Stacks[0].Outputs[?OutputKey=='CpTaskSecurityGroupId'].OutputValue | [0]" --output text)
     env=$(jq -nc '$ARGS.positional | map(split("=") | {name: .[0], value: (.[1:] | join("="))})' --args -- "$@")
     task=$("${aws[@]}" ecs run-task --cluster easier-hosted-dev --launch-type FARGATE \
       --task-definition easier-hosted-dev-cp-dbcopy \
       --network-configuration "awsvpcConfiguration={subnets=[subnet-0a6971c6e8d872095],securityGroups=[$sg],assignPublicIp=ENABLED}" \
       --overrides "$(jq -nc --argjson env "$env" '{containerOverrides:[{name:"dbcopy",environment:$env}]}')" \
       --query 'tasks[0].taskArn' --output text) || return
     echo "task ${task##*/}: waiting for it to stop…"
     "${aws[@]}" ecs wait tasks-stopped --cluster easier-hosted-dev --tasks "$task" || return
     "${aws[@]}" logs get-log-events --log-group-name /easier/hosted-dev/control-plane \
       --log-stream-name "dbcopy/dbcopy/${task##*/}" --limit 300 --query 'events[].message' --output text | tr '\t' '\n'
     "${aws[@]}" ecs describe-tasks --cluster easier-hosted-dev --tasks "$task" \
       --query 'tasks[0].[containers[0].exitCode, stoppedReason]' --output text | sed 's/^/exit code, stop reason: /'
     code=$("${aws[@]}" ecs describe-tasks --cluster easier-hosted-dev --tasks "$task" \
       --query 'tasks[0].containers[0].exitCode' --output text)
     [ "$code" = 0 ]
   }
   dbcopy MODE=copy ALLOW_LIVE_SOURCE=1 || echo "FAILED"   # its verify may differ on busy tables (iap_events…)
   dbcopy MODE=reset RESET_CONFIRM="$rds_host" || echo "FAILED"
   ```

   Go on only when the copy restored without errors (any verify difference is on tables written meanwhile, such as
   `iap_events`, `audit_events` or sessions) and the reset ended with `dbcopy: target emptied`: `copy` refuses a
   target that isn't empty.

3. **Maintenance window.** Announce it. Don't run the Deploy workflow during it. While the control plane is down the
   API, dashboard, CLI and MCP fail (503); apps keep serving from the IAP's last snapshot and signed-in app sessions
   keep working, but new app sign-ins fail, sleeping container apps can't wake (awake ones don't go to sleep), and
   `cp-no-healthy-targets` and the smoke test alert (expected).

   1. Scale the control plane to 0 and check nothing else holds a connection (one-off `ops` tasks):

      ```bash
      aws ecs update-service --profile private --region eu-west-1 --cluster easier-hosted-dev \
        --service easier-hosted-dev-cp --desired-count 0 --query 'service.desiredCount'
      aws ecs wait services-stable --profile private --region eu-west-1 --cluster easier-hosted-dev --services easier-hosted-dev-cp
      aws ecs list-tasks --profile private --region eu-west-1 --cluster easier-hosted-dev --family easier-hosted-dev-cp   # none
      ```

   2. Copy: `dbcopy MODE=copy`. Expect success (exit code 0), the source size, every table with its count, every
      sequence with its value, and `dbcopy: verify OK, N tables and M sequences match`. If it fails, read why, then
      `dbcopy MODE=reset RESET_CONFIRM="$rds_host"` (step 1) and retry, or abort: scale back to 1 (still on Aurora,
      nothing lost).
   3. Switch `DATABASE_URL`. Removing the copy task's definition doesn't stop a copy task that is still running, so
      first check that none is (expect no output):

      ```bash
      aws ecs list-tasks --profile private --region eu-west-1 --cluster easier-hosted-dev --family easier-hosted-dev-cp-dbcopy
      AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev-cp \
        --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn --use-previous-template --set DatabaseEngine=rds
      ```

      Expect `CpTaskDefinition` replaced (a new revision), `CpService` modified, `DbCopyTaskDefinition` removed,
      possibly `CpServiceDependencies`. CloudFormation may start the task itself (the template's `DesiredCount` is 1);
      only the new revision runs. If this update fails and rolls back, the service is back on Aurora and may be
      running and writing to it, while RDS may hold writes of the failed task: scale to 0 again (3.1), then
      `dbcopy MODE=reset RESET_CONFIRM="$rds_host"` and `dbcopy MODE=copy` (the rollback brought the task definition
      back) before trying again.
   4. Scale up and wait: `aws ecs update-service … --desired-count 1`, then `aws ecs wait services-stable …`. The
      task's log shows `easier control-plane listening … (db=postgres, …)` and no migration error.
   5. Smoke: `curl -sS https://api.easier.sh/healthz` (`iap_subscribers` back to at least 1 within a minute),
      `gh workflow run smoke.yml`, a dashboard sign-in, `easier apps`, an app sign-in through the IAP, waking a
      sleeping container app. The connections moved: `DatabaseConnections` of `easier-hosted-dev-cp-db` above 0 and
      the Aurora instance's at 0:

      ```bash
      for dim in DBInstanceIdentifier=easier-hosted-dev-cp-db DBInstanceIdentifier=easier-hosted-dev-cp-pg-1; do
        aws cloudwatch get-metric-statistics --profile private --region eu-west-1 --namespace AWS/RDS \
          --metric-name DatabaseConnections --dimensions "Name=${dim%%=*},Value=${dim#*=}" \
          --start-time "$(date -u -v-15M +%FT%TZ)" --end-time "$(date -u +%FT%TZ)" --period 300 --statistics Maximum \
          --query 'sort_by(Datapoints,&Timestamp)[].Maximum' --output text
      done
      ```

   **Downtime:** about 10–15 minutes of API: scaling to 0 about 1 minute (30 s deregistration); the copy task 2–3
   minutes (image pull, Aurora resuming if it paused, seconds for ~55 MB, the verify); the switch and scale-up 4–8
   minutes (a new task definition, task start, two health checks).

4. **Watch** for a few days: `CPUUtilization` and `CPUCreditBalance` (a burstable instance; a balance falling
   steadily means it's too small: `DbInstanceClass=db.t4g.small`, a restart), `FreeableMemory`, `DatabaseConnections`,
   `FreeStorageSpace`, `ReadLatency`/`WriteLatency` (`AWS/RDS`, `DBInstanceIdentifier=easier-hosted-dev-cp-db`), plus the
   control plane's 5xx alarm and the smoke test. Aurora still runs and costs meanwhile.

5. **Rollback** (while Aurora exists) points the control plane back at Aurora **as it was at the copy: everything
   written since the switch is lost** (sign-ins and tokens, deploys and releases recorded, sharing changes, audit
   events, the IAP sync outbox). Apps whose releases were deployed meanwhile fall back to their earlier releases at
   the IAP's next snapshot. Scale to 0 first (step 3.1's commands), so no rolling deployment has an old task writing
   to RDS while a new one writes to Aurora; then step 3.3's command with `--set DatabaseEngine=aurora`; then scale up
   and smoke as in 3.4 and 3.5. To keep the data written since instead, copy it back by hand in another window
   (`pg_dump` from RDS, `pg_restore` into an emptied Aurora): the task definition copies only Aurora → RDS (and
   returns with `DatabaseEngine=aurora`).

6. **Remove Aurora** (admin, after a week on RDS). The final snapshot needs the admin service role, and the deletion
   the guard off:

   ```bash
   scripts/deploy/ops-stack.sh ProtectStatefulResources=false
   aws=(aws --profile private --region eu-west-1)
   params=$("${aws[@]}" cloudformation describe-stacks --stack-name easier-hosted-dev-cp --query 'Stacks[0].Parameters[].ParameterKey' --output json |
     jq -c 'map(if . == "AuroraDatabase" then {ParameterKey: ., ParameterValue: "disabled"} else {ParameterKey: ., UsePreviousValue: true} end)')
   "${aws[@]}" cloudformation create-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-drop-aurora \
     --use-previous-template --parameters "$params" --capabilities CAPABILITY_NAMED_IAM \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   "${aws[@]}" cloudformation wait change-set-create-complete --stack-name easier-hosted-dev-cp --change-set-name admin-drop-aurora
   "${aws[@]}" cloudformation describe-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-drop-aurora \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   "${aws[@]}" cloudformation execute-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-drop-aurora
   "${aws[@]}" cloudformation wait stack-update-complete --stack-name easier-hosted-dev-cp
   scripts/deploy/ops-stack.sh ProtectStatefulResources=true
   "${aws[@]}" rds describe-db-cluster-snapshots --db-cluster-identifier easier-hosted-dev-cp-pg --snapshot-type manual \
     --query 'DBClusterSnapshots[].[DBClusterSnapshotIdentifier,Status,SnapshotCreateTime]' --output text
   ```

   Expect exactly `ControlPlaneDbCluster` and `ControlPlaneDbInstance` removed; anything else: stop. The stack keeps the admin service role until the next CI deploy passes its own. The final snapshot stays
   (cents a month); restoring it (`restore-db-cluster-from-snapshot`, outside the stack) is the last resort.

Afterwards: the pre-release snapshot in [Roll-forward-only releases](releases.md) is an instance snapshot, and the
baseline in [Costs](costs.md#baseline) gets a measured day.
