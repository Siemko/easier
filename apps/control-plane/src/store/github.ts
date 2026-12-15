import { randomUUID } from "node:crypto";
import type { DbAdapter } from "../db/adapter.ts";
import type { GithubRepository, GithubUserAccess } from "../github-app.ts";
import type { AuditLog } from "./audit.ts";
import type { PrKey } from "./pr-previews.ts";
import { mapAppRow, type AppRecord } from "./records.ts";

/** The GitHub account a user authorized the App as. */
export interface GithubConnection {
  readonly userId: string;
  readonly githubUserId: number;
  readonly login: string;
  readonly connectedAt: number;
  readonly refreshedAt: number;
}

/** Where an app deploys from: a repository of one installation, its branch, and who linked it. */
export interface GithubAppLink {
  readonly appId: string;
  readonly installationId: number;
  readonly repoId: number;
  /** `owner/name` when linked; webhooks carry the current name. */
  readonly fullName: string;
  readonly branch: string;
  /** The Easier user who linked it: their GitHub access is what the link rests on. */
  readonly linkedBy: string;
  readonly linkedAt: number;
  /** New on every link: work queued under an earlier link (or before an unlink) is stale. */
  readonly linkId: string;
}

const num = (v: unknown) => Number(v ?? 0);

function mapLink(row: Record<string, unknown>): GithubAppLink {
  return {
    appId: String(row["app_id"]),
    installationId: num(row["installation_id"]),
    repoId: num(row["repo_id"]),
    fullName: String(row["full_name"]),
    branch: String(row["branch"]),
    linkedBy: String(row["linked_by"]),
    linkedAt: num(row["linked_at"]),
    linkId: String(row["link_id"] ?? ""),
  };
}

function mapRepo(row: Record<string, unknown>): GithubRepository {
  return {
    id: num(row["repo_id"]),
    installationId: num(row["installation_id"]),
    fullName: String(row["full_name"]),
    private: num(row["private"]) === 1,
    defaultBranch: String(row["default_branch"]),
  };
}

/**
 * GitHub App connections, the repositories each user may link, and apps' links (docs/operations/github-app.md). Which
 * repositories a user may link is only ever what GitHub answered to that user's own authorization (`saveConnection`);
 * an installation or repository removed from the App (its webhooks) drops the access and the links built on it.
 */
export class GithubStore {
  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
  ) {}

  /** Records what GitHub said the user can reach, replacing the previous answer (repositories no longer listed go). */
  async saveConnection(userId: string, access: GithubUserAccess, now = Date.now()): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO github_connections (user_id, github_user_id, github_login, connected_at, refreshed_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET github_user_id = excluded.github_user_id,
           github_login = excluded.github_login, refreshed_at = excluded.refreshed_at,
           connected_at = CASE WHEN github_connections.github_user_id = excluded.github_user_id
             THEN github_connections.connected_at ELSE excluded.connected_at END`,
        userId,
        access.user.id,
        access.user.login,
        now,
        now,
      );
      await tx.run("DELETE FROM github_repo_access WHERE user_id = ?", userId);
      for (const r of access.repositories) {
        await tx.run(
          `INSERT INTO github_repo_access (user_id, repo_id, installation_id, full_name, private, default_branch)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, repo_id) DO NOTHING`,
          userId,
          r.id,
          r.installationId,
          r.fullName,
          r.private ? 1 : 0,
          r.defaultBranch,
        );
      }
    });
  }

  async connection(userId: string): Promise<GithubConnection | null> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM github_connections WHERE user_id = ?", userId);
    return row
      ? {
          userId,
          githubUserId: num(row["github_user_id"]),
          login: String(row["github_login"]),
          connectedAt: num(row["connected_at"]),
          refreshedAt: num(row["refreshed_at"]),
        }
      : null;
  }

  /** The repositories the user may link, by name. */
  async repositories(userId: string): Promise<readonly GithubRepository[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM github_repo_access WHERE user_id = ? ORDER BY full_name",
      userId,
    );
    return rows.map(mapRepo);
  }

  /** The repository, if the user may link it. */
  async repository(userId: string, repoId: number): Promise<GithubRepository | null> {
    const row = await this.db.get<Record<string, unknown>>(
      "SELECT * FROM github_repo_access WHERE user_id = ? AND repo_id = ?",
      userId,
      repoId,
    );
    return row ? mapRepo(row) : null;
  }

  /** Forgets the user's connection and repository access (their links stay, and stop deploying). */
  async disconnect(userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.run("DELETE FROM github_repo_access WHERE user_id = ?", userId);
      await tx.run("DELETE FROM github_connections WHERE user_id = ?", userId);
    });
  }

  /** The GitHub user revoked the App's authorization: every Easier user connected as them is disconnected. */
  async disconnectGithubUser(githubUserId: number): Promise<number> {
    const users = await this.db.all<{ user_id: string }>(
      "SELECT user_id FROM github_connections WHERE github_user_id = ?",
      githubUserId,
    );
    for (const { user_id } of users) await this.disconnect(user_id);
    return users.length;
  }

  async link(appId: string): Promise<GithubAppLink | null> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM github_app_links WHERE app_id = ?", appId);
    return row ? mapLink(row) : null;
  }

  async setLink(
    link: Omit<GithubAppLink, "linkedAt" | "linkId">,
    actorEmail: string,
    actorType = "human",
    now = Date.now(),
  ): Promise<GithubAppLink> {
    const linkId = randomUUID();
    await this.db.transaction(async (tx) => {
      // The app's row before the link, like an activation reading the link's fence (store/deploy-fence.ts).
      await tx.run("UPDATE apps SET git_repo_url = ? WHERE id = ?", `https://github.com/${link.fullName}`, link.appId);
      await tx.run(
        `INSERT INTO github_app_links (app_id, installation_id, repo_id, full_name, branch, linked_by, linked_at, link_id, push_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT (app_id) DO UPDATE SET installation_id = excluded.installation_id, repo_id = excluded.repo_id,
           full_name = excluded.full_name, branch = excluded.branch, linked_by = excluded.linked_by,
           linked_at = excluded.linked_at, link_id = excluded.link_id, push_seq = 0`,
        link.appId,
        link.installationId,
        link.repoId,
        link.fullName,
        link.branch,
        link.linkedBy,
        now,
        linkId,
      );
      await this.audit.record(
        link.appId,
        actorEmail,
        actorType,
        "github.linked",
        `Deploys from GitHub: ${link.fullName} (${link.branch})`,
        { repository_id: link.repoId, installation_id: link.installationId, branch: link.branch },
        tx,
      );
    });
    return { ...link, linkedAt: now, linkId };
  }

  /** Unlinks the app (only if it is still linked as `linkId`, when given: a newer link stays). */
  async unlink(appId: string, actorEmail: string, actorType: string, reason: string, linkId?: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const row = await tx.get<Record<string, unknown>>(
        `DELETE FROM github_app_links WHERE app_id = ?${linkId === undefined ? "" : " AND link_id = ?"} RETURNING *`,
        appId,
        ...(linkId === undefined ? [] : [linkId]),
      );
      if (!row) return false;
      await this.audit.record(appId, actorEmail, actorType, "github.unlinked", reason, { repository_id: num(row["repo_id"]) }, tx);
      return true;
    });
  }

  /** Whether the app is still linked as `linkId` (not unlinked or linked again since). */
  async isLinked(appId: string, linkId: string): Promise<boolean> {
    return Boolean(
      await this.db.get("SELECT 1 AS ok FROM github_app_links WHERE app_id = ? AND link_id = ?", appId, linkId),
    );
  }

  /**
   * Claims the next branch deploy of the app's link `linkId`: any deploy claimed before it is stale from now on.
   * Returns its number, or null when the app is no longer linked as `linkId`.
   */
  async claimBranchDeploy(appId: string, linkId: string): Promise<number | null> {
    const row = await this.db.transaction((tx) =>
      tx.get<{ push_seq: unknown }>(
        "UPDATE github_app_links SET push_seq = push_seq + 1 WHERE app_id = ? AND link_id = ? RETURNING push_seq",
        appId,
        linkId,
      ),
    );
    return row ? num(row.push_seq) : null;
  }

  /** Whether the branch deploy claimed as `seq` under link `linkId` is still the app's latest one. */
  async isLatestBranchDeploy(appId: string, linkId: string, seq: number): Promise<boolean> {
    return Boolean(
      await this.db.get(
        "SELECT 1 AS ok FROM github_app_links WHERE app_id = ? AND link_id = ? AND push_seq = ?",
        appId,
        linkId,
        seq,
      ),
    );
  }

  /** The live apps linked to the repository through this installation. */
  async linkedApps(installationId: number, repoId: number): Promise<ReadonlyArray<{ app: AppRecord; link: GithubAppLink }>> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT a.*, l.app_id AS l_app_id, l.installation_id AS l_installation_id, l.repo_id AS l_repo_id,
         l.full_name AS l_full_name, l.branch AS l_branch, l.linked_by AS l_linked_by, l.linked_at AS l_linked_at,
         l.link_id AS l_link_id
       FROM github_app_links l JOIN apps a ON a.id = l.app_id
       WHERE l.repo_id = ? AND l.installation_id = ? AND a.state != 'deleted'
       ORDER BY l.linked_at`,
      repoId,
      installationId,
    );
    return rows.map((row) => ({
      app: mapAppRow(row),
      link: mapLink(
        Object.fromEntries(Object.entries(row).filter(([k]) => k.startsWith("l_")).map(([k, v]) => [k.slice(2), v])),
      ),
    }));
  }

  /**
   * The installation's owner removed repositories from it (or uninstalled the App: `repoIds` null): access to them is
   * forgotten and apps linked to them are unlinked (re-adding a repository doesn't resume deploys on its own).
   */
  async installationLost(installationId: number, repoIds: readonly number[] | null, reason: string): Promise<number> {
    if (repoIds !== null && repoIds.length === 0) return 0;
    const scope = repoIds === null ? "" : ` AND repo_id IN (${repoIds.map(() => "?").join(", ")})`;
    const args = [installationId, ...(repoIds ?? [])];
    await this.db.run(`DELETE FROM github_repo_access WHERE installation_id = ?${scope}`, ...args);
    const links = await this.db.all<{ app_id: string }>(
      `SELECT app_id FROM github_app_links WHERE installation_id = ?${scope}`,
      ...args,
    );
    let unlinked = 0;
    for (const { app_id } of links) if (await this.unlink(app_id, "github", "git", reason)) unlinked++;
    return unlinked;
  }

  /** The App's comment on the PR with the preview's link (0: none recorded). */
  async prCommentId(key: PrKey): Promise<number> {
    const row = await this.db.get<{ comment_id: unknown }>(
      "SELECT comment_id FROM pr_previews WHERE parent_app_id = ? AND repo = ? AND pr_number = ?",
      key.parentAppId,
      key.repo,
      key.prNumber,
    );
    return num(row?.comment_id);
  }

  async setPrCommentId(key: PrKey, commentId: number): Promise<void> {
    await this.db.run(
      "UPDATE pr_previews SET comment_id = ? WHERE parent_app_id = ? AND repo = ? AND pr_number = ?",
      commentId,
      key.parentAppId,
      key.repo,
      key.prNumber,
    );
  }
}
