import type { TaskObservation } from "@easier/aws-reconciler";
import type {
  ContainerServiceRecord,
  ContainerSleepFields,
  ControlPlaneStore,
  IapActivityRecord,
  IapMemberRecord,
} from "./store/index.ts";
import { makeId } from "./store/index.ts";

/**
 * Sleep of idle container apps (docs/design/4b-ecs-efs.md §6). `shadow` (rollout step 1) evaluates the sleep rule
 * and records its decisions without stopping anything; sleeping itself ships later.
 */
export type ContainerSleepMode = "disabled" | "shadow";

export function loadContainerSleepMode(env: Record<string, string | undefined>): ContainerSleepMode {
  const mode = env["EASIER_CONTAINER_SLEEP"] || "disabled";
  if (mode === "disabled" || mode === "shadow") return mode;
  throw new Error("EASIER_CONTAINER_SLEEP must be 'disabled' or 'shadow' (sleeping itself ships in a later step)");
}

const MINUTE = 60_000;
export const IDLE_WINDOW_MS = 60 * MINUTE;
/** After an op (not a request) started a sleeping app, until its first request. */
export const SHORT_IDLE_WINDOW_MS = 10 * MINUTE;
/** A member whose latest report is older blocks every sleep. */
export const REPORT_FRESH_MS = 2 * MINUTE;
/** Silent members are checked with ECS at most this often. */
const MEMBER_CHECK_EVERY_MS = MINUTE;
const TICK_MS = 30_000;

/** Why an app doesn't sleep (stored as `sleep_blocked_by`). */
export type SleepBlocker =
  | "op_in_progress"
  | "queued_op"
  | "hold"
  | "no_reporters"
  | "unverified_member"
  | "stale_report"
  | "in_flight"
  | "recent_request";

export interface SleepVerdict {
  readonly blocker: SleepBlocker | null;
  readonly windowMs: number;
  /** The later of the last request and the last op completion (state change for failed or restarting apps). */
  readonly idleSince: number;
  /** When the app sleeps if nothing changes (the confirmation adds up to one report interval). */
  readonly dueAt: number;
}

/** The idle window and its start, from the row alone. */
export function idleWindow(row: ContainerServiceRecord): Pick<SleepVerdict, "windowMs" | "idleSince" | "dueAt"> {
  const lastChange =
    row.phase === "steady" ? Math.max(row.phase_started_at, row.restarting_since) : row.phase_started_at;
  const short = row.short_idle_since > 0 && row.last_request_at <= row.short_idle_since;
  const windowMs = short ? SHORT_IDLE_WINDOW_MS : IDLE_WINDOW_MS;
  const idleSince = Math.max(row.last_request_at, lastChange);
  return { windowMs, idleSince, dueAt: idleSince + windowMs };
}

/**
 * The sleep rule (§6.5) for an awake app: eligible in `steady` (running or restarting) or `failed`, with nothing
 * queued and no hold; every member reported in the last 2 minutes, none has a request to it in flight; and the idle
 * window passed since the last request or op completion. No members never authorize a sleep.
 */
export function sleepVerdict(input: {
  readonly row: ContainerServiceRecord;
  readonly members: readonly IapMemberRecord[];
  readonly activity: readonly IapActivityRecord[];
  readonly now: number;
}): SleepVerdict {
  const { row, members, activity, now } = input;
  const window = idleWindow(row);
  const blocker: SleepBlocker | null =
    row.phase !== "steady" && row.phase !== "failed"
      ? "op_in_progress"
      : row.next_op_kind
        ? "queued_op"
        : row.maintenance_hold
          ? "hold"
          : members.length === 0
            ? "no_reporters"
            : members.some((m) => !m.verified)
              ? "unverified_member"
              : members.some((m) => m.last_report_at < now - REPORT_FRESH_MS)
                ? "stale_report"
                : activity.some((a) => a.app_id === row.app_id && a.in_flight > 0)
                  ? "in_flight"
                  : window.dueAt > now
                    ? "recent_request"
                    : null;
  return { blocker, ...window };
}

/** What the status and logs call the app's sleep state. */
export function sleepDecision(row: ContainerSleepFields): string {
  if (row.slept_at) return "asleep";
  if (row.sleep_check_at) return "confirming";
  return row.sleep_blocked_by || "none";
}

/** Ops that start a sleeping app (config changes and restores don't: they wait for the next start). */
const STARTING_OPS = new Set(["deploy", "rollback", "resume"]);

export interface ContainerSleepAws {
  describeTasks(
    taskArns: readonly string[],
  ): Promise<{ readonly tasks: readonly TaskObservation[]; readonly missing: readonly string[] }>;
}

/**
 * Evaluates the sleep rule of every awake container app of the environment, with the confirmation by a newer report
 * from every member, and keeps the IAP membership current: a silent member is retired once ECS reports its task
 * STOPPED (or no longer knows it); a lookup that fails is inconclusive, and the member keeps blocking sleeps. In
 * shadow mode a "sleep" only records that the app would sleep (`slept_at`, a `container_sleep_shadow` row), and the
 * first request after it closes that row: the share of would-be sleeps followed by a request within 10 minutes is
 * the shadow mode's success signal.
 */
export class ContainerSleep {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<void> | null = null;
  /** Members whose last ECS lookup failed (logged once per streak). */
  private readonly inconclusive = new Set<string>();

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly aws: ContainerSleepAws,
    readonly mode: ContainerSleepMode,
    private readonly envId: string,
    /** The environment's AWS account (the data plane's). */
    private readonly accountId: string,
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = (line) => console.info(line),
  ) {}

  start(): void {
    if (this.mode === "disabled" || this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.ticking;
  }

  /**
   * Registers an IAP task of `envId` as a member. Until per-environment data-plane tokens, the shared token doesn't say
   * which environment an IAP belongs to, so the registration is checked; but serving never depends on AWS answering:
   * - its ARN must name this environment's account and cluster `easier-<env>` (deterministic: `rejected`);
   * - ECS must describe it as a running task of the IAP service (`service:easier-<env>-iap`). A conclusive "no"
   *   (another service's task, STOPPED, unknown to ECS) is `rejected`; a failed lookup registers it `unverified`: it
   *   blocks sleeps until a later check verifies it (see checkMembers).
   * `skipped` when sleep is disabled (no membership) or the environment isn't this control plane's container one.
   */
  async registerIap(envId: string, taskArn: string): Promise<"ok" | "unverified" | "rejected" | "skipped"> {
    if (this.mode === "disabled" || envId !== this.envId) return "skipped";
    const m = /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:(\d{12}):task\/([^/]+)\/[A-Za-z0-9]+$/.exec(taskArn);
    if (!m || m[1] !== this.accountId || m[2] !== `easier-${envId}`) return "rejected";
    const found = await this.lookupIap(taskArn);
    if (found.kind === "not_iap") return "rejected";
    if (found.kind === "inconclusive") {
      console.warn(`[container-sleep] can't verify IAP task ${taskArn} (${found.error}); registered unverified`);
    }
    await this.store.iapActivity.register(envId, taskArn, this.now(), found.kind === "inconclusive" ? found.error : "");
    return found.kind === "iap" ? "ok" : "unverified";
  }

  /** What ECS says about a member's task; any failure to ask is inconclusive. */
  private async lookupIap(
    taskArn: string,
  ): Promise<
    | { readonly kind: "iap" }
    | { readonly kind: "not_iap"; readonly reason: string }
    | { readonly kind: "inconclusive"; readonly error: string }
  > {
    try {
      const { tasks, missing } = await this.aws.describeTasks([taskArn]);
      if (missing.includes(taskArn)) return { kind: "not_iap", reason: "ECS no longer knows its task" };
      const task = tasks.find((t) => t.taskArn === taskArn);
      if (!task) return { kind: "inconclusive", error: "ECS didn't describe the task" };
      if (task.lastStatus === "STOPPED") return { kind: "not_iap", reason: "ECS reports its task STOPPED" };
      if (task.group !== `service:easier-${this.envId}-iap`) {
        return { kind: "not_iap", reason: `its task belongs to ${task.group || "no service"}, not the IAP service` };
      }
      return { kind: "iap" };
    } catch (err) {
      return { kind: "inconclusive", error: (err as Error).message };
    }
  }

  /** One evaluation pass (not overlapping another). */
  tick(): Promise<void> {
    if (this.mode === "disabled") return Promise.resolve();
    this.ticking ??= this.pass()
      .catch((err: unknown) => console.error("[container-sleep] pass failed:", err))
      .finally(() => {
        this.ticking = null;
      });
    return this.ticking;
  }

  private async pass(): Promise<void> {
    await this.checkMembers();
    const members = await this.store.iapActivity.members(this.envId);
    const activity = await this.store.iapActivity.activity(this.envId);
    const rows = await this.store.db.all<{ app_id: string }>(
      `SELECT cs.app_id FROM container_services cs JOIN apps a ON a.id = cs.app_id
       WHERE a.env_id = ? AND a.runtime_tier = 'container' AND a.state = 'active'`,
      this.envId,
    );
    for (const { app_id } of rows) {
      const row = await this.store.containerServices.get(app_id);
      if (row) await this.evaluate(row, members, activity);
    }
  }

  private async evaluate(
    row: ContainerServiceRecord,
    members: readonly IapMemberRecord[],
    activity: readonly IapActivityRecord[],
  ): Promise<void> {
    const now = this.now();
    const before: ContainerSleepFields = {
      sleep_check_at: row.sleep_check_at,
      sleep_blocked_by: row.sleep_blocked_by,
      slept_at: row.slept_at,
      short_idle_since: row.short_idle_since,
    };
    const next = { ...before };
    let wake: { readonly at: number; readonly by: string; readonly cls: string } | null = null;
    let slept: { readonly windowMs: number } | null = null;
    let detail = "";

    if (row.phase === "idle") {
      // Stopped (or held): nothing to decide. A would-be sleep stays open until a start or a request.
      next.sleep_check_at = 0;
      next.sleep_blocked_by = "";
    } else {
      if (row.slept_at && row.last_request_at > row.slept_at) {
        const by = row.last_authenticated_request_at > row.slept_at ? "authenticated_request" : "request";
        // The class of the first request after the would-be sleep (from the members' latest reports; '' if unknown).
        const first = activity
          .filter((a) => a.app_id === row.app_id && a.first_request_at > row.slept_at)
          .sort((a, b) => a.first_request_at - b.first_request_at)[0];
        wake = { at: row.last_request_at, by, cls: first?.first_request_class ?? "" };
        next.slept_at = 0;
        detail = `a request ${Math.round((row.last_request_at - row.slept_at) / 1000)} s after`;
      } else if (
        row.slept_at &&
        row.phase === "steady" &&
        row.phase_started_at > row.slept_at &&
        STARTING_OPS.has(row.op_kind)
      ) {
        wake = { at: row.phase_started_at, by: `op:${row.op_kind}`, cls: "" };
        next.slept_at = 0;
        next.short_idle_since = row.phase_started_at;
        detail = `a ${row.op_kind} started it; 10-minute window until a request`;
      }
      if (!next.slept_at) {
        if (next.short_idle_since && row.last_request_at > next.short_idle_since) next.short_idle_since = 0;
        if (wake) next.sleep_check_at = 0;
        const verdict = sleepVerdict({ row: { ...row, ...next }, members, activity, now });
        if (verdict.blocker) {
          Object.assign(next, { sleep_check_at: 0, sleep_blocked_by: verdict.blocker });
        } else if (!next.sleep_check_at) {
          Object.assign(next, { sleep_check_at: now, sleep_blocked_by: "" });
          if (!wake) {
            detail = `idle since ${new Date(verdict.idleSince).toISOString()}; waiting for a newer report from every IAP`;
          }
        } else if (members.every((m) => m.last_report_at > next.sleep_check_at)) {
          Object.assign(next, { slept_at: now, sleep_check_at: 0, sleep_blocked_by: "" });
          slept = { windowMs: verdict.windowMs };
          detail = `confirmed by ${members.length} IAP report(s); shadow mode: nothing stopped`;
        }
        if (wake) detail += `; now ${sleepDecision(next)}`;
      }
    }

    const changed = (Object.keys(next) as (keyof ContainerSleepFields)[]).some((k) => next[k] !== before[k]);
    if (!changed) return;
    const written = await this.store.db.transaction(async (tx) => {
      if (!(await this.store.containerServices.updateSleep(tx, row.app_id, before, next))) return false;
      if (slept) {
        await tx.run(
          `INSERT INTO container_sleep_shadow (id, app_id, env_id, slept_at, idle_window_ms) VALUES (?, ?, ?, ?, ?)`,
          makeId("slp"),
          row.app_id,
          this.envId,
          now,
          slept.windowMs,
        );
      }
      if (wake) {
        await tx.run(
          `UPDATE container_sleep_shadow SET woke_at = ?, woke_by = ?, woke_class = ?
           WHERE app_id = ? AND slept_at = ? AND woke_at = 0`,
          wake.at,
          wake.by,
          wake.cls,
          row.app_id,
          row.slept_at,
        );
      }
      return true;
    });
    if (!written) return;
    const from = sleepDecision(before);
    const to = slept ? "would_sleep" : wake ? "would_wake" : sleepDecision(next);
    if (from !== to || detail) {
      this.log(`[container-sleep] ${row.app_id}: ${this.mode} decision ${from} → ${to}${detail ? ` (${detail})` : ""}`);
    }
  }

  /**
   * Asks ECS (at most once a minute each) about members silent for over 2 minutes and members not verified yet:
   * those that stopped, or turn out not to be IAP tasks of this environment, are retired; an unverified one ECS now
   * confirms is verified. A failed lookup is inconclusive: the member stays, and keeps blocking sleeps.
   */
  private async checkMembers(): Promise<void> {
    const now = this.now();
    for (const member of await this.store.iapActivity.members(this.envId)) {
      const silent = Math.max(member.last_report_at, member.registered_at) < now - REPORT_FRESH_MS;
      if ((!silent && member.verified) || member.checked_at > now - MEMBER_CHECK_EVERY_MS) continue;
      if (!(await this.store.iapActivity.claimCheck(member, now))) continue;
      const id = member.task_arn.slice(member.task_arn.lastIndexOf("/") + 1);
      const found = await this.lookupIap(member.task_arn);
      if (found.kind === "inconclusive") {
        if (!member.verified) await this.store.iapActivity.setVerifyError(member.task_arn, found.error);
        if (!this.inconclusive.has(member.task_arn)) {
          this.inconclusive.add(member.task_arn);
          const what = member.verified ? "silent" : "not verified yet";
          this.log(`[container-sleep] IAP ${id}: ${what}, and ECS lookup failed (${found.error}); kept`);
        }
        continue;
      }
      this.inconclusive.delete(member.task_arn);
      if (found.kind === "not_iap") {
        if (await this.store.iapActivity.retire(member.task_arn, found.reason, now)) {
          this.log(`[container-sleep] IAP ${id}: retired (${found.reason})`);
        }
      } else if (!member.verified && (await this.store.iapActivity.markVerified(member.task_arn))) {
        this.log(`[container-sleep] IAP ${id}: verified (a running task of the IAP service)`);
      }
    }
  }
}
