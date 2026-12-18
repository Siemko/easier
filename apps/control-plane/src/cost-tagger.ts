import type { CostTags, TagAppResourcesResult } from "@easier/aws-reconciler";
import type { ControlPlaneStore } from "./store/index.ts";

/**
 * Cost allocation tags on apps' existing AWS resources (docs/operations/costs.md), off the runtimes' critical paths:
 * creates carry the tags inline; this low-priority pass tags what exists and whose tags are missing or stale (an app
 * from before cost tags, a new resource, an owner change, a failed earlier attempt), whatever the app's tier or state
 * now (retained resources of a tier switch or a deleted app still cost). It never holds a runtime's
 * lease: each app is claimed in `cost_tags` for a bounded time, writes stop when the local deadline (inside the
 * claim) passes, and the call in flight is aborted then.
 */

/** What to tag, by name; the AWS side turns names into ARNs. */
export interface CostTagTargets {
  /** The app's function (Lambda), once a version was published. */
  readonly functionName?: string;
  readonly roleNames: readonly string[];
  readonly logGroupName: string;
  /** The app's ECS service, once created (its tasks inherit the service's tags at their next start). */
  readonly serviceName?: string;
  readonly accessPointId?: string;
}

export interface CostTagAws {
  tag(input: {
    readonly tags: CostTags;
    readonly targets: CostTagTargets;
    /** Throws once the claim's deadline passed: no further write is sent. */
    readonly beforeMutation: () => void;
    readonly abortSignal: AbortSignal;
  }): Promise<TagAppResourcesResult>;
}

export interface CostTaggerOptions {
  readonly now?: () => number;
  /** Between passes (default 5 minutes). */
  readonly intervalMs?: number;
  /** How long a pass holds an app (default 2 minutes). */
  readonly claimMs?: number;
  /** Writes for one app stop after this long, inside the claim (default 60 s). */
  readonly deadlineMs?: number;
  /** Apps tagged per pass at most (default 20). */
  readonly batch?: number;
  readonly log?: (line: string) => void;
  /** Tests: runs after the pass selected an app, before it claims it. */
  readonly beforeClaim?: (appId: string) => Promise<void>;
}

interface Desired {
  readonly appId: string;
  readonly want: { readonly tags: CostTags; readonly targets: CostTagTargets } | null;
  /** Of `want` and the app's latest rollout (which may have recreated a resource); '' when there's nothing to tag. */
  readonly signature: string;
  /** What was last tagged completely; '' when AWS may disagree (a failed or overtaken run, or never). */
  readonly recorded: string;
  /** After a failure (attempts > 0): the backoff's end. After a run that found targets missing: their recheck. */
  readonly retryAt: number;
  readonly attempts: number;
}

const MINUTE = 60_000;
/** Targets reported missing are looked for again this long after (besides at the app's next rollout). */
const MISSING_RECHECK_MS = 24 * 60 * MINUTE;

/** Whether the app needs a run now. */
function due(d: Desired, now: number): boolean {
  if (!d.want) return false;
  // Tagged as it should be; rechecked only when the run found something missing.
  if (d.signature === d.recorded) return d.retryAt > 0 && d.retryAt <= now;
  // Out of date or unknown: now, unless failures put it in backoff (a change doesn't skip the backoff).
  return d.attempts === 0 || d.retryAt <= now;
}

function backoffMs(attempts: number): number {
  return Math.min(10 * MINUTE * 2 ** Math.max(0, attempts - 1), 6 * 60 * MINUTE);
}

export class CostTagger {
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly claimMs: number;
  private readonly deadlineMs: number;
  private readonly batch: number;
  private readonly log: (line: string) => void;
  private readonly beforeClaim: ((appId: string) => Promise<void>) | undefined;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private passing: Promise<unknown> | null = null;
  private readonly abort = new AbortController();

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly aws: CostTagAws,
    private readonly config: { readonly envId: string },
    options: CostTaggerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? 5 * MINUTE;
    this.claimMs = options.claimMs ?? 2 * MINUTE;
    this.deadlineMs = Math.min(options.deadlineMs ?? MINUTE, this.claimMs / 2);
    this.batch = options.batch ?? 20;
    this.log = options.log ?? ((line) => console.warn(line));
    this.beforeClaim = options.beforeClaim;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(MINUTE);
  }

  /** Stops the loop; a pass in flight has its AWS call aborted and is waited for up to `timeoutMs`. */
  async stop(timeoutMs = 3_000): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.abort.abort();
    await Promise.race([this.passing, Bun.sleep(timeoutMs)]);
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      this.passing = this.pass().catch((err: unknown) => this.log(`[cost-tags] pass failed: ${String(err)}`));
      await this.passing;
      this.passing = null;
      this.schedule(this.intervalMs);
    }, delayMs);
  }

  /**
   * The targets of the resources an app has, whatever its tier or state now, and their tags; null when it has none.
   * What exists is what the runtimes recorded: a published Lambda version (`lambda_functions.deployed_release_id`)
   * means the function, its role and the log group exist; a recorded ECS service means the task role, the log group
   * and the access point do. An app that switched tiers or was deleted keeps them (they're retained, and log groups
   * still cost), so they stay tagged. Resources removed since are reported NotFound and count as done.
   */
  static targets(
    envId: string,
    app: {
      readonly id: string;
      readonly short_id: string;
      readonly owner_user_id: string;
      readonly function_published: boolean;
      readonly service_arn: string | null;
      readonly access_point_id: string | null;
    },
  ): { readonly tags: CostTags; readonly targets: CostTagTargets } | null {
    const name = `easier-${envId}-app-${app.short_id}`;
    const tags: CostTags = { appId: app.id, ownerUserId: app.owner_user_id, envId };
    const service = Boolean(app.service_arn);
    if (!app.function_published && !service) return null;
    return {
      tags,
      targets: {
        ...(app.function_published ? { functionName: name } : {}),
        roleNames: [...(app.function_published ? [name] : []), ...(service ? [`${name}-ecs`] : [])],
        logGroupName: `/easier/${envId}/apps/${app.id}`,
        ...(service ? { serviceName: name } : {}),
        ...(service && app.access_point_id ? { accessPointId: app.access_point_id } : {}),
      },
    };
  }

  /** Every app of the environment (or one), deleted ones included: what it should be tagged with, what was. */
  private async desired(appId?: string): Promise<Desired[]> {
    const rows = await this.store.db.all<Record<string, unknown>>(
      `SELECT a.id, a.short_id, a.owner_user_id, lf.deployed_release_id, lf.synced_env_gen, cs.service_arn,
              cs.access_point_id, cs.serving_task_def_id, ct.signature, ct.retry_at, ct.attempts
       FROM apps a
       LEFT JOIN lambda_functions lf ON lf.app_id = a.id
       LEFT JOIN container_services cs ON cs.app_id = a.id
       LEFT JOIN cost_tags ct ON ct.app_id = a.id
       WHERE a.env_id = ? AND a.purge_started_at = 0${appId ? " AND a.id = ?" : ""}
       ORDER BY a.id`,
      this.config.envId,
      ...(appId ? [appId] : []),
    );
    return rows.map((row) => {
      const want = CostTagger.targets(this.config.envId, {
        id: String(row["id"]),
        short_id: String(row["short_id"]),
        owner_user_id: String(row["owner_user_id"]),
        function_published: Boolean(row["deployed_release_id"]),
        service_arn: (row["service_arn"] as string | null) ?? null,
        access_point_id: (row["access_point_id"] as string | null) ?? null,
      });
      // A rollout re-creates the app's log group, role and (container) access point if they were deleted: a new
      // release, published configuration or serving revision rechecks every target.
      const rollout = {
        release: String(row["deployed_release_id"] ?? ""),
        envGen: Number(row["synced_env_gen"] ?? 0),
        revision: String(row["serving_task_def_id"] ?? ""),
      };
      return {
        appId: String(row["id"]),
        want,
        signature: want ? JSON.stringify({ ...want, rollout }) : "",
        recorded: String(row["signature"] ?? ""),
        retryAt: Number(row["retry_at"] ?? 0),
        attempts: Number(row["attempts"] ?? 0),
      };
    });
  }

  /**
   * One pass: tags up to `batch` apps whose recorded tagging doesn't match their current tags and resources. The
   * selection is only a hint: under its claim the app is read again, its record is cleared, and that read is what
   * gets written and, if it still holds once the writes are done, recorded.
   */
  async pass(): Promise<{ readonly tagged: readonly string[]; readonly failed: readonly string[] }> {
    const db = this.store.db;
    const now = this.now();
    const tagged: string[] = [];
    const failed: string[] = [];
    let attempted = 0;
    for (const candidate of await this.desired()) {
      if (attempted >= this.batch || this.abort.signal.aborted) break;
      if (!due(candidate, now)) continue;
      const appId = candidate.appId;
      await this.beforeClaim?.(appId);
      const claimedUntil = await this.claim(appId, this.now());
      if (claimedUntil === null) continue;
      const fresh = (await this.desired(appId))[0];
      if (!fresh || !due(fresh, this.now())) {
        await this.release(appId, claimedUntil); // another task tagged it since this pass read it
        continue;
      }
      // Before the first write, and only while still holding the claim: the record no longer vouches for AWS. If this
      // worker dies after its writes (or loses the database), the next one finds the app out of date once the claim
      // expires and rewrites it; a successful run records it again below.
      const { changes } = await db.run(
        "UPDATE cost_tags SET signature = '' WHERE app_id = ? AND claimed_until = ?",
        appId,
        claimedUntil,
      );
      if (changes !== 1) continue; // the claim is gone (another task took over after it expired)
      attempted++;
      const result = await this.tagOne(fresh.want!, claimedUntil);
      if (result.ok) {
        // Recorded only if what was written is still what the app should carry. Otherwise AWS may now hold tags
        // that are neither (a change that reversed meanwhile): the record is cleared so the next pass writes what
        // is current, whatever was recorded before.
        const after = (await this.desired(appId))[0];
        if (after?.signature !== fresh.signature) {
          await db.run(
            `UPDATE cost_tags SET signature = '', attempts = 0, retry_at = 0, claimed_until = 0
             WHERE app_id = ? AND claimed_until = ?`,
            appId,
            claimedUntil,
          );
          this.log(`[cost-tags] ${appId}: changed while being tagged; tagging again at the next pass`);
          continue;
        }
        // Targets that don't exist (deleted outside Easier) are done, but looked for again in a day, and at the
        // next rollout (the signature changes), in case they come back under the same name.
        const missing = result.missing.length > 0;
        const note = missing ? `not found (rechecked in 24 h): ${result.missing.join(", ")}`.slice(0, 1_000) : "";
        await db.run(
          `UPDATE cost_tags SET signature = ?, attempts = 0, retry_at = ?, last_error = ?, tagged_at = ?,
             claimed_until = 0
           WHERE app_id = ? AND claimed_until = ?`,
          fresh.signature,
          missing ? this.now() + MISSING_RECHECK_MS : 0,
          note,
          this.now(),
          appId,
          claimedUntil,
        );
        tagged.push(appId);
      } else {
        // Some writes may have gone out: the record is cleared (see above) and the run retried after the backoff.
        await db.run(
          `UPDATE cost_tags SET signature = '', attempts = attempts + 1, retry_at = ?, last_error = ?, claimed_until = 0
           WHERE app_id = ? AND claimed_until = ?`,
          this.now() + backoffMs(fresh.attempts + 1),
          result.error.slice(0, 1_000),
          appId,
          claimedUntil,
        );
        this.log(`[cost-tags] ${appId}: ${result.error}`);
        failed.push(appId);
      }
    }
    return { tagged, failed };
  }

  /** The claim's expiry, or null when another task holds the app (whether it is due is checked under the claim). */
  private async claim(appId: string, now: number): Promise<number | null> {
    const db = this.store.db;
    await db.run("INSERT INTO cost_tags (app_id) VALUES (?) ON CONFLICT (app_id) DO NOTHING", appId);
    const until = now + this.claimMs;
    const { changes } = await db.run(
      "UPDATE cost_tags SET claimed_until = ? WHERE app_id = ? AND claimed_until <= ?",
      until,
      appId,
      now,
    );
    return changes === 1 ? until : null;
  }

  private async release(appId: string, claimedUntil: number): Promise<void> {
    await this.store.db.run(
      "UPDATE cost_tags SET claimed_until = 0 WHERE app_id = ? AND claimed_until = ?",
      appId,
      claimedUntil,
    );
  }

  private async tagOne(
    want: { readonly tags: CostTags; readonly targets: CostTagTargets },
    claimedUntil: number,
  ): Promise<
    { readonly ok: true; readonly missing: readonly string[] } | { readonly ok: false; readonly error: string }
  > {
    const deadline = Math.min(this.now() + this.deadlineMs, claimedUntil);
    const controller = new AbortController();
    const onStop = () => controller.abort();
    this.abort.signal.addEventListener("abort", onStop);
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - this.now()));
    try {
      const result = await this.aws.tag({
        ...want,
        abortSignal: controller.signal,
        beforeMutation: () => {
          if (this.now() >= deadline) throw new Error("the claim's deadline passed");
        },
      });
      const problems = [
        ...result.failed.map((f) => `${f.resource}: ${f.error}`),
        ...(result.stoppedBy ? [`stopped before ${result.skipped.join(", ")} (${result.stoppedBy})`] : []),
      ];
      return problems.length === 0 ? { ok: true, missing: result.missing } : { ok: false, error: problems.join("; ") };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener("abort", onStop);
    }
  }
}
