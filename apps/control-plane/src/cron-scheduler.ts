import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { schedulableCrons, scheduleNameFor, type CronRule, type ScheduledCron } from "./cron-rules.ts";
import { CRON_RUN_TIMEOUT_MS, runCron, type CronRunnerDeps } from "./cron-runner.ts";
import { PLANS } from "./plans.ts";
import type { AppRecord, ControlPlaneStore, CronRunStatus } from "./store/index.ts";
import type { QuotaAccount } from "./store/quotas.ts";

/**
 * Scheduled crons (issue #12, docs/operations/crons.md). Each `[[crons]]` entry of a live app's easier.toml is an
 * EventBridge Scheduler schedule in the control plane's account (group `easier-<env>-crons`, the cron's time zone).
 * Its target is an SQS queue, not the app: Scheduler can't call HTTPS, and the run has to wake a sleeping container
 * app and wait for it before the signed POST (the same sequence as "Run now", cron-runner.ts), which takes minutes and
 * state only the control plane has. So each firing is a message `{ v, schedule, app_id, cron, token, scheduled_at }`
 * that a control-plane task takes from the queue and runs; IAM lets only the schedules' role send to the queue, and the
 * `token` (an HMAC of the schedule under the cron secret) is checked on every message on top of that.
 *
 * What is scheduled follows the database, never the request that changed it: a pass (every minute, and right after a
 * deploy, rollback, pause, resume or delete asks for one with `kick()`) reads every app that should run crons (active,
 * not a PR preview: previews don't run their parent's jobs) and its live manifest's schedulable crons, within the
 * owner's plan (`plan()`: what runs too often, or beyond `scheduled_crons`, isn't scheduled), and makes EventBridge
 * match, recording each schedule (`cron_schedules`) before writing it, so none is ever unknown here:
 * - a schedule whose definition changed (or was never written, or whose write failed) is written again, under a
 *   per-schedule claim (several control-plane tasks run this), with a backoff after failures;
 * - a schedule no live cron wants any more (a deploy without it, a deleted, paused or budget-paused app, over plan) is
 *   deleted;
 * - every hour, the group is listed: a recorded schedule EventBridge doesn't have is written again, and one EventBridge
 *   has that no record knows (someone created it by hand) is deleted, under a claim of its name, unless it's wanted
 *   or recorded by then.
 *
 * Runs: a message is acted on only with a matching token, a `scheduled_at` within [now - 1 day, now + 2 minutes] and a
 * recorded schedule; it runs once per scheduled time (`cron_runs.run_key`), however often SQS delivers it. A run that
 * can't happen is recorded as `missed`, never silently dropped: the app couldn't start, the message came more than
 * `lateAfterMs` after its time while the control plane wasn't taking runs (`maxBacklogMs` when it was, just busy), a
 * later run of the cron had started well before, its delivery failed (the dead-letter queue), or the task stopped
 * mid-run. A cron that starts failing, and one that recovers, is noted in the app's log (`cron.failing`,
 * `cron.recovered`); each run is in its history (Jobs tab).
 */

/** A schedule as EventBridge Scheduler is asked to hold it. */
export interface ScheduleDefinition {
  readonly name: string;
  /** `cron(…)` or `rate(…)`. */
  readonly expression: string;
  readonly timezone: string;
  /** The message body the schedule sends (with Scheduler's `<aws.scheduler.…>` placeholders). */
  readonly input: string;
  readonly description: string;
}

export interface QueueMessage {
  readonly body: string;
  readonly receiptHandle: string;
  /**
   * The message's string attributes (read on the dead-letter queue: EventBridge Scheduler puts why it couldn't deliver
   * there, `ERROR_CODE`, `ERROR_MESSAGE`, …); logged, never trusted.
   */
  readonly attributes?: Readonly<Record<string, string>>;
}

/** The queue scheduled runs arrive on, and the dead-letter queue of what EventBridge (or SQS) couldn't deliver. */
export type CronQueue = "runs" | "dead";

/** The AWS side (cron-aws.ts; testing/fake-scheduler.ts in tests). */
export interface CronSchedulerAws {
  /** Creates the schedule in the group, or replaces its definition. */
  putSchedule(definition: ScheduleDefinition, signal: AbortSignal): Promise<void>;
  /** Deletes the schedule; one that doesn't exist counts as deleted. */
  deleteSchedule(name: string, signal: AbortSignal): Promise<void>;
  /** Every schedule's name in the group. */
  listSchedules(signal: AbortSignal): Promise<readonly string[]>;
  /** Up to `max` messages (at most 10), waiting up to `waitSeconds` for the first. */
  receive(queue: CronQueue, max: number, waitSeconds: number, signal: AbortSignal): Promise<readonly QueueMessage[]>;
  deleteMessage(queue: CronQueue, receiptHandle: string): Promise<void>;
}

export interface CronSchedulerOptions {
  readonly now?: () => number;
  /** Between passes (default 1 minute). */
  readonly intervalMs?: number;
  /** How long a pass holds a schedule it writes (default 2 minutes). */
  readonly claimMs?: number;
  /** Between checks of the group against the records (default 1 hour). */
  readonly verifyEveryMs?: number;
  /** A message this long after its scheduled time is recorded as missed instead of run (default 15 minutes). */
  readonly lateAfterMs?: number;
  /**
   * A message delayed by this task's own backlog (it was taking runs since before the firing, just busy: a midnight
   * burst of `@daily` crons) still runs up to this long after its time (default 1 hour); `lateAfterMs` otherwise.
   */
  readonly maxBacklogMs?: number;
  /**
   * A message whose `scheduled_at` is older than this (default 1 day, the runs queue's retention) can't be a real
   * firing still on its way: refused, not even recorded as missed. Newer than now + 2 minutes: refused too.
   */
  readonly maxAgeMs?: number;
  /**
   * A later firing of the cron makes an earlier one missed only when it started at least this long before the earlier
   * one was handled (default 1 minute): firings of a short backlog handled side by side all run.
   */
  readonly supersedeMarginMs?: number;
  /** Runs in progress at once, per task (default 64; `EASIER_CRON_MAX_IN_FLIGHT`). */
  readonly maxInFlight?: number;
  /** Runs' history is kept this long (default 30 days). */
  readonly keepRunsMs?: number;
  /** Long polling of the runs queue (default 20 s, SQS's maximum). */
  readonly waitSeconds?: number;
  /** After a failed receive, the next one is tried this much later (default 5 s). */
  readonly receiveRetryMs?: number;
  readonly log?: (line: string) => void;
}

/** The message a schedule sends; `scheduled_at` etc. are filled in by EventBridge Scheduler at each firing. */
interface RunMessage {
  readonly v: 1;
  readonly schedule: string;
  readonly app_id: string;
  readonly cron: string;
  readonly token: string;
  readonly scheduled_at: string;
  readonly execution_id?: string;
}

const MINUTE = 60_000;
/**
 * Receives of the runs queue failing for longer than this (since the last one that worked) mean the task wasn't taking
 * runs: what waited meanwhile is late because of that, and gets `lateAfterMs`, not the backlog's `maxBacklogMs`. A
 * shorter blip (one failed receive, retried 5 s later) keeps the allowance.
 */
const RECEIVE_GAP_MS = MINUTE;
/** A firing may be this far in the future (clock skew between EventBridge and the task). */
const EARLY_MS = 2 * MINUTE;
/** Scheduler's `<aws.scheduler.scheduled-time>`: an ISO 8601 time with its zone, `2026-12-15T09:00:00Z`. */
const SCHEDULED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
export const DEFAULT_MAX_IN_FLIGHT = 64;

function backoffMs(attempts: number): number {
  return Math.min(MINUTE * 2 ** Math.max(0, attempts - 1), 60 * MINUTE);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function minutes(n: number): string {
  return `${n} minute${n === 1 ? "" : "s"}`;
}

/** "3 minutes", "2 hours". */
function duration(ms: number): string {
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return `${Math.round(minutes / 60)} hours`;
}

/** Whether an app runs its crons on schedule: live (not paused, budget-paused, quarantined or deleted). */
export function runsCronsOnSchedule(app: Pick<AppRecord, "state">): boolean {
  return app.state === "active" || app.state === "sleeping";
}

interface Desired {
  readonly appId: string;
  readonly cron: ScheduledCron;
  readonly definition: ScheduleDefinition;
  readonly signature: string;
}

export class CronScheduler {
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly claimMs: number;
  private readonly verifyEveryMs: number;
  private readonly lateAfterMs: number;
  private readonly maxBacklogMs: number;
  private readonly maxAgeMs: number;
  private readonly supersedeMarginMs: number;
  private readonly maxInFlight: number;
  private readonly keepRunsMs: number;
  private readonly waitSeconds: number;
  private readonly log: (line: string) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private passing: Promise<unknown> | null = null;
  private consuming: Promise<void> | null = null;
  private again = false;
  private lastVerifiedAt = 0;
  /**
   * Since when this task has been taking runs off the queue without a break (null: not yet). A receive that works more
   * than `RECEIVE_GAP_MS` after the last one (they failed meanwhile) starts it again; a shorter blip doesn't.
   */
  private takingRunsSince: number | null = null;
  /** When the runs queue was last read (or a slot for a run came free after all were taken: busy, not broken). */
  private lastReceiveOkAt = 0;
  private readonly receiveRetryMs: number;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly abort = new AbortController();

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly aws: CronSchedulerAws,
    private readonly runner: CronRunnerDeps,
    options: CronSchedulerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? MINUTE;
    this.claimMs = options.claimMs ?? 2 * MINUTE;
    this.verifyEveryMs = options.verifyEveryMs ?? 60 * MINUTE;
    this.lateAfterMs = options.lateAfterMs ?? 15 * MINUTE;
    this.maxBacklogMs = Math.max(this.lateAfterMs, options.maxBacklogMs ?? 60 * MINUTE);
    this.maxAgeMs = Math.max(this.maxBacklogMs, options.maxAgeMs ?? 24 * 60 * MINUTE);
    this.supersedeMarginMs = options.supersedeMarginMs ?? MINUTE;
    this.maxInFlight = Math.max(1, options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT);
    this.keepRunsMs = options.keepRunsMs ?? 30 * 24 * 60 * MINUTE;
    this.waitSeconds = options.waitSeconds ?? 20;
    this.receiveRetryMs = options.receiveRetryMs ?? 5_000;
    this.log = options.log ?? ((line) => console.warn(line));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedulePass(5_000);
    this.consuming = this.consume();
  }

  /** Stops both loops; runs in progress are waited for up to `timeoutMs` (one cut short is recorded as missed later). */
  async stop(timeoutMs = 3_000): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.abort.abort();
    await Promise.race([Promise.all([this.passing, this.consuming, ...this.inFlight]), Bun.sleep(timeoutMs)]);
  }

  /** Asks for a pass soon (after a change to an app's crons or state); the minute's pass catches anything missed. */
  kick(): void {
    if (!this.running) return;
    if (this.passing) {
      this.again = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.schedulePass(1_000);
  }

  private schedulePass(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      this.passing = this.pass().catch((err: unknown) => this.log(`[crons] pass failed: ${String(err)}`));
      await this.passing;
      this.passing = null;
      const again = this.again;
      this.again = false;
      this.schedulePass(again ? 1_000 : this.intervalMs);
    }, delayMs);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Schedules

  /** The token a schedule's messages carry: only someone with the cron secret can make one this accepts. */
  private token(scheduleName: string, appId: string, cronName: string): string {
    return createHmac("sha256", this.runner.cronSecret)
      .update(`easier-cron-schedule:v1:${scheduleName}:${appId}:${cronName}`)
      .digest("hex");
  }

  /** The schedule EventBridge should hold for an app's cron, and the signature its record compares against. */
  definitionFor(
    appId: string,
    cron: ScheduledCron,
  ): { readonly definition: ScheduleDefinition; readonly signature: string } {
    const name = scheduleNameFor(appId, cron.rule.name);
    // Scheduler fills in the <aws.scheduler.…> placeholders at each firing; everything else is fixed.
    const message: RunMessage = {
      v: 1,
      schedule: name,
      app_id: appId,
      cron: cron.rule.name,
      token: this.token(name, appId, cron.rule.name),
      scheduled_at: "<aws.scheduler.scheduled-time>",
      execution_id: "<aws.scheduler.execution-id>",
    };
    const definition: ScheduleDefinition = {
      name,
      expression: cron.schedule.expression,
      timezone: cron.schedule.timezone,
      input: JSON.stringify(message),
      // Scheduler's description is at most 512 characters.
      description: `Easier cron '${cron.rule.name}' of app ${appId}`.slice(0, 512),
    };
    return { definition, signature: sha256(JSON.stringify(definition)) };
  }

  /** Every cron that should be scheduled now, by schedule name. */
  private async desired(): Promise<Map<string, Desired>> {
    return (await this.plan()).desired;
  }

  /**
   * The crons of an app that its owner's plan keeps off the schedule, by schedule name, with why (the Jobs tab and
   * `get_app_status` show them as not scheduled: over plan).
   */
  async overPlan(app: Pick<AppRecord, "owner_user_id">): Promise<ReadonlyMap<string, string>> {
    return (await this.plan(app.owner_user_id)).overPlan;
  }

  /**
   * What should be scheduled (of every owner, or one): the live apps' schedulable crons, within each owner's plan.
   * Deploys check the plan too (early feedback), but what is scheduled is decided here, so that a rollback, an app
   * deployed before the limits, a downgrade or two apps deployed at once can't schedule more than the plan allows: a
   * cron running more often than `cron_min_interval_minutes` isn't scheduled, and of the rest, the owner's first
   * `scheduled_crons` are (the oldest apps' first, then by cron name).
   */
  private async plan(ownerId?: string): Promise<{
    readonly desired: Map<string, Desired>;
    readonly overPlan: Map<string, string>;
  }> {
    const rows = await this.store.db.all<{ id: string; owner_user_id: string; manifest_json: string | null }>(
      `SELECT id, owner_user_id, manifest_json FROM apps
       WHERE state IN ('active', 'sleeping') AND manifest_json LIKE '%"crons"%'
         AND id NOT IN (SELECT preview_app_id FROM pr_previews)
         ${ownerId === undefined ? "" : "AND owner_user_id = ?"}
       ORDER BY owner_user_id, created_at, id`,
      ...(ownerId === undefined ? [] : [ownerId]),
    );
    const desired = new Map<string, Desired>();
    const overPlan = new Map<string, string>();
    const accounts = new Map<string, QuotaAccount>();
    const used = new Map<string, number>();
    for (const row of rows) {
      let crons: CronRule[] = [];
      try {
        const manifest = JSON.parse(row.manifest_json ?? "{}") as { crons?: unknown };
        crons = Array.isArray(manifest.crons) ? (manifest.crons as CronRule[]) : [];
      } catch {
        continue;
      }
      const schedulable = schedulableCrons(crons).sort((a, b) =>
        a.rule.name < b.rule.name ? -1 : a.rule.name > b.rule.name ? 1 : 0,
      );
      if (schedulable.length === 0) continue;
      let account = accounts.get(row.owner_user_id);
      if (!account) {
        account = await this.store.quotas.account(row.owner_user_id);
        accounts.set(row.owner_user_id, account);
      }
      const planName = PLANS[account.plan].name;
      const floor = account.limits.cron_min_interval_minutes;
      const max = account.limits.scheduled_crons;
      for (const cron of schedulable) {
        const name = scheduleNameFor(row.id, cron.rule.name);
        if (cron.schedule.minIntervalMinutes < floor) {
          overPlan.set(
            name,
            `Over plan: it runs every ${minutes(cron.schedule.minIntervalMinutes)}; the ${planName} plan runs crons at most every ${minutes(floor)}.`,
          );
          continue;
        }
        const count = used.get(row.owner_user_id) ?? 0;
        if (count >= max) {
          overPlan.set(
            name,
            `Over plan: the ${planName} plan schedules ${max} cron${max === 1 ? "" : "s"}, taken by the owner's older apps' crons (or this app's, by name). Remove crons to schedule this one.`,
          );
          continue;
        }
        used.set(row.owner_user_id, count + 1);
        const { definition, signature } = this.definitionFor(row.id, cron);
        desired.set(name, { appId: row.id, cron, definition, signature });
      }
    }
    return { desired, overPlan };
  }

  /**
   * One pass (see the class comment): writes what changed, deletes what's no longer wanted, checks the group hourly,
   * and records runs cut short, runs EventBridge couldn't deliver, and old runs' expiry.
   */
  async pass(): Promise<{
    readonly written: readonly string[];
    readonly deleted: readonly string[];
    readonly failed: readonly string[];
  }> {
    const signal = this.abort.signal;
    const written: string[] = [];
    const deleted: string[] = [];
    const failed: string[] = [];
    if (this.now() - this.lastVerifiedAt >= this.verifyEveryMs) {
      await this.verify(signal).catch((err: unknown) =>
        this.log(`[crons] checking the schedule group failed: ${String(err)}`),
      );
    }
    const desired = await this.desired();
    const records = new Map((await this.store.crons.schedules()).map((r) => [r.schedule_name, r]));
    for (const want of desired.values()) {
      if (signal.aborted) break;
      const name = want.definition.name;
      const record = records.get(name);
      if (record?.applied === want.signature) continue;
      const changed =
        !record || record.expression !== want.definition.expression || record.timezone !== want.definition.timezone;
      // After failures, retried once the backoff ends; a changed schedule (say, a fixed expression) is written at once.
      if (!changed && record.attempts > 0 && record.retry_at > this.now()) continue;
      if (changed) {
        await this.store.crons.upsertDesired({
          scheduleName: name,
          appId: want.appId,
          cronName: want.cron.rule.name,
          expression: want.definition.expression,
          timezone: want.definition.timezone,
          now: this.now(),
        });
      }
      const outcome = await this.underClaim(
        name,
        record?.attempts ?? 0,
        (s) => this.aws.putSchedule(want.definition, s),
        want.signature,
      );
      if (outcome === "done") written.push(name);
      if (outcome === "failed") failed.push(name);
    }
    for (const record of records.values()) {
      if (signal.aborted) break;
      if (desired.has(record.schedule_name)) continue;
      if (record.attempts > 0 && record.retry_at > this.now()) continue;
      const outcome = await this.underClaim(
        record.schedule_name,
        record.attempts,
        (s) => this.aws.deleteSchedule(record.schedule_name, s),
        null,
      );
      if (outcome === "done") deleted.push(record.schedule_name);
      if (outcome === "failed") failed.push(record.schedule_name);
    }
    await this.housekeeping(signal);
    return { written, deleted, failed };
  }

  /**
   * Runs `write` while holding the schedule's claim: records the result (`signature` written, or null: deleted), or the
   * failure with its backoff. "skipped" when another task holds the claim.
   */
  private async underClaim(
    name: string,
    attempts: number,
    write: (signal: AbortSignal) => Promise<void>,
    signature: string | null,
  ): Promise<"done" | "failed" | "skipped"> {
    const now = this.now();
    const until = now + this.claimMs;
    if (!(await this.store.crons.claim(name, until, now))) return "skipped";
    if (!(await this.store.crons.markWriting(name, until))) return "skipped";
    // The write stops when the claim would run out: past it another task may write the same schedule.
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(Math.max(1_000, this.claimMs / 2))]);
    try {
      await write(signal);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`[crons] ${signature === null ? "deleting" : "writing"} schedule ${name} failed: ${message}`);
      await this.store.crons.markFailed(name, message, this.now() + backoffMs(attempts + 1), until);
      return "failed";
    }
    if (signature === null) await this.store.crons.remove(name, until);
    else await this.store.crons.markApplied(name, signature, until, this.now());
    return "done";
  }

  /** The group against the records: what EventBridge lost is written again, what no record knows is deleted. */
  private async verify(signal: AbortSignal): Promise<void> {
    // Listed before the records are read: a schedule is recorded before it's created, so whatever the listing has
    // that the records then don't is one this control plane never made (or deleted since).
    const listed = new Set(await this.aws.listSchedules(signal));
    const records = await this.store.crons.schedules();
    const known = new Set(records.map((r) => r.schedule_name));
    for (const record of records) {
      if (record.applied && !listed.has(record.schedule_name)) {
        this.log(`[crons] schedule ${record.schedule_name} is missing from EventBridge; writing it again`);
        await this.store.crons.forgetApplied(record.schedule_name);
      }
    }
    const unknown = [...listed].filter((name) => !known.has(name));
    for (const name of unknown) {
      if (signal.aborted) break;
      await this.deleteUnknown(name, signal);
    }
    this.lastVerifiedAt = this.now();
  }

  /**
   * Deletes a schedule EventBridge has and no record knows, serialized with a pass creating it (a deploy brought the
   * cron back since the records were read): under a claim of its name (`claimUnknown`: a recorded schedule can't be
   * claimed that way, and a pass can't claim it meanwhile, so it can't write it or mark it applied), what is wanted and
   * its record are read again, and it's deleted only if it is still neither. A pass that recorded it during the delete
   * finds it unwritten afterwards and writes it again.
   */
  private async deleteUnknown(name: string, signal: AbortSignal): Promise<void> {
    const now = this.now();
    const until = now + this.claimMs;
    if (!(await this.store.crons.claimUnknown(name, until, now))) return;
    try {
      if ((await this.desired()).has(name)) return;
      const record = await this.store.crons.schedule(name);
      if (!record || record.app_id !== "" || record.claimed_until !== until) return;
      // Bound by the claim, not by when the delete starts: the reads above may have used some of it. With less than
      // half the claim left, it's left for the next check (another task may claim the name once it runs out).
      const left = until - this.now() - this.claimMs / 2;
      if (left < 1_000) {
        this.log(`[crons] not deleting schedule ${name}: its claim is about to run out; the next check will`);
        return;
      }
      this.log(`[crons] deleting schedule ${name}: no record of it`);
      await this.aws.deleteSchedule(name, AbortSignal.any([signal, AbortSignal.timeout(left)]));
    } finally {
      await this.store.crons.releaseUnknown(name, until);
    }
  }

  private async housekeeping(signal: AbortSignal): Promise<void> {
    const now = this.now();
    const interrupted = await this.store.crons.markInterrupted(
      now - (this.runner.timeoutMs ?? CRON_RUN_TIMEOUT_MS) - 5 * MINUTE,
      now,
    );
    if (interrupted > 0) this.log(`[crons] ${interrupted} run(s) were cut short (recorded as missed)`);
    await this.store.crons.pruneRuns(now - this.keepRunsMs);
    // What never reached a run (EventBridge couldn't deliver it to the queue, or SQS gave up after 5 receives):
    // logged with its attributes (why, when EventBridge says), then recorded as missed; checked like any run.
    for (let batch = 0; batch < 10 && !signal.aborted; batch++) {
      const messages = await this.aws.receive("dead", 10, 0, signal).catch((err: unknown) => {
        this.log(`[crons] reading the dead-letter queue failed: ${String(err)}`);
        return [] as const;
      });
      if (messages.length === 0) break;
      for (const message of messages) {
        const attributes = safeAttributes(message.attributes);
        this.log(`[crons] dead-letter message ${JSON.stringify(attributes)}`);
        const run = await this.accept(message.body);
        if (run) {
          const code = attributes["ERROR_CODE"];
          await this.store.crons.recordMissed({
            appId: run.message.app_id,
            cronName: run.message.cron,
            runKey: this.runKey(run.message, run.scheduledAt),
            scheduledAt: run.scheduledAt,
            detail: `Delivery failed${code && /^[\w.:-]{1,64}$/.test(code) ? ` (${code})` : ""}; it didn't run.`,
            now: this.now(),
          });
        }
        await this.aws.deleteMessage("dead", message.receiptHandle);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Runs

  /** Takes runs off the queue while running, at most `maxInFlight` at once. */
  private async consume(): Promise<void> {
    while (this.running) {
      if (this.inFlight.size >= this.maxInFlight) {
        await Promise.race(this.inFlight);
        // Busy until now, not broken: a receive failing right after doesn't end the backlog allowance.
        if (this.takingRunsSince !== null) this.lastReceiveOkAt = this.now();
        continue;
      }
      let messages: readonly QueueMessage[];
      try {
        messages = await this.aws.receive(
          "runs",
          Math.min(10, this.maxInFlight - this.inFlight.size),
          this.waitSeconds,
          this.abort.signal,
        );
        const now = this.now();
        if (this.takingRunsSince === null || now - this.lastReceiveOkAt > RECEIVE_GAP_MS) this.takingRunsSince = now;
        this.lastReceiveOkAt = now;
      } catch (err) {
        if (!this.running) return;
        // `takingRunsSince` stays: the next receive that works starts it again if this lasted over RECEIVE_GAP_MS (what
        // waited meanwhile is late because of the outage), and keeps it after a blip (a backlog stays a backlog).
        this.log(`[crons] reading the runs queue failed: ${String(err)}`);
        await Bun.sleep(this.receiveRetryMs);
        continue;
      }
      for (const message of messages) {
        const done: Promise<void> = this.handle(message)
          .catch((err: unknown) => this.log(`[crons] handling a run failed (it comes back): ${String(err)}`))
          .finally(() => this.inFlight.delete(done));
        this.inFlight.add(done);
      }
    }
  }

  /**
   * A message as a firing, or null (logged) when it isn't one to act on: not a cron run, a token that doesn't match,
   * a `scheduled_at` that's missing, unreadable, older than `maxAgeMs` or more than 2 minutes ahead, or a schedule
   * this control plane has no record of for that app and cron.
   */
  private async accept(body: string): Promise<{ readonly message: RunMessage; readonly scheduledAt: number } | null> {
    const run = this.parse(body);
    if (!run) return null;
    const record = await this.store.crons.schedule(run.message.schedule);
    if (!record || record.app_id !== run.message.app_id || record.cron_name !== run.message.cron) {
      this.log(`[crons] refused a run of ${run.message.schedule}: no such schedule here`);
      this.kick();
      return null;
    }
    return run;
  }

  private parse(body: string): { readonly message: RunMessage; readonly scheduledAt: number } | null {
    let message: RunMessage;
    try {
      message = JSON.parse(body) as RunMessage;
    } catch {
      this.log("[crons] dropped a message that isn't JSON");
      return null;
    }
    if (
      message?.v !== 1 ||
      typeof message.schedule !== "string" ||
      typeof message.app_id !== "string" ||
      typeof message.cron !== "string" ||
      typeof message.token !== "string"
    ) {
      this.log("[crons] dropped a message that isn't a cron run");
      return null;
    }
    const expected = Buffer.from(this.token(message.schedule, message.app_id, message.cron), "hex");
    const got = Buffer.from(/^[0-9a-f]{64}$/.test(message.token) ? message.token : "", "hex");
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      this.log(`[crons] refused a run of ${message.schedule}: its token doesn't match`);
      return null;
    }
    const scheduledAt =
      typeof message.scheduled_at === "string" && SCHEDULED_AT.test(message.scheduled_at)
        ? Date.parse(message.scheduled_at)
        : Number.NaN;
    if (!Number.isFinite(scheduledAt)) {
      this.log(`[crons] refused a run of ${message.schedule}: no valid scheduled_at`);
      return null;
    }
    const now = this.now();
    if (scheduledAt > now + EARLY_MS || scheduledAt < now - this.maxAgeMs) {
      this.log(`[crons] refused a run of ${message.schedule}: scheduled_at ${message.scheduled_at} is out of range`);
      return null;
    }
    return { message, scheduledAt };
  }

  private runKey(message: RunMessage, scheduledAt: number): string {
    return `schedule:${message.app_id}:${sha256(message.cron).slice(0, 16)}:${scheduledAt}`;
  }

  /**
   * One delivered firing: run once per scheduled time (see the class comment), then the message is deleted. A failure
   * of the control plane itself (the database) leaves the message to come back.
   */
  async handle(delivered: QueueMessage): Promise<void> {
    const run = await this.accept(delivered.body);
    if (run) await this.runFiring(run.message, run.scheduledAt);
    await this.aws.deleteMessage("runs", delivered.receiptHandle);
  }

  private async runFiring(message: RunMessage, scheduledAt: number): Promise<void> {
    const app = await this.store.apps.getById(message.app_id);
    const cron = app ? (this.store.apps.manifest(app).crons ?? []).find((c) => c.name === message.cron) : undefined;
    const isPreview = app ? await this.store.crons.isPreview(app.id) : false;
    // A schedule the pass hasn't caught up with yet (the cron or app is gone, the app was paused): not run, and the
    // pass is asked to remove it.
    if (
      !app ||
      !cron ||
      !runsCronsOnSchedule(app) ||
      isPreview ||
      scheduleNameFor(app.id, cron.name) !== message.schedule
    ) {
      this.kick();
      return;
    }
    const runKey = this.runKey(message, scheduledAt);
    const missed = async (detail: string) => {
      const recorded = await this.store.crons.recordMissed({
        appId: app.id,
        cronName: cron.name,
        runKey,
        scheduledAt,
        detail,
        now: this.now(),
      });
      // Already recorded (delivered again, or run by another task): the log has its note, if any, already.
      if (recorded) await this.noteTransition(app, cron.name, "missed", detail);
    };
    const now = this.now();
    const late = now - scheduledAt;
    // Late because this task was busy (it has been taking runs since before the firing): run, up to `maxBacklogMs`.
    const backlog = this.takingRunsSince !== null && this.takingRunsSince <= scheduledAt;
    if (late > (backlog ? this.maxBacklogMs : this.lateAfterMs)) {
      await missed(
        `Delivered ${duration(late)} after its time (${backlog ? "the control plane was too busy" : "the control plane wasn't taking runs"}); not run.`,
      );
      return;
    }
    // A later firing that started a while ago ran in this one's place; one started just now is a backlog handled
    // side by side (out of order), and this one runs too.
    if (await this.store.crons.hasLaterScheduledRun(app.id, cron.name, scheduledAt, now - this.supersedeMarginMs)) {
      await missed("Delivered after a later run of this cron had started; not run.");
      return;
    }
    const ran = await runCron(this.runner, app, cron, { trigger: "schedule", runKey, scheduledAt });
    if (!ran) return; // This scheduled time ran (or is running) already.
    await this.noteTransition(app, cron.name, ran.outcome.status, ran.outcome.detail ?? "");
  }

  /**
   * The app's log notes when a cron starts failing (or missing runs) and when it recovers, not every run: compares the
   * run just recorded with the cron's scheduled run before it.
   */
  private async noteTransition(
    app: AppRecord,
    cronName: string,
    status: Exclude<CronRunStatus, "running">,
    detail: string,
  ): Promise<void> {
    const before = await this.store.crons.previousScheduledOutcome(app.id, cronName);
    const wasOk = before === null || before === "succeeded";
    if (status !== "succeeded" && wasOk) {
      await this.store.audit.record(
        app.id,
        "cron",
        "cron",
        "cron.failing",
        `Cron '${cronName}' ${status === "missed" ? "missed a run" : "failed"}: ${detail}`,
        { cron: cronName, status },
      );
    } else if (status === "succeeded" && !wasOk) {
      await this.store.audit.record(app.id, "cron", "cron", "cron.recovered", `Cron '${cronName}' ran again`, {
        cron: cronName,
      });
    }
  }
}

/** Message attributes as logged: string values only, cut short (Scheduler's error message can be long). */
function safeAttributes(attributes: QueueMessage["attributes"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(attributes ?? {}).slice(0, 20)) {
    if (typeof value === "string") out[key.slice(0, 64)] = value.slice(0, 300);
  }
  return out;
}

/** The scheduler's configuration (`EASIER_CRON_*`, set by the control-plane stack when `CronScheduler=enabled`). */
export interface CronSchedulerConfig {
  readonly region: string;
  readonly scheduleGroup: string;
  readonly queueUrl: string;
  readonly queueArn: string;
  readonly deadLetterQueueUrl: string;
  readonly deadLetterQueueArn: string;
  /** The role EventBridge Scheduler sends to the queues as. */
  readonly schedulerRoleArn: string;
  /** Runs in progress at once, per task (`EASIER_CRON_MAX_IN_FLIGHT`, default 64). */
  readonly maxInFlight: number;
}

/**
 * Null when scheduling is off (`EASIER_CRON_SCHEDULER` unset or `disabled`: crons only run with "Run now"); throws
 * when it's `enabled` without what it needs, or with no cron secret to sign runs with.
 */
export function loadCronSchedulerConfig(
  env: Record<string, string | undefined>,
  cronSecret: string,
): CronSchedulerConfig | null {
  const mode = (env["EASIER_CRON_SCHEDULER"] ?? "disabled").trim();
  if (mode === "" || mode === "disabled") return null;
  if (mode !== "enabled")
    throw new Error(`EASIER_CRON_SCHEDULER must be "enabled" or "disabled", not ${JSON.stringify(mode)}`);
  const need = (key: string): string => {
    const value = (env[key] ?? "").trim();
    if (!value) throw new Error(`EASIER_CRON_SCHEDULER=enabled requires ${key}`);
    return value;
  };
  if (!cronSecret) {
    throw new Error("EASIER_CRON_SCHEDULER=enabled requires EASIER_CRON_SECRET (not the development default)");
  }
  const inFlight = (env["EASIER_CRON_MAX_IN_FLIGHT"] ?? "").trim();
  if (inFlight && !/^[1-9]\d{0,3}$/.test(inFlight)) {
    throw new Error(`EASIER_CRON_MAX_IN_FLIGHT must be a whole number from 1 to 9999, not ${JSON.stringify(inFlight)}`);
  }
  return {
    region: need("AWS_REGION"),
    scheduleGroup: need("EASIER_CRON_SCHEDULE_GROUP"),
    queueUrl: need("EASIER_CRON_QUEUE_URL"),
    queueArn: need("EASIER_CRON_QUEUE_ARN"),
    deadLetterQueueUrl: need("EASIER_CRON_DLQ_URL"),
    deadLetterQueueArn: need("EASIER_CRON_DLQ_ARN"),
    schedulerRoleArn: need("EASIER_CRON_SCHEDULER_ROLE_ARN"),
    maxInFlight: inFlight ? Number(inFlight) : DEFAULT_MAX_IN_FLIGHT,
  };
}
