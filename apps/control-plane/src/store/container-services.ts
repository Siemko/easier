import { randomBytes } from "node:crypto";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { DEFAULT_PLAN, PLANS, type PlanId } from "../plans.ts";
import type { Quotas } from "./quotas.ts";
import { makeId } from "./records.ts";

/** Where the convergent rollout of an app's ECS service stands (see container-runtime.ts). */
export type ContainerPhase = "stopping" | "starting" | "steady" | "failed" | "idle";
export type ContainerOpKind = "deploy" | "restore" | "config" | "rollback" | "resume" | "stop" | "sleep" | "wake";
/**
 * Ops that wait in the next-op slot; a hold is applied as a `stop` from the `maintenance_hold` flag, a sleep by
 * ContainerSleep (never queued: it never displaces anything).
 */
export type QueuedOpKind = "deploy" | "restore" | "config" | "rollback" | "resume" | "wake";
/**
 * What the route advertises; `stopped` apps aren't served by a task at all, `asleep` ones neither, but a request wakes
 * them (`waking` while a wake starts them).
 */
export type ContainerState = "stopped" | "updating" | "running" | "restarting" | "failed" | "asleep" | "waking";

export interface ContainerServiceRecord {
  readonly app_id: string;
  readonly target_task_def_id: string;
  readonly target_release_id: string;
  readonly target_env_gen: number;
  readonly desired_count: number;
  readonly op_gen: number;
  readonly op_kind: ContainerOpKind | "";
  readonly op_actor_id: string;
  readonly op_actor_type: string;
  /** When the app stopped serving for the current op (epoch ms; 0 while it hasn't). */
  readonly op_started_at: number;
  /** Set while restoring after a failed deploy/rollback: what failed, for the final status message. */
  readonly restore_reason: string;
  readonly phase: ContainerPhase;
  readonly phase_started_at: number;
  /** Tasks ECS created up to this time (ECS's clock) belong to earlier attempts; fast-fail ignores them. */
  readonly task_baseline_at: number;
  readonly deployment_attempt: number;
  readonly force_new_deployment: number;
  /** The ECS deployment this start forced ('' until it did); only its tasks and rollout count for fast-fail. */
  readonly deployment_id: string;
  /** Set right before the start's forced UpdateService; with no deployment id recorded, its response was lost. */
  readonly start_requested_at: number;
  /** 1 when the previous pass saw the service drift while starting (acted on when seen twice in a row). */
  readonly start_drift_seen: number;
  /** Consecutive clean checks while idle (the poll interval backs off with them). */
  readonly idle_checks: number;
  /** Forced starts AWS rejected in the current start attempt. */
  readonly start_attempts: number;
  /** When the current start attempt's 10-minute window began (0 before it starts). */
  readonly start_window_at: number;
  /** 1 once this start scaled its deployment (created at desired 0) to 1. */
  readonly start_scaled: number;
  /** When this start began waiting for older deployments to leave before its scale-up (0: not waiting). */
  readonly start_gate_since: number;
  /** When this start began waiting out another deployment's task that ECS is replacing (0: not waiting). */
  readonly start_stray_since: number;
  /** How long this start window waited at the scale-up gate, and for strays, in total (ms). */
  readonly start_gate_ms: number;
  readonly start_stray_ms: number;
  /** 1 when this start (a wake) scales the service's existing deployment 0 → 1 instead of forcing a new one. */
  readonly start_fast: number;
  readonly next_op_kind: QueuedOpKind | "";
  readonly next_release_id: string;
  readonly next_env_gen: number;
  readonly next_task_def_id: string;
  readonly next_actor_id: string;
  readonly next_actor_type: string;
  /** Bumped on every change to the next-op slot; consuming it is conditional on this. */
  readonly next_gen: number;
  readonly serving_task_def_id: string;
  readonly serving_release_id: string;
  readonly applied_op_gen: number;
  readonly env_gen: number;
  readonly synced_env_gen: number;
  /** A config change at or below this generation failed to start; only a newer change is tried again. */
  readonly failed_env_gen: number;
  readonly access_point_id: string;
  readonly discovery_service_arn: string;
  readonly service_arn: string;
  readonly state: ContainerState;
  readonly restarting_since: number;
  readonly capacity_reserved: number;
  /** When the slot was last reserved (epoch ms). */
  readonly capacity_reserved_at: number;
  readonly maintenance_hold: number;
  readonly lease_owner: string;
  readonly lease_until: number;
  readonly attempts: number;
  /** Next reconcile pass due (epoch ms); in `failed`, the backoff. */
  readonly retry_at: number;
  readonly last_error: string;
  readonly diagnostics_json: string;
  readonly log_tail: string;
  readonly updated_at: number;
  /** The last request (any, and authenticated) the IAPs reported (epoch ms; only ever moves forward). */
  readonly last_request_at: number;
  readonly last_authenticated_request_at: number;
  /** When the sleep rule last held for the first time; a newer report from every IAP confirms it (0: none pending). */
  readonly sleep_check_at: number;
  /** What keeps the app from sleeping ('' when nothing does, see container-sleep.ts). */
  readonly sleep_blocked_by: string;
  /** Since when the app sleeps; in shadow mode, would sleep (0: awake). */
  readonly slept_at: number;
  /** Completion of the op that started the (would-be) sleeping app; the 10-minute window applies until a request. */
  readonly short_idle_since: number;
  /** Consecutive failed wakes, and until when wakes are refused (5 minutes, doubling up to 30). */
  readonly wake_failures: number;
  readonly wake_failed_until: number;
  /** 1 once the current wake retried through confirmed STOPPED (infrastructure failures only, once). */
  readonly wake_retried: number;
  /** What started the app from asleep (`request`, `anonymous`, `cron`, `deploy`, …); '' once that start completed. */
  readonly wake_trigger: string;
  /** 1 while the app is awake because an anonymous visitor woke it (and no authenticated request came since). */
  readonly woken_anonymously: number;
  readonly wake_refused_audit_at: number;
  /** The class of the request whose wake started the app ('' otherwise; reset when it sleeps again). */
  readonly wake_class: string;
  /** The effective sleep mode (`shadow` or `enabled`) the sleep fields were recorded under ('' before: shadow). */
  readonly sleep_mode: string;
}

/** The columns ContainerSleep owns (written compare-and-set, never by the reconciler). */
export type ContainerSleepFields = Pick<
  ContainerServiceRecord,
  "sleep_check_at" | "sleep_blocked_by" | "slept_at" | "short_idle_since" | "sleep_mode"
>;

/** One registered (or about to be registered) task definition revision; its token is baked into the sidecar. */
export interface ContainerTaskDefRecord {
  readonly id: string;
  readonly app_id: string;
  readonly release_id: string;
  readonly env_gen: number;
  readonly shim_version: string;
  readonly token: string;
  /** Null until RegisterTaskDefinition returned. */
  readonly arn: string | null;
  readonly created_at: string;
}

const NUMERIC = new Set([
  "target_env_gen",
  "desired_count",
  "op_gen",
  "op_started_at",
  "phase_started_at",
  "task_baseline_at",
  "deployment_attempt",
  "force_new_deployment",
  "next_env_gen",
  "next_gen",
  "applied_op_gen",
  "env_gen",
  "synced_env_gen",
  "failed_env_gen",
  "restarting_since",
  "capacity_reserved",
  "capacity_reserved_at",
  "start_requested_at",
  "start_drift_seen",
  "idle_checks",
  "start_attempts",
  "start_window_at",
  "start_scaled",
  "start_gate_since",
  "start_stray_since",
  "start_gate_ms",
  "start_stray_ms",
  "start_fast",
  "maintenance_hold",
  "lease_until",
  "attempts",
  "retry_at",
  "updated_at",
  "last_request_at",
  "last_authenticated_request_at",
  "sleep_check_at",
  "slept_at",
  "short_idle_since",
  "wake_failures",
  "wake_failed_until",
  "wake_retried",
  "woken_anonymously",
  "wake_refused_audit_at",
]);

function mapRow(row: Record<string, unknown>): ContainerServiceRecord {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = NUMERIC.has(k) ? Number(v ?? 0) : String(v ?? "");
  return out as unknown as ContainerServiceRecord;
}

function mapTaskDef(row: Record<string, unknown>): ContainerTaskDefRecord {
  return {
    id: String(row["id"]),
    app_id: String(row["app_id"]),
    release_id: String(row["release_id"]),
    env_gen: Number(row["env_gen"]),
    shim_version: String(row["shim_version"]),
    token: String(row["token"]),
    arn: row["arn"] ? String(row["arn"]) : null,
    created_at: String(row["created_at"]),
  };
}

export type ContainerServicePatch = Partial<Omit<ContainerServiceRecord, "app_id">>;

/** Preconditions of a conditional write: the lease holder, and the op / next-op generations it acted on. */
export interface ContainerWriteGuard {
  readonly owner?: string;
  readonly now?: number;
  readonly opGen?: number;
  readonly nextGen?: number;
  /** The capacity reservation's time: a renewed (or new) reservation fails the write. */
  readonly capacityReservedAt?: number;
}

export interface CapacityLimits {
  readonly perEnvironment: number;
  /**
   * EASIER_CONTAINER_CAP_PER_OWNER: an optional ceiling on every owner's cap, which comes from their plan
   * (`awake_containers`, plans.ts). Unset: the plan's cap alone.
   */
  readonly perOwner?: number;
}

/** A refused reservation says which cap; for the owner's, how many slots they hold and their plan's cap. */
export type CapacityReservation =
  | { readonly reserved: true }
  | { readonly reserved: false; readonly reason: "environment" }
  | { readonly reserved: false; readonly reason: "owner"; readonly used: number; readonly max: number; readonly plan: PlanId; readonly billingStatus?: string };

export class ContainerServices {
  constructor(
    private readonly db: DbAdapter,
    private readonly quotas?: Quotas,
  ) {}

  async ensure(appId: string, q: DbQueries = this.db): Promise<void> {
    await q.run("INSERT INTO container_services (app_id) VALUES (?) ON CONFLICT (app_id) DO NOTHING", appId);
  }

  async get(appId: string, q: DbQueries = this.db): Promise<ContainerServiceRecord | null> {
    const row = await q.get<Record<string, unknown>>("SELECT * FROM container_services WHERE app_id = ?", appId);
    return row ? mapRow(row) : null;
  }

  /**
   * Writes `patch` if every guard holds (lease held by `owner` and live at `now`, op/next generations unchanged).
   * Returns whether it did.
   */
  async patch(
    q: DbQueries,
    appId: string,
    patch: ContainerServicePatch,
    guard: ContainerWriteGuard = {},
  ): Promise<boolean> {
    const entries = Object.entries({ ...patch, updated_at: Date.now() });
    const where: string[] = ["app_id = ?"];
    const args: unknown[] = [appId];
    if (guard.owner !== undefined) {
      where.push("lease_owner = ?", "lease_until >= ?");
      args.push(guard.owner, guard.now ?? Date.now());
    }
    if (guard.opGen !== undefined) {
      where.push("op_gen = ?");
      args.push(guard.opGen);
    }
    if (guard.nextGen !== undefined) {
      where.push("next_gen = ?");
      args.push(guard.nextGen);
    }
    if (guard.capacityReservedAt !== undefined) {
      where.push("capacity_reserved_at = ?");
      args.push(guard.capacityReservedAt);
    }
    const { changes } = await q.run(
      `UPDATE container_services SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE ${where.join(" AND ")}`,
      ...entries.map(([, v]) => v),
      ...args,
    );
    return changes === 1;
  }

  /** Writes the sleep columns if they still hold `expected` (another control-plane task may have moved them). */
  async updateSleep(
    q: DbQueries,
    appId: string,
    expected: ContainerSleepFields,
    next: ContainerSleepFields,
  ): Promise<boolean> {
    const cols = ["sleep_check_at", "sleep_blocked_by", "slept_at", "short_idle_since", "sleep_mode"] as const;
    const { changes } = await q.run(
      `UPDATE container_services SET ${cols.map((c) => `${c} = ?`).join(", ")}
       WHERE app_id = ? AND ${cols.map((c) => `${c} = ?`).join(" AND ")}`,
      ...cols.map((c) => next[c]),
      appId,
      ...cols.map((c) => expected[c]),
    );
    return changes === 1;
  }

  /**
   * Queues an op to run once the current one settles. Deploys, rollbacks, resumes and restores replace whatever is
   * queued (latest wins); a config change only fills an empty slot (or refreshes a queued config): the others
   * register a fresh revision with the current environment anyway. A wake only fills an empty slot (any other op
   * starts the app anyway).
   */
  async queue(
    q: DbQueries,
    appId: string,
    op: {
      readonly kind: QueuedOpKind;
      readonly releaseId: string;
      readonly actorId: string;
      readonly actorType: string;
    },
  ): Promise<boolean> {
    const { changes } = await q.run(
      // The same op queued again keeps the revision already registered for it (it is re-registered only if the
      // environment changed since, see ContainerRuntime.applyNext).
      `UPDATE container_services SET
         next_task_def_id = CASE WHEN next_op_kind = ? AND next_release_id = ? THEN next_task_def_id ELSE '' END,
         next_env_gen = CASE WHEN next_op_kind = ? AND next_release_id = ? THEN next_env_gen ELSE 0 END,
         next_op_kind = ?, next_release_id = ?,
         next_actor_id = ?, next_actor_type = ?, next_gen = next_gen + 1, retry_at = 0, idle_checks = 0, updated_at = ?
       WHERE app_id = ?${
         op.kind === "config"
           ? " AND next_op_kind IN ('', 'config')"
           : op.kind === "wake"
             ? " AND next_op_kind = ''"
             : ""
       }`,
      op.kind,
      op.releaseId,
      op.kind,
      op.releaseId,
      op.kind,
      op.releaseId,
      op.actorId,
      op.actorType,
      Date.now(),
      appId,
    );
    return changes === 1;
  }

  /**
   * Stops the app now (quarantine, delete, leaving the container tier): pre-empts the current op (its completion is
   * conditional on `op_gen`) and drops what was queued.
   */
  async preemptStop(q: DbQueries, appId: string, actor: { readonly id: string; readonly type: string }): Promise<void> {
    const now = Date.now();
    await q.run(
      `UPDATE container_services SET desired_count = 0, op_gen = op_gen + 1, op_kind = 'stop', op_actor_id = ?,
         op_actor_type = ?, phase = 'stopping', phase_started_at = ?, force_new_deployment = 0, restore_reason = '',
         next_op_kind = '', next_release_id = '', next_env_gen = 0, next_task_def_id = '', next_actor_id = '',
         next_actor_type = '', next_gen = next_gen + 1, state = 'stopped', attempts = 0, retry_at = 0, idle_checks = 0,
         updated_at = ?
       WHERE app_id = ?`,
      actor.id,
      actor.type,
      now,
      now,
      appId,
    );
  }

  /**
   * Operator maintenance hold: the reconciler stops the app once the current op settles and starts nothing while it
   * is set (its capacity stays reserved). Clearing it starts the active release again unless an op is queued.
   */
  async setHold(appId: string, on: boolean): Promise<boolean> {
    const { changes } = await this.db.run(
      on
        ? "UPDATE container_services SET maintenance_hold = 1, retry_at = 0, idle_checks = 0, updated_at = ? WHERE app_id = ?"
        : `UPDATE container_services SET maintenance_hold = 0, retry_at = 0, idle_checks = 0, updated_at = ?,
             next_op_kind = CASE WHEN next_op_kind = '' THEN 'restore' ELSE next_op_kind END,
             next_gen = next_gen + 1
           WHERE app_id = ?`,
      Date.now(),
      appId,
    );
    return changes === 1;
  }

  /** Records a runtime config/secrets change; a no-op for apps that never ran in a container. */
  async bumpEnvGeneration(appId: string): Promise<void> {
    await this.db.run(
      "UPDATE container_services SET env_gen = env_gen + 1, retry_at = 0, idle_checks = 0, updated_at = ? WHERE app_id = ?",
      Date.now(),
      appId,
    );
  }

  async acquireLease(appId: string, owner: string, now: number, leaseMs: number): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE container_services SET lease_owner = ?, lease_until = ? WHERE app_id = ? AND lease_until < ?",
      owner,
      now + leaseMs,
      appId,
      now,
    );
    return changes === 1;
  }

  async renewLease(appId: string, owner: string, until: number): Promise<boolean> {
    const { changes } = await this.db.run(
      "UPDATE container_services SET lease_until = ? WHERE app_id = ? AND lease_owner = ?",
      until,
      appId,
      owner,
    );
    return changes === 1;
  }

  async releaseLease(appId: string, owner: string): Promise<void> {
    await this.db.run(
      "UPDATE container_services SET lease_owner = '', lease_until = 0 WHERE app_id = ? AND lease_owner = ?",
      appId,
      owner,
    );
  }

  async holdsLease(appId: string, owner: string, now: number): Promise<boolean> {
    const row = await this.db.get<{ app_id: string }>(
      "SELECT app_id FROM container_services WHERE app_id = ? AND lease_owner = ? AND lease_until >= ?",
      appId,
      owner,
      now,
    );
    return row !== null;
  }

  /** Apps whose service needs a reconcile pass now (and nobody else is on it). */
  async due(now: number): Promise<string[]> {
    const rows = await this.db.all<{ app_id: string }>(
      // Not a deleted app whose purge began: its service, access point and the rest are being removed (app-purge.ts),
      // and a pass must not find them missing and make them again.
      `SELECT c.app_id FROM container_services c JOIN apps a ON a.id = c.app_id
       WHERE c.retry_at <= ? AND c.lease_until < ? AND a.purge_started_at = 0 ORDER BY c.retry_at`,
      now,
      now,
    );
    return rows.map((r) => r.app_id);
  }

  /**
   * Reserves a capacity slot for the app unless it holds one: under the environment's `runtime_capacity` row lock,
   * counts reserved slots in the environment and of the app's owner. False when a cap is reached.
   */
  async reserveCapacity(
    appId: string,
    envId: string,
    ownerEmail: string,
    limits: CapacityLimits,
    now: number,
  ): Promise<CapacityReservation> {
    await this.prepareReservation(appId, envId);
    return this.db.transaction((tx) => this.reserveInTx(tx, appId, envId, ownerEmail, limits, now));
  }

  /** The rows reserveInTx needs (created outside the transaction). */
  async prepareReservation(appId: string, envId: string): Promise<void> {
    await this.ensure(appId);
    await this.db.run("INSERT INTO runtime_capacity (env_id) VALUES (?) ON CONFLICT (env_id) DO NOTHING", envId);
  }

  /**
   * Gives the app's capacity slot back (and clears the anonymous-wake mark that goes with it), whatever else holds it: for
   * an app whose service is gone for good (app-purge.ts), where a maintenance hold would keep the slot forever.
   */
  async releaseCapacity(appId: string): Promise<void> {
    await this.db.run(
      "UPDATE container_services SET capacity_reserved = 0, woken_anonymously = 0, updated_at = ? WHERE app_id = ? AND capacity_reserved = 1",
      Date.now(),
      appId,
    );
  }

  /** reserveCapacity inside the caller's transaction (after prepareReservation), so more can commit with it. */
  async reserveInTx(
    tx: DbQueries,
    appId: string,
    envId: string,
    ownerEmail: string,
    limits: CapacityLimits,
    now: number,
  ): Promise<CapacityReservation> {
    {
      // Serializes reservations in this environment (a row lock on Postgres, the write lock on SQLite).
      await tx.run("UPDATE runtime_capacity SET version = version + 1 WHERE env_id = ?", envId);
      const own = await tx.get<{ capacity_reserved: number | string }>(
        "SELECT capacity_reserved FROM container_services WHERE app_id = ?",
        appId,
      );
      if (Number(own?.capacity_reserved) === 1) {
        // Renewed: whatever asked for it (a deploy about to create its build row) counts as using it for a while.
        await tx.run("UPDATE container_services SET capacity_reserved_at = ? WHERE app_id = ?", now, appId);
        return { reserved: true };
      }
      const counts = await tx.get<{ env_count: number | string }>(
        `SELECT COUNT(*) AS env_count FROM container_services c JOIN apps a ON a.id = c.app_id
         WHERE c.capacity_reserved = 1 AND a.env_id = ?`,
        envId,
      );
      if (Number(counts?.env_count ?? 0) >= limits.perEnvironment) return { reserved: false, reason: "environment" };
      // The owner's cap is their plan's awake_containers (under the optional deployment-wide ceiling), across every
      // environment: their reservations are serialized by their account's lock, taken after the environment's.
      await this.quotas?.lockByEmail(tx, ownerEmail);
      const owner = await tx.get<{ owner_count: number | string }>(
        `SELECT COUNT(*) AS owner_count FROM container_services c JOIN apps a ON a.id = c.app_id
         WHERE c.capacity_reserved = 1 AND a.owner_email = ?`,
        ownerEmail,
      );
      const plan = this.quotas
        ? await this.quotas.awakeContainerLimit(tx, ownerEmail)
        : { plan: DEFAULT_PLAN, max: PLANS[DEFAULT_PLAN].limits.awake_containers, billingStatus: "" };
      const ownerMax = Math.min(plan.max, limits.perOwner ?? Number.POSITIVE_INFINITY);
      const ownerCount = Number(owner?.owner_count ?? 0);
      if (ownerCount >= ownerMax) {
        return {
          reserved: false,
          reason: "owner",
          used: ownerCount,
          max: ownerMax,
          plan: plan.plan,
          ...(plan.billingStatus ? { billingStatus: plan.billingStatus } : {}),
        };
      }
      await tx.run(
        "UPDATE container_services SET capacity_reserved = 1, capacity_reserved_at = ?, updated_at = ? WHERE app_id = ?",
        now,
        Date.now(),
        appId,
      );
      return { reserved: true };
    }
  }

  async createTaskDef(
    q: DbQueries,
    input: {
      readonly appId: string;
      readonly releaseId: string;
      readonly envGen: number;
      readonly shimVersion: string;
    },
  ): Promise<ContainerTaskDefRecord> {
    const record: ContainerTaskDefRecord = {
      id: makeId("ctd"),
      app_id: input.appId,
      release_id: input.releaseId,
      env_gen: input.envGen,
      shim_version: input.shimVersion,
      // No dots: the IAP sends "<app_id>.<token>".
      token: randomBytes(18).toString("base64url").replace(/[-_]/g, "x"),
      arn: null,
      created_at: new Date().toISOString(),
    };
    await q.run(
      `INSERT INTO container_task_defs (id, app_id, release_id, env_gen, shim_version, token, arn, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      record.id,
      record.app_id,
      record.release_id,
      record.env_gen,
      record.shim_version,
      record.token,
      record.created_at,
    );
    return record;
  }

  async getTaskDef(id: string, q: DbQueries = this.db): Promise<ContainerTaskDefRecord | null> {
    if (!id) return null;
    const row = await q.get<Record<string, unknown>>("SELECT * FROM container_task_defs WHERE id = ?", id);
    return row ? mapTaskDef(row) : null;
  }

  async setTaskDefArn(id: string, arn: string): Promise<void> {
    await this.db.run("UPDATE container_task_defs SET arn = ? WHERE id = ? AND arn IS NULL", arn, id);
  }

  /** In-flight builds (queued, building or deploying) of the app's container releases. */
  async hasBuildInFlight(appId: string, q: DbQueries = this.db): Promise<boolean> {
    const row = await q.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM release_builds b JOIN releases r ON r.id = b.release_id
       WHERE b.app_id = ? AND r.runtime_tier = 'container' AND b.status IN ('queued', 'building', 'deploying')`,
      appId,
    );
    return Number(row?.n ?? 0) > 0;
  }
}
