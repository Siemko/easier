/**
 * The wake metrics, as CloudWatch Embedded Metric Format lines: one JSON object per stdout line, which CloudWatch Logs
 * (the awslogs driver's /easier/<env>/control-plane) turns into metrics in METRICS_NAMESPACE, no API call or IAM
 * permission needed. The ops stack's wake alarms read them (infra/ops/easier-ops.yaml). The only dimension is the
 * environment: app ids are plain fields (searchable in the log, never a metric dimension).
 */
export const METRICS_NAMESPACE = "Easier/ControlPlane";

/**
 * A wake still in progress this long after its op started is stuck: past the start's 10-minute ceiling, and normally
 * past its one infrastructure retry's too.
 */
export const STUCK_WAKE_AFTER_MS = 15 * 60_000;
/** How often each control-plane task counts stuck wakes (StuckWakes). */
export const STUCK_WAKE_CHECK_MS = 60_000;
/** App ids listed in a StuckWakes line (the count is complete). */
const STUCK_WAKE_IDS_LISTED = 20;

export type WakeOutcome =
  /**
   * `app.woke`: the op (from the reconciler picking it up) to the app serving. `opKind` is the op that got it there:
   * `wake` for a wake asked for by a request, cron, webhook, status check, "Run now", an operator or always-on; a
   * deploy, rollback, resume, restore or config op starting the app from sleep otherwise.
   */
  | { readonly kind: "woke"; readonly durationMs: number; readonly trigger: string; readonly opKind: string }
  /** `app.wake_failed`: the wake ended asleep, with wakes refused for a cooldown. `opKind` is the op that failed. */
  | { readonly kind: "failed"; readonly failures: number; readonly opKind: string };

function emf(envId: string, now: number, name: string, unit: string, value: number, fields: Record<string, unknown>) {
  return JSON.stringify({
    _aws: {
      Timestamp: now,
      CloudWatchMetrics: [{ Namespace: METRICS_NAMESPACE, Dimensions: [["Environment"]], Metrics: [{ Name: name, Unit: unit }] }],
    },
    Environment: envId,
    [name]: value,
    ...fields,
  });
}

/**
 * The EMF line for one wake outcome: WakeDurationSeconds for a wake op, StartFromSleepSeconds for any other op starting
 * a sleeping app (a deploy's start can include a cold image pull; the slow-wake alarm reads WakeDurationSeconds only),
 * or WakeFailed = 1 (failed).
 */
export function wakeMetricLine(envId: string, appId: string, outcome: WakeOutcome, now: number): string {
  if (outcome.kind === "failed") {
    return emf(envId, now, "WakeFailed", "Count", 1, {
      event: "app.wake_failed",
      app_id: appId,
      failures: outcome.failures,
      op_kind: outcome.opKind,
    });
  }
  const name = outcome.opKind === "wake" ? "WakeDurationSeconds" : "StartFromSleepSeconds";
  return emf(envId, now, name, "Seconds", outcome.durationMs / 1000, {
    event: "app.woke",
    app_id: appId,
    trigger: outcome.trigger,
    op_kind: outcome.opKind,
  });
}

/** The gauge: how many of the environment's wakes are stuck (0 included), with the first ids. */
export function stuckWakesLine(envId: string, appIds: readonly string[], now: number): string {
  return emf(envId, now, "StuckWakes", "Count", appIds.length, {
    event: "stuck_wakes",
    app_ids: appIds.slice(0, STUCK_WAKE_IDS_LISTED),
  });
}
