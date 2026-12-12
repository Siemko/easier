import type { CostTags, TagAppResourcesResult } from "@easier/aws-reconciler";
import type { ControlPlaneStore } from "./store/index.ts";

/**
 * Cost allocation tags on apps' existing AWS resources (docs/operations/costs.md), off the runtimes' critical paths:
 * creates carry the tags inline; this low-priority pass tags what exists and whose tags are missing or stale (an app
 * from before cost tags, a new resource, an owner change, a failed earlier attempt). It never holds a runtime's
 * lease: each app is claimed in `cost_tags` for a bounded time, writes stop when the local deadline (inside the
 * claim) passes, and the call in flight is aborted then.
 */

/** What to tag, by name; the AWS side turns names into ARNs. */
export interface CostTagTargets {
  /** A server app's function (Lambda). */
  readonly functionName?: string;
  readonly roleNames: readonly string[];
  readonly logGroupName: string;
  /** A container app's ECS service (its tasks inherit the service's tags at their next start). */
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
}

const MINUTE = 60_000;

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

  /** The targets of an app's existing resources and their tags; null when it has none yet. */
  static targets(
    envId: string,
    app: {
      readonly id: string;
      readonly short_id: string;
      readonly owner_user_id: string;
      readonly runtime_tier: string;
      readonly lambda_arn: string;
      readonly service_arn: string | null;
      readonly access_point_id: string | null;
    },
  ): { readonly tags: CostTags; readonly targets: CostTagTargets } | null {
    const name = `easier-${envId}-app-${app.short_id}`;
    const tags: CostTags = { appId: app.id, ownerUserId: app.owner_user_id, envId };
    const logGroupName = `/easier/${envId}/apps/${app.id}`;
    // Only once the runtime created them: a published version means function, role and log group exist; a recorded
    // service means the task role, log group and access point do.
    if (app.runtime_tier === "serverless" && app.lambda_arn) {
      return { tags, targets: { functionName: name, roleNames: [name], logGroupName } };
    }
    if (app.runtime_tier === "container" && app.service_arn) {
      return {
        tags,
        targets: {
          serviceName: name,
          roleNames: [`${name}-ecs`],
          logGroupName,
          ...(app.access_point_id ? { accessPointId: app.access_point_id } : {}),
        },
      };
    }
    return null;
  }

  /** One pass: tags up to `batch` apps whose recorded tagging doesn't match their current tags and resources. */
  async pass(): Promise<{ readonly tagged: readonly string[]; readonly failed: readonly string[] }> {
    const db = this.store.db;
    const now = this.now();
    const rows = await db.all<Record<string, unknown>>(
      `SELECT a.id, a.short_id, a.owner_user_id, a.runtime_tier, a.lambda_arn, cs.service_arn, cs.access_point_id,
              ct.signature, ct.retry_at, ct.attempts
       FROM apps a
       LEFT JOIN container_services cs ON cs.app_id = a.id
       LEFT JOIN cost_tags ct ON ct.app_id = a.id
       WHERE a.env_id = ? AND a.state != 'deleted' AND a.runtime_tier IN ('serverless', 'container')
       ORDER BY a.id`,
      this.config.envId,
    );
    const tagged: string[] = [];
    const failed: string[] = [];
    for (const row of rows) {
      if (tagged.length + failed.length >= this.batch || this.abort.signal.aborted) break;
      const want = CostTagger.targets(this.config.envId, {
        id: String(row["id"]),
        short_id: String(row["short_id"]),
        owner_user_id: String(row["owner_user_id"]),
        runtime_tier: String(row["runtime_tier"]),
        lambda_arn: String(row["lambda_arn"] ?? ""),
        service_arn: (row["service_arn"] as string | null) ?? null,
        access_point_id: (row["access_point_id"] as string | null) ?? null,
      });
      if (!want) continue;
      const signature = JSON.stringify(want);
      if (row["signature"] === signature || Number(row["retry_at"] ?? 0) > now) continue;
      const appId = want.tags.appId;
      const claimedUntil = await this.claim(appId, signature, this.now());
      if (claimedUntil === null) continue;
      const result = await this.tagOne(want, claimedUntil);
      if (result.ok) {
        await db.run(
          `UPDATE cost_tags SET signature = ?, attempts = 0, retry_at = 0, last_error = '', tagged_at = ?,
             claimed_until = 0
           WHERE app_id = ? AND claimed_until = ?`,
          signature,
          this.now(),
          appId,
          claimedUntil,
        );
        tagged.push(appId);
      } else {
        await db.run(
          `UPDATE cost_tags SET attempts = attempts + 1, retry_at = ?, last_error = ?, claimed_until = 0
           WHERE app_id = ? AND claimed_until = ?`,
          this.now() + backoffMs(Number(row["attempts"] ?? 0) + 1),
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

  /**
   * The claim's expiry, or null when another task holds the app, it waits for a retry, or another task tagged it to
   * `signature` since this pass read it.
   */
  private async claim(appId: string, signature: string, now: number): Promise<number | null> {
    const db = this.store.db;
    await db.run("INSERT INTO cost_tags (app_id) VALUES (?) ON CONFLICT (app_id) DO NOTHING", appId);
    const until = now + this.claimMs;
    const { changes } = await db.run(
      `UPDATE cost_tags SET claimed_until = ?
       WHERE app_id = ? AND claimed_until <= ? AND retry_at <= ? AND signature != ?`,
      until,
      appId,
      now,
      now,
      signature,
    );
    return changes === 1 ? until : null;
  }

  private async tagOne(
    want: { readonly tags: CostTags; readonly targets: CostTagTargets },
    claimedUntil: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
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
      return problems.length === 0 ? { ok: true } : { ok: false, error: problems.join("; ") };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener("abort", onStop);
    }
  }
}
