import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import type { Apps } from "./apps.ts";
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

export type PreviewClaim =
  | { readonly kind: "ready"; readonly app: AppRecord; readonly created: boolean }
  /** The pull request is closed (tombstoned): no preview is created or deployed. */
  | { readonly kind: "closed" }
  /** Its preview was deleted (e.g. by the owner) while the PR stayed open: not recreated until the PR is reopened. */
  | { readonly kind: "deleted" }
  /** An app that isn't this PR's preview holds the slug: never adopted. */
  | { readonly kind: "slug_taken" };

/** Runs with the app's deletion, in its transaction (stops a container app's task). */
export type OnPreviewDeleted = (tx: DbQueries, appId: string) => Promise<void>;

interface PrPreviewRow {
  readonly preview_app_id: string;
  readonly closed_at: number;
}

/**
 * Associations between pull requests and their preview apps, with the closed tombstone. Every operation locks the
 * PR's row first (an upsert: a row lock on Postgres; SQLite transactions are serialized), so a close and a queued
 * create or publish of the same preview never interleave.
 */
export class PrPreviews {
  constructor(
    private readonly db: DbAdapter,
    private readonly apps: Apps,
  ) {}

  private async lock(tx: DbQueries, key: PrKey): Promise<PrPreviewRow> {
    const now = Date.now();
    await tx.run(
      `INSERT INTO pr_previews (parent_app_id, repo, pr_number, preview_app_id, closed_at, created_at, updated_at)
       VALUES (?, ?, ?, '', 0, ?, ?)
       ON CONFLICT (parent_app_id, repo, pr_number) DO UPDATE SET updated_at = excluded.updated_at`,
      key.parentAppId,
      key.repo,
      key.prNumber,
      now,
      now,
    );
    const row = await tx.get<Record<string, unknown>>(
      "SELECT preview_app_id, closed_at FROM pr_previews WHERE parent_app_id = ? AND repo = ? AND pr_number = ?",
      key.parentAppId,
      key.repo,
      key.prNumber,
    );
    return { preview_app_id: String(row?.["preview_app_id"] ?? ""), closed_at: Number(row?.["closed_at"] ?? 0) };
  }

  /**
   * The preview to deploy a PR update into, created (and associated) on first use. `reopen` (the PR was reopened)
   * clears the tombstone and restores a preview its close deleted.
   */
  async claim(key: PrKey, owner: UserRecord, slug: string, opts: { readonly reopen: boolean }): Promise<PreviewClaim> {
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, key);
      let closed = row.closed_at > 0;
      if (opts.reopen && closed) {
        await tx.run(
          "UPDATE pr_previews SET closed_at = 0 WHERE parent_app_id = ? AND repo = ? AND pr_number = ?",
          key.parentAppId,
          key.repo,
          key.prNumber,
        );
        closed = false;
      }
      if (closed) return { kind: "closed" };

      if (row.preview_app_id) {
        const app = await this.apps.getById(row.preview_app_id, tx);
        if (!app) return { kind: "deleted" };
        if (app.state !== "deleted") return { kind: "ready", app, created: false };
        if (!opts.reopen) return { kind: "deleted" };
        const restored = await this.apps.setState(app.id, "active", owner.email, "git", tx);
        return { kind: "ready", app: restored, created: false };
      }

      const { app, created } = await this.apps.createOrGet(owner, slug, tx);
      if (!created) return { kind: "slug_taken" };
      await tx.run(
        "UPDATE pr_previews SET preview_app_id = ? WHERE parent_app_id = ? AND repo = ? AND pr_number = ?",
        app.id,
        key.parentAppId,
        key.repo,
        key.prNumber,
      );
      return { kind: "ready", app, created: true };
    });
  }

  /** True when the PR is closed (checked again right before a preview is published). */
  async isClosed(key: PrKey): Promise<boolean> {
    const row = await this.db.get<Record<string, unknown>>(
      "SELECT closed_at FROM pr_previews WHERE parent_app_id = ? AND repo = ? AND pr_number = ?",
      key.parentAppId,
      key.repo,
      key.prNumber,
    );
    return Number(row?.["closed_at"] ?? 0) > 0;
  }

  /**
   * The PR closed: tombstones it for this parent (also before any preview exists, so a queued create never makes
   * one) and deletes its associated preview. Returns the preview it deleted, if any.
   */
  async close(key: PrKey, owner: UserRecord, onDeleted?: OnPreviewDeleted): Promise<AppRecord | null> {
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, key);
      await tx.run(
        "UPDATE pr_previews SET closed_at = ? WHERE parent_app_id = ? AND repo = ? AND pr_number = ?",
        Date.now(),
        key.parentAppId,
        key.repo,
        key.prNumber,
      );
      if (!row.preview_app_id) return null;
      const app = await this.apps.getById(row.preview_app_id, tx);
      if (!app || app.state === "deleted") return null;
      await this.apps.delete(app.id, owner, tx, "git");
      await onDeleted?.(tx, app.id);
      return app;
    });
  }

  /**
   * After a publish into the preview: if the PR closed meanwhile (its close deleted the preview while the build ran,
   * and the publish may have pushed its route again), deletes it again. Returns the preview when it did.
   */
  async retireIfClosed(key: PrKey, owner: UserRecord, onDeleted?: OnPreviewDeleted): Promise<AppRecord | null> {
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, key);
      if (row.closed_at === 0 || !row.preview_app_id) return null;
      const app = await this.apps.getById(row.preview_app_id, tx);
      if (!app) return null;
      if (app.state !== "deleted") await this.apps.delete(app.id, owner, tx, "git");
      await onDeleted?.(tx, app.id);
      return app;
    });
  }
}
