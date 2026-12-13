# Wake alarms (container sleep)

Three CloudWatch alarms watch container apps waking from sleep (design: `docs/design/4b-ecs-efs.md` §6.10). They
notify the alerts topic `easier-hosted-dev-alerts` (email, `[easier] …`), and again when they clear.

| Alarm | Fires when | Metric |
| --- | --- | --- |
| `easier-hosted-dev-wake-failed` | ≥ 1 wake failed in 5 minutes (`app.wake_failed`) | `WakeFailed`, Sum |
| `easier-hosted-dev-slow-wake` | a wake completed in 5 minutes took over 180 s (`app.woke` of a wake op) | `WakeDurationSeconds`, Maximum |
| `easier-hosted-dev-stuck-wake` | ≥ 1 wake still in progress 15 minutes after its op started, in two 5-minute periods in a row | `StuckWakes`, Maximum |

## How they work

- The control plane writes CloudWatch Embedded Metric Format lines (JSON on stdout) into its log group
  `/easier/hosted-dev/control-plane` (`apps/control-plane/src/wake-metrics.ts`). CloudWatch Logs turns them into metrics
  in the namespace `Easier/ControlPlane`. The only dimension is `Environment` (`hosted-dev`). App ids are plain fields
  of the lines: search for them in the logs, they are never dimensions. No metric filter and no IAM permission are
  involved.
  - `WakeFailed` / `WakeDurationSeconds`: one line for each `app.wake_failed` / `app.woke` audit event, after the
    transaction that recorded it committed. Both carry the op (`op_kind`).
  - `StartFromSleepSeconds`: instead of `WakeDurationSeconds` when the `app.woke` op wasn't a wake: a deploy,
    rollback, resume, restore or config op started the sleeping app (`op_kind` and `trigger` say which). It can
    include a cold image pull, so no alarm reads it; it's there to graph.
  - `StuckWakes`: a gauge. Every control-plane task counts once a minute, on its reconcile loop, and reports 0 too.
    It counts the environment's apps whose route is `waking`, or whose wake op is still stopping or starting, 15
    minutes (`STUCK_WAKE_AFTER_MS`) after the op started. The line lists the first 20 app ids (`app_ids`). Every task
    reports the same count; the alarm takes the maximum.
- The wake duration is `app.woke`'s `wake_duration_ms`: from the wake op starting (the reconciler picks up the queued
  wake, normally within about 5 s of the request) to the app serving. It includes the deployment gate, stray waits and
  the retry after an infrastructure failure. Only wake ops count (`trigger` `request`, `anonymous`, `cron`, `webhook`,
  `status`, `run_now`, `operator` or `always_on`). A deploy, rollback or resume of a sleeping app records `app.woke`
  too, but its line is `StartFromSleepSeconds`. The wake-failed and stuck-wake alarms also cover wake ops only: a
  deploy that fails to start a sleeping app shows up as a failed deploy, not as one of these alarms.
- Missing data never alarms (`TreatMissingData: notBreaching`). For the outcome metrics, missing data means no wakes.
  The outcome alarms show `INSUFFICIENT_DATA` until the first wake outcome.
- For `StuckWakes`, missing data means no control-plane task counted. Either the control plane is down, which
  `easier-hosted-dev-cp-no-healthy-targets` reports, or the count's query failed, which logs
  `[container-runtime] stuck wakes failed:`. The gauge only exists with `ContainerRuntime=ecs`.
- Which alarm catches a wake that never finishes:
  - **A start that hangs** fails at the start's 10-minute ceiling. An infrastructure failure is retried once, so
    `app.wake_failed` can come up to about 20 minutes after the op started, and the wake-failed alarm fires.
  - **Neither outcome:** for example, a wake waiting in stopping for a task that ECS never reports STOPPED (StopTask
    is sent after 5 minutes). The stuck-wake alarm fires, at about 25 minutes after the op started: 15 minutes, then
    two 5-minute periods.
  - **Overlap:** a wake that fails or completes after more than 15 minutes can trip the stuck-wake alarm too. A wake
    that slow is a problem either way.
- The slow-wake alarm only sees wakes that completed.

The metrics are best effort: each outcome is written once, after its transaction commits, so a control-plane crash
between the commit and the log line loses that one data point (the control plane never writes one twice; CloudWatch's own delivery isn't guaranteed exactly once). The audit log (`app.woke`,
`app.wake_failed`) is the exact record.

**The alarms only exist once an admin has deployed the ops stack** with this change (`ALERT_EMAIL=… scripts/deploy/ops-stack.sh`,
first with `--no-execute-changeset` to check the change set adds exactly the three alarms). Check:
`aws cloudwatch describe-alarms --profile private --region eu-west-1 --alarm-name-prefix easier-hosted-dev- --query "MetricAlarms[].AlarmName"`.

The alarms and their thresholds (`WakeFailedThreshold` = 1, `SlowWakeSeconds` = 180, `StuckWakeThreshold` = 1) belong
to the ops stack (`infra/ops/easier-ops.yaml`). An admin deploys or changes them with `scripts/deploy/ops-stack.sh`,
for example `scripts/deploy/ops-stack.sh SlowWakeSeconds=240`. CI deploys don't touch them. The 15 minutes are a
control-plane constant (`STUCK_WAKE_AFTER_MS`), not a parameter.

## First steps: wake failed

1. Find the app and the reason. Use CloudWatch Logs Insights on `/easier/hosted-dev/control-plane`:

   ```
   fields @timestamp, app_id, failures | filter event = "app.wake_failed" | sort @timestamp desc
   ```

   The log lines around it give the reason: `[container-runtime] wake of <app> failed to start: <reason>` and
   `[container-runtime] <app>: …`. The app's audit event `app.wake_failed` has the same message. The editor status
   shows `last_error`, the ECS diagnostics and the app's redacted log tail.
2. Decide whose failure it is:
   - **The app's own failure** ("failed its health checks", "stopped twice"): it is the owner's problem. The app is
     back asleep, and wakes are refused for 5 minutes, doubling up to 30. A deploy, rollback or resume ends the
     cooldown.
   - **Infrastructure** (image pull, EFS or task setup, ECS refusing the call, the 10-minute ceiling): it was already
     retried once. Check the app's ECS service events, ECR (does the image still exist?), the EFS access point and
     mount targets, and Cloud Map.
3. **Several apps at once** is a platform problem. Stop more apps from sleeping: set `ContainerSleepAllowlist` back to
   the smoke account, or `ContainerSleep=shadow` after waking every app. Both commands are in the containers runbook
   ("Sleep modes"). To retry one app during its cooldown, run `scripts/ops/container-wake.ts --app <id> --operator
   <email>` the same way as `hold`; the cooldown doesn't apply to operators.

## First steps: slow wake

Expected causes that aren't a platform fault:

- A deploy, rollback or resume of a sleeping app isn't judged by this alarm: it registers a new revision and may
  pull a new image, so it's reported as `StartFromSleepSeconds`, which doesn't alarm. To see how long they took, query
  `filter event = "app.woke" and ispresent(StartFromSleepSeconds)`.
- **An app that boots slowly**: the app's own health check may take up to its 3-minute start period. Read the app's
  log tail before treating it as a platform problem.
- **Many wakes at once**, e.g. `scripts/ops/container-wake.ts --all` before leaving enabled mode: concurrent image
  pulls can trip this alarm, and any failures trip wake-failed.

1. Find the wake:

   ```
   fields @timestamp, app_id, trigger, WakeDurationSeconds
   | filter event = "app.woke" and WakeDurationSeconds > 180 | sort @timestamp desc
   ```

2. Read the app's `app.woke` audit metadata, or the completion log line
   `wake op starting → steady […]: … (path …, gate N s, stray wait N s)`:
   - **`gate_s` high:** older ECS deployments stayed ACTIVE (it waits up to 120 s for them).
   - **`stray_wait_s` high:** a task of another deployment was waited out (up to 90 s).
   - **`via: cloud_map_healthy`** with a large `after_ecs_healthy_s`: completion waited for Cloud Map's HEALTHY. Is
     `CloudMapOnlyInstance` disabled, or did another instance still exist?
   - **`path: forced`** when `fast` was expected: is `WakeFastPath` disabled, or did a fast wake fail and its retry
     force a new deployment?
   - **None of those:** the time is the app's own boot, or the image pull and task setup. Compare with the app's
     earlier wakes. The health check's start period is 3 minutes.
3. A single slow wake of one app is usually that app. Repeated slow wakes across apps call for the kill switches
   (`WakeFastPath`, `CloudMapOnlyInstance`) or a look at ECS and Cloud Map in the containers runbook.

## First steps: stuck wake

1. Find the apps. They are listed in the gauge lines:

   ```
   fields @timestamp, StuckWakes, app_ids | filter event = "stuck_wakes" and StuckWakes > 0 | sort @timestamp desc
   ```

   Or run this against the control-plane database (the gauge's rule, as a diagnostic):

   ```sql
   SELECT app_id, state, op_kind, phase, last_error, to_timestamp(op_started_at / 1000) AS since
   FROM container_services
   WHERE (state = 'waking' OR (op_kind = 'wake' AND phase IN ('stopping', 'starting')))
     AND op_started_at < (extract(epoch FROM now()) * 1000 - 15 * 60000);
   ```

2. Follow the app's `[container-runtime] <app>: …` lines in the control-plane log:
   - **Stuck in `stopping`:** a task that won't stop. List the service's tasks (`aws ecs list-tasks --cluster
     easier-hosted-dev --service-name <app's service> --desired-status STOPPED`), then `describe-tasks`. A task that
     stays STOPPING or DEPROVISIONING long after the StopTask is an ECS-side problem. Stop it again, or open an AWS
     support case. Once ECS reports it STOPPED, the wake goes on by itself. Nothing in the control plane abandons the
     wake: a maintenance hold also waits for the current op to settle.
   - **Stuck in `starting`:** it should end at the 10-minute ceiling. If it doesn't, check that the control plane's
     reconcile loop is alive (recent `[container-runtime]` lines, no repeated `… failed:` errors).

## Testing the alarms

Both tests below send real emails to the alerts topic (ALARM, then OK when the alarm clears), and the end-to-end test
leaves its data point in the real metric history. Expect them; nothing else is affected.

- **Notification path only:** this sets the state until the next evaluation, within a minute:

  ```bash
  aws cloudwatch set-alarm-state --profile private --region eu-west-1 \
    --alarm-name easier-hosted-dev-wake-failed --state-value ALARM --state-reason "test"
  ```

- **End to end** (log line → metric → alarm): write one EMF line into a test stream of the control-plane log group.
  The alarm fires within about 5 minutes and clears in the next quiet period:

  ```bash
  now=$(($(date +%s) * 1000))
  line=$(jq -nc --argjson t "$now" '{_aws: {Timestamp: $t, CloudWatchMetrics: [{Namespace: "Easier/ControlPlane",
    Dimensions: [["Environment"]], Metrics: [{Name: "WakeFailed", Unit: "Count"}]}]},
    Environment: "hosted-dev", WakeFailed: 1, event: "app.wake_failed", app_id: "alarm-test", failures: 1}')
  aws logs create-log-stream --profile private --region eu-west-1 \
    --log-group-name /easier/hosted-dev/control-plane --log-stream-name alarm-test || true
  aws logs put-log-events --profile private --region eu-west-1 \
    --log-group-name /easier/hosted-dev/control-plane --log-stream-name alarm-test \
    --log-events "$(jq -nc --argjson t "$now" --arg m "$line" '[{timestamp: $t, message: $m}]')"
  # CloudWatch extracts the metric when the line is ingested, so the stream can go at once.
  aws logs delete-log-stream --profile private --region eu-west-1 \
    --log-group-name /easier/hosted-dev/control-plane --log-stream-name alarm-test
  ```

  - **Slow wake:** use `WakeDurationSeconds` with `"Unit":"Seconds"` and a value over 180 instead.
  - **Stuck wake:** use `StuckWakes: 1` with `event: "stuck_wakes"` and `app_ids: ["alarm-test"]`. Write it twice,
    about 5 minutes apart, so the value lands in two periods in a row; the real gauge's zeros don't lower the
    maximum.
- **Metrics arriving from real wakes:**
  `aws cloudwatch list-metrics --profile private --region eu-west-1 --namespace Easier/ControlPlane`.
