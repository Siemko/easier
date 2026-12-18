import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_WIPE_IMAGE, type PurgeStep } from "@easier/aws-reconciler";
import type { ContainerRuntimeConfig } from "./container-runtime.ts";
import type { LambdaRuntimeConfig } from "./lambda-runtime.ts";
import type { AppRecord, ControlPlaneStore } from "./store/index.ts";

/**
 * Purging a deleted app's runtime data (docs/operations/data-retention.md). A deleted app can come back (a PR preview
 * its PR's close deleted is restored when the PR reopens), so nothing is removed for `PURGE_GRACE_MS` (30 days: the
 * privacy policy states it). After that its function, role, log group, ECS service, access point and the data on it,
 * task definitions, images and files go, and it can never be restored: the purge's first step marks the app
 * (`purge_started_at`), which every restore path refuses, in the same statement that checks it is still deleted.
 *
 * Every step is idempotent and the ones done are recorded (`app_purges.done_json`), so a purge that failed (a denied
 * permission, tasks still stopping, AWS down) is retried from where it stopped, with a backoff, and never crashes the
 * pass. Apps under review (an operator's hold, a content flag, an open abuse report) are not purged until released.
 */
export const PURGE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

/** The AWS side: one step of a purge, performed as the environment's control-plane role. */
export interface AppPurgeAws {
  purge(appId: string, step: PurgeStep): Promise<void>;
}

/** What the purge needs to know about the environment (names, and what the control plane has configured). */
export interface AppPurgeEnv {
  readonly envId: string;
  /** The data bucket ('' when none: control documents and files are local). */
  readonly dataBucket: string;
  /** The apps' ECR repository name ('' when none). */
  readonly ecrRepository: string;
  readonly container: null | {
    readonly cluster: string;
    readonly fileSystemId: string;
    readonly subnets: readonly string[];
    readonly securityGroups: readonly string[];
    readonly executionRoleArn: string;
    readonly accountId: string;
    readonly wipeImage: string;
  };
}

export function appPurgeEnv(
  lambda: LambdaRuntimeConfig,
  container: ContainerRuntimeConfig | null,
  wipeImage = DEFAULT_WIPE_IMAGE,
): AppPurgeEnv {
  return {
    envId: lambda.envId,
    dataBucket: lambda.dataBucket,
    ecrRepository: lambda.ecrRepositoryUri.slice(lambda.ecrRepositoryUri.indexOf("/") + 1),
    container: container && {
      cluster: container.cluster,
      fileSystemId: container.fileSystemId,
      subnets: container.subnets,
      securityGroups: [container.securityGroupId],
      executionRoleArn: container.executionRoleArn,
      accountId: container.accountId,
      wipeImage,
    },
  };
}

/** `EASIER_APP_PURGE=enabled` turns the purge on (off by default: it needs the data plane's AppDataPurge permissions). */
export function appPurgeEnabled(env: Record<string, string | undefined>): boolean {
  const v = env["EASIER_APP_PURGE"] ?? "";
  if (v !== "" && v !== "enabled" && v !== "disabled") throw new Error("EASIER_APP_PURGE must be 'enabled' or 'disabled'");
  return v === "enabled";
}

export interface AppPurgerOptions {
  readonly aws: AppPurgeAws | null;
  readonly env: AppPurgeEnv | null;
  readonly graceMs?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** Apps taken per pass (default 10). */
  readonly batch?: number;
  /** How long a pass holds an app (default 15 minutes: a wipe may take 5). */
  readonly leaseMs?: number;
  /** Retry delay after the first failure, doubling per failure up to `maxBackoffMs` (default 10 minutes, 6 hours). */
  readonly backoffMs?: number;
  readonly maxBackoffMs?: number;
}

export type PurgeOutcome = "purged" | "failed" | "busy" | "ineligible";

const MINUTE = 60_000;

/** An error of AWS refusing the call for lack of permission (the data plane's AppDataPurge change set isn't applied). */
export function isAccessDenied(err: unknown): boolean {
  const e = err as { code?: string; name?: string; message?: string } | null;
  const code = e?.code ?? e?.name ?? "";
  return /AccessDenied|Unauthorized|not authorized/i.test(`${code} ${e?.message ?? ""}`);
}

/** The apps whose deletion is held for review: kept in the state they were (see `Apps.nameHold`). */
const NOT_HELD = `a.operator_quarantined = 0 AND a.content_flagged_at = 0
  AND NOT EXISTS (SELECT 1 FROM abuse_reports r WHERE r.app_id = a.id AND r.status = 'open')`;

export class AppPurger {
  private readonly graceMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly batch: number;
  private readonly leaseMs: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly owner = `purge-${randomBytes(4).toString("hex")}`;

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly options: AppPurgerOptions,
  ) {
    this.graceMs = options.graceMs ?? PURGE_GRACE_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.warn(line));
    this.batch = options.batch ?? 10;
    this.leaseMs = options.leaseMs ?? 15 * MINUTE;
    this.backoffMs = options.backoffMs ?? 10 * MINUTE;
    this.maxBackoffMs = options.maxBackoffMs ?? 6 * 60 * MINUTE;
  }

  /**
   * The deleted apps whose grace period is over and which aren't purged, held, in backoff or being purged by another
   * task, those deleted longest ago first. An app deleted before deletion times were recorded (`deleted_at` 0) is
   * never selected: its age is unknown.
   */
  async candidates(now = this.now()): Promise<string[]> {
    const rows = await this.store.db.all<{ id: string }>(
      `SELECT a.id FROM apps a LEFT JOIN app_purges p ON p.app_id = a.id
       WHERE a.env_id = ? AND a.state = 'deleted' AND a.purged_at = 0 AND a.deleted_at > 0 AND a.deleted_at <= ?
         AND (a.purge_started_at > 0 OR (${NOT_HELD}))
         AND COALESCE(p.retry_at, 0) <= ? AND COALESCE(p.lease_until, 0) < ?
       ORDER BY a.deleted_at, a.id LIMIT ?`,
      this.store.defaultEnvId,
      now - this.graceMs,
      now,
      now,
      this.batch,
    );
    return rows.map((r) => r.id);
  }

  /** One pass: purges the apps due. Never throws for an app's failure (it is recorded and retried later). */
  async purgeAll(now = this.now()): Promise<Record<PurgeOutcome, number>> {
    const total: Record<PurgeOutcome, number> = { purged: 0, failed: 0, busy: 0, ineligible: 0 };
    for (const id of await this.candidates(now)) total[await this.purgeApp(id, now)]++;
    return total;
  }

  async purgeApp(appId: string, now = this.now()): Promise<PurgeOutcome> {
    const claimed = await this.claim(appId, now);
    if (claimed !== "claimed") return claimed;
    const app = (await this.store.apps.getById(appId))!;
    const done = new Set<string>(await this.doneSteps(appId));
    try {
      for (const step of await this.plan(app)) {
        if (done.has(step.key)) continue;
        await this.renewLease(appId);
        await step.run();
        done.add(step.key);
        await this.store.db.run("UPDATE app_purges SET done_json = ?, updated_at = ? WHERE app_id = ?", JSON.stringify([...done]), this.now(), appId);
      }
    } catch (err) {
      await this.fail(app, err, now);
      return "failed";
    }
    await this.store.db.transaction(async (tx) => {
      await tx.run("UPDATE apps SET purged_at = ? WHERE id = ? AND purged_at = 0", this.now(), appId);
      await this.store.audit.record(
        appId,
        "system",
        "system",
        "app.purged",
        `Removed the runtime data of the deleted app ${app.slug}`,
        { steps: [...done], deleted_at: app.deleted_at ?? 0 },
        tx,
      );
      await tx.run("DELETE FROM app_purges WHERE app_id = ?", appId);
    });
    this.log(`[app-purge] purged ${app.slug} (${appId}): ${[...done].join(", ")}`);
    return "purged";
  }

  /**
   * Takes the app's lease and marks its purge as begun, in one transaction. The app's row is updated only while it is
   * deleted with its grace period over (and not held, unless the purge already began): a restore that committed first
   * leaves nothing to update, and once this commits every restore path refuses the app.
   */
  private async claim(appId: string, now: number): Promise<"claimed" | "busy" | "ineligible"> {
    return this.store.db.transaction(async (tx) => {
      await tx.run("INSERT INTO app_purges (app_id) VALUES (?) ON CONFLICT (app_id) DO NOTHING", appId);
      const lease = await tx.run(
        "UPDATE app_purges SET lease_owner = ?, lease_until = ? WHERE app_id = ? AND lease_until < ? AND retry_at <= ?",
        this.owner,
        now + this.leaseMs,
        appId,
        now,
        now,
      );
      if (lease.changes !== 1) return "busy";
      const started = await tx.run(
        `UPDATE apps AS a SET purge_started_at = CASE WHEN a.purge_started_at = 0 THEN ? ELSE a.purge_started_at END
         WHERE a.id = ? AND a.state = 'deleted' AND a.purged_at = 0 AND a.deleted_at > 0 AND a.deleted_at <= ?
           AND (a.purge_started_at > 0 OR (${NOT_HELD}))`,
        now,
        appId,
        now - this.graceMs,
      );
      if (started.changes !== 1) {
        // Restored, held or purged meanwhile: nothing to purge (the lease row goes with it unless it is needed).
        await tx.run("DELETE FROM app_purges WHERE app_id = ? AND done_json = '[]'", appId);
        return "ineligible";
      }
      return "claimed";
    });
  }

  private async renewLease(appId: string): Promise<void> {
    await this.store.db.run(
      "UPDATE app_purges SET lease_until = ? WHERE app_id = ? AND lease_owner = ?",
      this.now() + this.leaseMs,
      appId,
      this.owner,
    );
  }

  private async doneSteps(appId: string): Promise<string[]> {
    const row = await this.store.db.get<{ done_json: string }>("SELECT done_json FROM app_purges WHERE app_id = ?", appId);
    try {
      return JSON.parse(row?.done_json ?? "[]") as string[];
    } catch {
      return [];
    }
  }

  /** Records the failure, with a backoff, and says so once per distinct error (the log isn't flooded by retries). */
  private async fail(app: AppRecord, err: unknown, now: number): Promise<void> {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const row = await this.store.db.get<{ attempts: number; last_error: string }>(
      "SELECT attempts, last_error FROM app_purges WHERE app_id = ?",
      app.id,
    );
    const attempts = Number(row?.attempts ?? 0) + 1;
    const delay = Math.min(this.maxBackoffMs, this.backoffMs * 2 ** (attempts - 1));
    await this.store.db.run(
      "UPDATE app_purges SET attempts = ?, retry_at = ?, last_error = ?, lease_owner = '', lease_until = 0, updated_at = ? WHERE app_id = ?",
      attempts,
      now + delay,
      message,
      this.now(),
      app.id,
    );
    const hint = isAccessDenied(err)
      ? " — the control plane's role may not do this yet: apply the data plane's AppDataPurge change set (docs/operations/data-retention.md)"
      : "";
    this.log(
      `[app-purge] purging ${app.slug} (${app.id}) failed (attempt ${attempts}, retried in ${Math.round(delay / MINUTE)} min): ${message}${hint}`,
    );
    if (message !== (row?.last_error ?? "")) {
      await this.store.audit.record(app.id, "system", "system", "app.purge.failed", `Purging the deleted app failed: ${message}`, {
        attempts,
        access_denied: isAccessDenied(err),
      });
    }
  }

  /** The steps for this app, in the order they must run (the data before the access point, the log group last). */
  private async plan(app: AppRecord): Promise<{ key: string; run: () => Promise<void> }[]> {
    const { aws, env } = this.options;
    const steps: { key: string; run: () => Promise<void> }[] = [];
    const aws1 = (key: string, step: PurgeStep) => {
      if (!aws) throw new Error("no AWS access is configured to purge this app");
      steps.push({ key, run: () => aws.purge(app.id, step) });
    };
    if (aws && env) {
      const db = this.store.db;
      const name = `easier-${env.envId}-app-${app.short_id}`;
      const fn = await this.store.lambdaFunctions.get(app.id);
      const svc = await this.store.containerServices.get(app.id);
      if (svc) {
        const c = env.container;
        // Without the container runtime's configuration the service can't be reached: refuse rather than leave data.
        const need = () => {
          if (!c) throw new Error("the app has a container service but the container runtime isn't configured here");
          return c;
        };
        steps.push({
          key: "ecs-service",
          run: async () => aws.purge(app.id, { kind: "ecs-service", cluster: need().cluster, serviceName: name }),
        });
        if (svc.access_point_id) {
          steps.push({
            key: "wipe-access-point",
            run: async () => {
              const c = need();
              await aws.purge(app.id, {
                kind: "wipe-access-point",
                appId: app.id,
                cluster: c.cluster,
                family: `${name}-wipe`,
                image: c.wipeImage,
                taskRoleArn: `arn:aws:iam::${c.accountId}:role/${name}-ecs`,
                executionRoleArn: c.executionRoleArn,
                fileSystemId: c.fileSystemId,
                accessPointId: svc.access_point_id,
                subnets: c.subnets,
                securityGroups: c.securityGroups,
              });
            },
          });
          aws1("access-point", { kind: "access-point", accessPointId: svc.access_point_id });
        }
        if (svc.discovery_service_arn) aws1("discovery-service", { kind: "discovery-service", serviceArn: svc.discovery_service_arn });
        const defs = await db.all<{ arn: string }>("SELECT arn FROM container_task_defs WHERE app_id = ? AND arn IS NOT NULL", app.id);
        if (defs.length > 0) aws1("task-definitions", { kind: "task-definitions", taskDefinitionArns: defs.map((d) => d.arn) });
        aws1("task-role", { kind: "role", roleName: `${name}-ecs`, policyNames: ["easier-app-efs"] });
      }
      if (fn) {
        aws1("lambda-function", { kind: "lambda-function", functionName: name });
        aws1("lambda-role", { kind: "role", roleName: name, policyNames: ["easier-app-logs"] });
      }
      if (svc || fn) aws1("log-group", { kind: "log-group", logGroupName: `/easier/${env.envId}/apps/${app.id}` });
      if (env.ecrRepository) {
        // Images are tagged `<app id>-<release id>` (LambdaRuntime.imageUri); static releases have none.
        const releases = await db.all<{ id: string }>(
          "SELECT id FROM releases WHERE app_id = ? AND (runtime_tier IS NULL OR runtime_tier != 'static')",
          app.id,
        );
        if (releases.length > 0) {
          aws1("images", { kind: "images", repositoryName: env.ecrRepository, tags: releases.map((r) => `${app.id}-${r.id}`) });
        }
      }
      if (env.dataBucket) {
        // Files, backups and releases; and the app's secrets and configuration (control documents).
        aws1("objects", { kind: "objects", bucketName: env.dataBucket, prefix: `apps/${app.id}/` });
        aws1("control-documents", { kind: "objects", bucketName: env.dataBucket, prefix: `control/apps/${app.id}/` });
      }
    }
    // The control plane's own storage (a local runtime's data and logs, releases, control documents without a bucket).
    steps.push({ key: "local-storage", run: async () => rmSync(join(this.store.storageDir, "apps", app.id), { recursive: true, force: true }) });
    return steps;
  }
}
