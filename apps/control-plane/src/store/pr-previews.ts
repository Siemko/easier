import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import type { Apps } from "./apps.ts";
import type { Quotas } from "./quotas.ts";
import type { AppRecord, UserRecord } from "./records.ts";

/** One pull request of one repository, previewed for one parent app. */
export interface PrKey {
  readonly parentAppId: string;
  /** `github:<repository id>` (immutable), see `prRepoKey`. */
  readonly repo: string;
  readonly prNumber: number;
}

/** GitHub's repository id survives renames and transfers; the URL only identifies a repository at one moment. */
export function prRepoKey(repository: { readonly id?: unknown; readonly html_url?: string }): string | null {
  const id = repository.id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? `github:${id}` : null;
}

export type PrAction = "opened" | "synchronize" | "reopened" | "closed";

/** A webhook's PR event: what happened, and when GitHub says the PR last changed (its `updated_at`, ms). */
export interface PrEvent {
  readonly action: PrAction;
  readonly at: number;
}

export interface RecordedPrEvent {
  /** False when the event is older than the state already recorded (a late or redelivered webhook): ignore it. */
  readonly applied: boolean;
  /** The PR's generation after the event: work queued for it carries this and runs only while it's current. */
  readonly generation: number;
  /** The preview a close deleted. */
  readonly deleted: AppRecord | null;
}

export type PreviewClaim =
  /** `created` or `restored`: this claim added the preview (undone by `undoClaim` if its deploy is refused). */
  | { readonly kind: "ready"; readonly app: AppRecord; readonly created: boolean; readonly restored?: boolean }
  /** The pull request is closed: no preview is created or deployed. */
  | { readonly kind: "closed" }
  /** A newer event of the PR was recorded since this work was queued: it does nothing (the newer work runs). */
  | { readonly kind: "stale" }
  /** Its preview was deleted by the owner while the PR stayed open: not recreated. */
  | { readonly kind: "deleted" }
  /** An app that isn't this PR's preview holds the slug: never adopted. */
  | { readonly kind: "slug_taken" };

/** Runs with the app's deletion, in its transaction (stops a container app's task, publishes its route.delete). */
export type OnPreviewDeleted = (tx: DbQueries, appId: string) => Promise<void>;

interface PrPreviewRow {
  readonly preview_app_id: string;
  readonly closed_at: number;
  readonly generation: number;
  readonly event_at: number;
  readonly deleted_by_close: boolean;
}

/**
 * Associations between pull requests and their preview apps, with the PR's state. The webhook records each PR event
 * when it arrives (`record`): the state (open or closed) and a generation that only move forward, ordered by GitHub's
 * `updated_at`, so a late webhook never undoes a newer one. Work queued for an event (create and publish the preview)
 * carries that event's generation and does nothing once the PR moved on. Every operation locks the PR's row first (an
 * upsert: a row lock on Postgres; SQLite transactions are serialized).
 */
export class PrPreviews {
  constructor(
    private readonly db: DbAdapter,
    private readonly apps: Apps,
    private readonly quotas?: Quotas,
  ) {}

  private where = "WHERE parent_app_id = ? AND repo = ? AND pr_number = ?";

  private keyArgs(key: PrKey): [string, string, number] {
    return [key.parentAppId, key.repo, key.prNumber];
  }

  private async lock(tx: DbQueries, key: PrKey): Promise<PrPreviewRow> {
    const now = Date.now();
    await tx.run(
      `INSERT INTO pr_previews (parent_app_id, repo, pr_number, preview_app_id, closed_at, created_at, updated_at)
       VALUES (?, ?, ?, '', 0, ?, ?)
       ON CONFLICT (parent_app_id, repo, pr_number) DO UPDATE SET updated_at = excluded.updated_at`,
      ...this.keyArgs(key),
      now,
      now,
    );
    const row = await tx.get<Record<string, unknown>>(
      `SELECT preview_app_id, closed_at, generation, event_at, deleted_by_close FROM pr_previews ${this.where}`,
      ...this.keyArgs(key),
    );
    return {
      preview_app_id: String(row?.["preview_app_id"] ?? ""),
      closed_at: Number(row?.["closed_at"] ?? 0),
      generation: Number(row?.["generation"] ?? 0),
      event_at: Number(row?.["event_at"] ?? 0),
      deleted_by_close: Number(row?.["deleted_by_close"] ?? 0) === 1,
    };
  }

  /**
   * Records a PR event as the webhook receives it. Applied only if it isn't older than the last recorded one (at the
   * same `updated_at`, a close beats an open). A close tombstones the PR (also before any preview exists) and deletes
   * its associated preview; opened/reopened/synchronize mark it open (a reopen's work then restores the preview).
   */
  async record(key: PrKey, owner: UserRecord, event: PrEvent, onDeleted?: OnPreviewDeleted): Promise<RecordedPrEvent> {
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, key);
      const closing = event.action === "closed";
      const stale =
        event.at < row.event_at || (event.at === row.event_at && row.closed_at > 0 && !closing);
      if (stale) return { applied: false, generation: row.generation, deleted: null };

      const generation = row.generation + 1;
      if (!closing) {
        await tx.run(
          `UPDATE pr_previews SET closed_at = 0, generation = ?, event_at = ? ${this.where}`,
          generation,
          event.at,
          ...this.keyArgs(key),
        );
        return { applied: true, generation, deleted: null };
      }
      await tx.run(
        `UPDATE pr_previews SET closed_at = ?, generation = ?, event_at = ? ${this.where}`,
        Date.now(),
        generation,
        event.at,
        ...this.keyArgs(key),
      );
      const app = row.preview_app_id ? await this.apps.getById(row.preview_app_id, tx) : null;
      if (!app || app.state === "deleted") return { applied: true, generation, deleted: null };
      const deleted = (await this.apps.delete(app.id, owner, tx, "git")) ?? app;
      await onDeleted?.(tx, app.id);
      await tx.run(`UPDATE pr_previews SET deleted_by_close = 1 ${this.where}`, ...this.keyArgs(key));
      return { applied: true, generation, deleted };
    });
  }

  /**
   * The preview to deploy into for the work queued at `generation`, created (and associated) on first use; a
   * preview its PR's close deleted is restored (the PR was reopened since). A preview is only added (created or
   * restored) within the owner's `previews` allowance and once `admit` passed (the deploy's quotas), both under the
   * owner's account lock in this transaction: a refused deploy adds nothing.
   *
   * The preview gets its parent's sharing here (`copyAclToPreview`), under the PR's row lock with the same check as
   * the publish (the PR is open and `generation` is its latest event): a stale job (its PR closed, or a newer event
   * recorded since) never touches the preview's ACL.
   */
  async claim(
    key: PrKey,
    owner: UserRecord,
    slug: string,
    generation: number,
    admit?: (tx: DbQueries) => Promise<void>,
  ): Promise<PreviewClaim> {
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, key);
      if (row.closed_at > 0) return { kind: "closed" };
      if (row.generation !== generation) return { kind: "stale" };
      // A parent an operator holds gets no new, restored or redeployed preview: read under the owner's lock, which the
      // hold takes too (the job's own read of the parent may be minutes old by now).
      await this.quotas?.lock(tx, owner.id);
      if ((await this.apps.getById(key.parentAppId, tx))?.operator_quarantined) return { kind: "deleted" };

      // A preview deleted by its PR's close that was purged since (30 days later, app-purge.ts) can't come back: its
      // data is gone. The reopened PR starts a new preview, as one with no preview yet does.
      let previewAppId = row.preview_app_id;
      if (previewAppId && row.deleted_by_close) {
        const old = await this.apps.getById(previewAppId, tx);
        if (old?.state === "deleted" && (old.purge_started_at ?? 0) > 0) {
          await tx.run(`UPDATE pr_previews SET preview_app_id = '', deleted_by_close = 0 ${this.where}`, ...this.keyArgs(key));
          previewAppId = "";
        }
      }
      if (previewAppId) {
        const app = await this.apps.getById(row.preview_app_id, tx);
        if (!app) return { kind: "deleted" };
        if (app.state !== "deleted") {
          await this.apps.copyAclToPreview(key.parentAppId, app.id, tx);
          return { kind: "ready", app: (await this.apps.getById(app.id, tx))!, created: false };
        }
        if (!row.deleted_by_close) return { kind: "deleted" };
        // Restored, the preview is an open preview of the owner again. A preview an operator held stays down: a
        // reopened PR never brings it back (read under the owner's lock, taken above).
        if ((await this.apps.getById(app.id, tx))?.operator_quarantined) return { kind: "deleted" };
        await this.quotas?.assertCanAddApp(tx, owner.id, { preview: true });
        await admit?.(tx);
        // It comes back with its parent's sharing as it is now (under the owner's lock, like any sharing change), never
        // with what it had when it was deleted: a public preview of a parent made private since would be a public app
        // nobody counted, and a person removed from the parent would still have it. Copied once it's live again (in
        // this transaction), so a change of its ACL is published with it.
        await this.apps.setState(app.id, "active", owner.email, "git", tx, ["deleted"]);
        const copied = await this.apps.copyAclToPreview(key.parentAppId, app.id, tx);
        // Live again from this commit (snapshots serve its last release): streams get its ACL (once: the copy's, if it
        // changed it) and route with it.
        await this.apps.publishAppInTx?.(tx, app.id, { acl: !copied });
        const restored = (await this.apps.getById(app.id, tx))!;
        await tx.run(`UPDATE pr_previews SET deleted_by_close = 0, grants_synced = 1 ${this.where}`, ...this.keyArgs(key));
        return { kind: "ready", app: restored, created: false, restored: true };
      }

      const { app, created } = await this.apps.createOrGet(owner, slug, tx, { preview: true, admit, actorType: "git" });
      if (!created) return { kind: "slug_taken" };
      // Made by this release: its deploy's copy is a full sync, so the one-time reconcile can skip it.
      await tx.run(`UPDATE pr_previews SET preview_app_id = ?, grants_synced = 1 ${this.where}`, app.id, ...this.keyArgs(key));
      const copied = await this.apps.copyAclToPreview(key.parentAppId, app.id, tx);
      await this.apps.publishAppInTx?.(tx, app.id, { acl: !copied });
      return { kind: "ready", app: (await this.apps.getById(app.id, tx))!, created: true };
    });
  }

  /**
   * Takes back a preview the work queued at `generation` just created or restored whose deploy was then refused (a
   * concurrent deploy used the last of a quota): deleted again, as if by its PR's close, so the PR's next event can
   * restore it. Only while `generation` is still the PR's latest event: a newer event's work owns the preview then
   * (it may have published into it already).
   */
  async undoClaim(
    key: PrKey,
    owner: UserRecord,
    appId: string,
    generation: number,
    onDeleted?: OnPreviewDeleted,
  ): Promise<AppRecord | null> {
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, key);
      if (row.preview_app_id !== appId || row.generation !== generation) return null;
      const app = await this.apps.getById(appId, tx);
      if (!app || app.state === "deleted") return null;
      const deleted = (await this.apps.delete(app.id, owner, tx, "git")) ?? app;
      await onDeleted?.(tx, app.id);
      await tx.run(`UPDATE pr_previews SET deleted_by_close = 1 ${this.where}`, ...this.keyArgs(key));
      return deleted;
    });
  }

  /** The `updated_at` of the PR's latest recorded event (0: none yet). */
  async eventAt(key: PrKey): Promise<number> {
    const row = await this.db.get<Record<string, unknown>>(`SELECT event_at FROM pr_previews ${this.where}`, ...this.keyArgs(key));
    return Number(row?.["event_at"] ?? 0);
  }

  /** True while the PR is open and `generation` is its latest event (checked again right before a publish). */
  async isCurrent(key: PrKey, generation: number): Promise<boolean> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT closed_at, generation FROM pr_previews ${this.where}`,
      ...this.keyArgs(key),
    );
    return Number(row?.["closed_at"] ?? 0) === 0 && Number(row?.["generation"] ?? -1) === generation;
  }

  /**
   * The one-time reconcile after previews' grants became a full sync of their parent's (issue #22): each live preview
   * not synced since (`grants_synced`) gets its parent's grants, each in its own transaction under the owner's lock,
   * and is marked so no later pass (another task starting at the same time included) does it again. Idempotent.
   * Returns how many previews it marked.
   */
  async reconcileGrants(): Promise<number> {
    const rows = await this.db.all<{ parent_app_id: string; repo: string; pr_number: number | string; preview_app_id: string }>(
      `SELECT p.parent_app_id, p.repo, p.pr_number, p.preview_app_id FROM pr_previews p
       JOIN apps a ON a.id = p.preview_app_id
       WHERE p.grants_synced = 0 AND a.state != 'deleted'`,
    );
    let marked = 0;
    for (const row of rows) {
      const key: PrKey = { parentAppId: row.parent_app_id, repo: row.repo, prNumber: Number(row.pr_number) };
      marked += await this.db.transaction(async (tx) => {
        const claimed = await tx.run(
          `UPDATE pr_previews SET grants_synced = 1 ${this.where} AND preview_app_id = ? AND grants_synced = 0`,
          ...this.keyArgs(key),
          row.preview_app_id,
        );
        if (claimed.changes !== 1) return 0;
        await this.apps.reconcilePreviewGrants(tx, key.parentAppId, row.preview_app_id);
        return 1;
      });
    }
    return marked;
  }

  /** True when the PR is closed. */
  async isClosed(key: PrKey): Promise<boolean> {
    const row = await this.db.get<Record<string, unknown>>(`SELECT closed_at FROM pr_previews ${this.where}`, ...this.keyArgs(key));
    return Number(row?.["closed_at"] ?? 0) > 0;
  }

  /**
   * After a publish into the preview: if the PR closed meanwhile (its close deleted the preview while the build ran,
   * and the publish may have pushed its route again), deletes it again. Returns the preview when it did.
   */
  async retireIfClosed(key: PrKey, owner: UserRecord, onDeleted?: OnPreviewDeleted): Promise<AppRecord | null> {
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, key);
      if (row.closed_at === 0 || !row.preview_app_id) return null;
      let app = await this.apps.getById(row.preview_app_id, tx);
      if (!app) return null;
      if (app.state !== "deleted") {
        app = (await this.apps.delete(app.id, owner, tx, "git")) ?? app;
        await tx.run(`UPDATE pr_previews SET deleted_by_close = 1 ${this.where}`, ...this.keyArgs(key));
      }
      await onDeleted?.(tx, app.id);
      return app;
    });
  }
}
