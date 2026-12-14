import type { DbQueries } from "./db/adapter.ts";
import type { AppRecord, CapacityLimits, ContainerServiceRecord, ControlPlaneStore } from "./store/index.ts";

/** What asked for a wake (`app.woke` records it). */
export type WakeTrigger =
  "request" | "anonymous" | "cron" | "webhook" | "status" | "run_now" | "operator" | "always_on";

export interface WakeRequest {
  readonly trigger: WakeTrigger;
  /** A visitor of a public app without a session (webhooks and signed crons are authenticated). */
  readonly anonymous: boolean;
  /** The anonymous visitor's address key (the IAP's: rightmost X-Forwarded-For entry, IPv6 by /64). */
  readonly client?: string;
  /** Operators may wake an app during its failed-wake cooldown. */
  readonly ignoreCooldown?: boolean;
  /** The class of the request that asked (browser, api, webhook, cron), recorded for the sleep log. */
  readonly requestClass?: string;
}

export type WakeRefusal =
  "not_found" | "quarantined" | "hold" | "stopped" | "too_many_awake_apps" | "anonymous_limit" | "anonymous_share";

/** The CP's answer to a wake (§6.6); `retry_after` in seconds. */
export type WakeAnswer =
  | { readonly state: "running" }
  | { readonly state: "starting" }
  | { readonly state: "refused"; readonly reason: WakeRefusal; readonly retry_after: number; readonly message: string }
  | { readonly state: "failed"; readonly retry_after: number; readonly message: string };

/** Anonymous wakes (§6.6): per app, per client across apps, per environment (each per hour), and awake slots. */
export const ANONYMOUS_WAKE_LIMITS = { perApp: 6, perClient: 3, perEnvironment: 300, slots: 10 } as const;

const HOUR = 3_600_000;
const REFUSAL_AUDIT_EVERY_MS = HOUR;

/** HTTP status of a wake answer (the body says the rest). */
export function wakeStatus(answer: WakeAnswer): number {
  if (answer.state === "running" || answer.state === "starting") return 200;
  if (answer.state === "failed") return 503;
  if (answer.reason === "not_found") return 404;
  if (answer.reason === "anonymous_limit") return 429;
  return 409;
}

function refused(reason: WakeRefusal, retryAfter: number, message: string): WakeAnswer {
  return { state: "refused", reason, retry_after: Math.max(1, Math.ceil(retryAfter)), message };
}

/** Whether the app sleeps (a sleep op, stopping or done, or a failed wake that ended asleep). */
export function isAsleep(row: ContainerServiceRecord): boolean {
  return row.state === "asleep";
}

/** The anonymous wake budgets one wake of `app` by `client` counts against: key, hourly limit, refusal message. */
function budgetKeys(app: AppRecord, client: string): Array<[string, number, string]> {
  return [
    [`app:${app.id}`, ANONYMOUS_WAKE_LIMITS.perApp, "This app was started by visitors too often this hour"],
    [
      `client:${app.env_id}:${client}`,
      ANONYMOUS_WAKE_LIMITS.perClient,
      "You started sleeping apps too often this hour",
    ],
    [`env:${app.env_id}`, ANONYMOUS_WAKE_LIMITS.perEnvironment, "Visitors started too many apps this hour"],
  ];
}

/**
 * Whether an anonymous wake is within every budget and the anonymous share of the slots: under the environment's
 * capacity lock, so every control-plane task counts the same. Null when allowed, else the refusal. Charges nothing
 * (`chargeAnonymousBudget` does, in the same transaction).
 */
async function anonymousBudgetRefusal(
  tx: DbQueries,
  app: AppRecord,
  client: string,
  now: number,
): Promise<WakeAnswer | null> {
  await tx.run("UPDATE runtime_capacity SET version = version + 1 WHERE env_id = ?", app.env_id);
  const window = Math.floor(now / HOUR) * HOUR;
  for (const [key, limit, message] of budgetKeys(app, client)) {
    const row = await tx.get<{ window_start: number | string; count: number | string }>(
      "SELECT window_start, count FROM wake_budget WHERE key = ?",
      key,
    );
    if (row && Number(row.window_start) === window && Number(row.count) >= limit) {
      return refused("anonymous_limit", (window + HOUR - now) / 1000, message);
    }
  }
  const anonymous = await tx.get<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM container_services c JOIN apps a ON a.id = c.app_id
     WHERE a.env_id = ? AND c.capacity_reserved = 1 AND c.woken_anonymously = 1 AND c.app_id != ?`,
    app.env_id,
    app.id,
  );
  if (Number(anonymous?.n ?? 0) >= ANONYMOUS_WAKE_LIMITS.slots) {
    return refused("anonymous_share", 300, "Too many apps were started by visitors; try again later");
  }
  return null;
}

/** Takes one anonymous wake from each budget, after `anonymousBudgetRefusal` allowed it in the same transaction. */
async function chargeAnonymousBudget(tx: DbQueries, app: AppRecord, client: string, now: number): Promise<void> {
  const window = Math.floor(now / HOUR) * HOUR;
  // Windows older than the previous hour are over: their rows go.
  await tx.run("DELETE FROM wake_budget WHERE window_start < ?", window - HOUR);
  for (const [key] of budgetKeys(app, client)) {
    await tx.run(
      `INSERT INTO wake_budget (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN wake_budget.window_start = excluded.window_start THEN wake_budget.count + 1 ELSE 1 END,
         window_start = excluded.window_start`,
      key,
      window,
    );
  }
}

/** Records a refused wake in the app's audit log, at most hourly. */
async function auditRefusal(store: ControlPlaneStore, app: AppRecord, answer: WakeAnswer, now: number): Promise<void> {
  if (answer.state !== "refused") return;
  const { changes } = await store.db.run(
    "UPDATE container_services SET wake_refused_audit_at = ? WHERE app_id = ? AND wake_refused_audit_at < ?",
    now,
    app.id,
    now - REFUSAL_AUDIT_EVERY_MS,
  );
  if (changes !== 1) return;
  await store.audit.record(app.id, "system", "system", "app.wake_refused", `A wake was refused: ${answer.message}`, {
    reason: answer.reason,
  });
}

/**
 * Asks for the app to be woken (§6.6). An awake app answers its state. A sleeping one, unless held, cooling down after
 * a failed wake, or over the anonymous budgets: its capacity slot is reserved (refused when the caps are full), and a
 * `wake` op queued (only into an empty slot: any other queued op starts the app anyway). An accepted wake counts as
 * the app's last request; a refused one doesn't. The caller kicks the reconcile loop.
 */
export async function requestWake(
  store: ControlPlaneStore,
  app: AppRecord | null,
  req: WakeRequest,
  options: { readonly capacity: CapacityLimits; readonly now: number },
): Promise<WakeAnswer> {
  const { now } = options;
  if (!app || app.state === "deleted" || app.runtime_tier !== "container") {
    return refused("not_found", 60, "No such container app");
  }
  if (app.state !== "active") return refused("quarantined", 300, "The app is paused by its owner");
  const row = await store.containerServices.get(app.id);
  if (!row) return refused("not_found", 60, "No such container app");
  if (row.maintenance_hold) return refused("hold", 300, "The app is under maintenance");
  if (!isAsleep(row)) {
    if (row.state === "running") return { state: "running" };
    if (row.state === "failed") return { state: "failed", retry_after: 60, message: "The app couldn't start" };
    if (row.state === "stopped") return refused("stopped", 300, "The app is stopped");
    return { state: "starting" };
  }
  if (row.next_op_kind) return { state: "starting" };
  if (row.wake_failed_until > now && !req.ignoreCooldown) {
    return {
      state: "failed",
      retry_after: Math.ceil((row.wake_failed_until - now) / 1000),
      message: row.last_error || "The app couldn't start",
    };
  }
  // Anonymous budgets: checked first, charged only once the capacity check passed (with the wake's queueing).
  const client = req.client || "unknown";
  if (req.anonymous) {
    await store.db.run("INSERT INTO runtime_capacity (env_id) VALUES (?) ON CONFLICT (env_id) DO NOTHING", app.env_id);
    const over = await store.db.transaction((tx) => anonymousBudgetRefusal(tx, app, client, now));
    if (over) {
      await auditRefusal(store, app, over, now);
      return over;
    }
  }
  const reserved = await store.containerServices.reserveCapacity(
    app.id,
    app.env_id,
    app.owner_email,
    options.capacity,
    now,
  );
  if (!reserved.reserved) {
    const answer = refused(
      "too_many_awake_apps",
      60,
      reserved.reason === "owner"
        ? `Its owner already has ${reserved.max} awake apps (their plan's limit)`
        : `${options.capacity.perEnvironment} apps are already awake in this environment`,
    );
    await auditRefusal(store, app, answer, now);
    return answer;
  }
  // A request (or a cron, a webhook, Run Now) counts as the app's last request; an operator's or always-on wake doesn't.
  const request = req.trigger !== "operator" && req.trigger !== "always_on";
  const over = await store.db.transaction(async (tx) => {
    // Checked again here (a concurrent wake may have spent the budget since the check: then no wake; the slot just
    // reserved goes back at the app's next idle check).
    if (req.anonymous) {
      const spent = await anonymousBudgetRefusal(tx, app, client, now);
      if (spent) return spent;
    }
    const queued = await store.containerServices.queue(tx, app.id, {
      kind: "wake",
      releaseId: app.active_release_id,
      actorId: "system",
      actorType: req.trigger,
    });
    // A concurrent wake (or another op) was queued since this request read the app (the IAP asks once per request
    // until it has an answer): that op starts the app. Like a wake finding one queued, this one is answered `starting`
    // and changes nothing: no budget is charged twice for one start, and the queued wake keeps its own requester.
    if (!queued) return null;
    if (req.anonymous) await chargeAnonymousBudget(tx, app, client, now);
    await tx.run(
      `UPDATE container_services SET
         woken_anonymously = ?,
         wake_class = ?,
         sleep_check_at = 0,
         last_request_at = CASE WHEN ? = 1 AND last_request_at < ? THEN ? ELSE last_request_at END,
         last_authenticated_request_at =
           CASE WHEN ? = 1 AND last_authenticated_request_at < ? THEN ? ELSE last_authenticated_request_at END
       WHERE app_id = ?`,
      req.anonymous ? 1 : 0,
      req.requestClass ?? "",
      request ? 1 : 0,
      now,
      now,
      request && !req.anonymous ? 1 : 0,
      now,
      now,
      app.id,
    );
    return null;
  });
  if (over) {
    await auditRefusal(store, app, over, now);
    return over;
  }
  return { state: "starting" };
}
