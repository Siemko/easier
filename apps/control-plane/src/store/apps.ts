import { randomBytes } from "node:crypto";
import type { AclGrant, AppRole, AppState, EasierManifest, Visibility } from "@easier/schema";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import { appendResyncMarker } from "../sse.ts";
import type { AuditLog } from "./audit.ts";
import { makeId, mapAppRow, parseJsonOr, slugify, type AppRecord, type UserRecord } from "./records.ts";

export type AppWithRole = AppRecord & { readonly role: AppRole; readonly grants: readonly AclGrant[] };

export type AppGrantRow = AclGrant & { readonly app_id: string };

/** An app's hostname: its slug under the environment's app domain. Stored per app (the IAP routes by it). */
export function appHostname(slug: string, appDomain: string): string {
  return `${slug}.${appDomain}`;
}

/** A lowercase DNS name (`easierapps.online`, `apps.acme.com`, `localhost`): no scheme, port, wildcard or edge dot. */
export function isValidAppDomain(domain: string): boolean {
  const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
  return domain.length <= 253 && new RegExp(`^${label}(?:\\.${label})*$`).test(domain);
}

export type RehostedApp = { readonly id: string; readonly slug: string; readonly from: string; readonly to: string };

/** Creation order with a deterministic tiebreak (copied preview ACLs share one timestamp). */
export const GRANT_ORDER = "created_at ASC, principal_type ASC, principal_id ASC";

/** Groups grant rows by app, preserving row order within each app. */
export function groupGrantsByApp(rows: readonly AppGrantRow[]): Map<string, AclGrant[]> {
  const byApp = new Map<string, AclGrant[]>();
  for (const { app_id, ...grant } of rows) {
    const list = byApp.get(app_id);
    if (list) list.push(grant);
    else byApp.set(app_id, [grant]);
  }
  return byApp;
}

function roleFromGrants(app: AppRecord, user: UserRecord, grants: readonly AclGrant[]): AppRole | null {
  if (app.owner_user_id === user.id) return "owner";
  for (const g of grants) {
    if (g.principal_type === "user" && g.principal_id === user.id) return g.role;
    if (g.principal_type === "invite_email" && g.principal_id.toLowerCase() === user.email.toLowerCase()) {
      return g.role;
    }
  }
  if (app.visibility === "org" && app.org_domain === user.org_domain) return "user";
  if (app.visibility === "public") return "user";
  return null;
}

export class Apps {
  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
    private readonly options: { readonly appDomain: string; readonly defaultEnvId: string },
  ) {}

  /** Through `q` when it must commit with other changes (e.g. a PR preview's association). */
  async createOrGet(
    owner: UserRecord,
    slugInput: string,
    q: DbQueries = this.db,
  ): Promise<{ readonly app: AppRecord; readonly created: boolean }> {
    const slug = slugify(slugInput);
    const existing = await this.getBySlug(slug, q);
    if (existing) {
      return { app: existing, created: false };
    }

    const id = makeId("app");
    const shortId = randomBytes(3).toString("hex");
    const hostname = appHostname(slug, this.options.appDomain);
    const now = new Date().toISOString();

    await q.run(
      `INSERT INTO apps (id, short_id, slug, hostname, owner_user_id, owner_email, runtime_tier, db_engine, spa_fallback, visibility, org_domain, state, active_release_id, acl_epoch, env_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'static', 'none', 1, 'restricted', ?, 'active', '', 1, ?, ?)`,
      id,
      shortId,
      slug,
      hostname,
      owner.id,
      owner.email,
      owner.org_domain,
      this.options.defaultEnvId,
      now,
    );

    await q.run(
      `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
       VALUES (?, 'invite_email', ?, 'owner', ?, ?)`,
      id,
      owner.email,
      owner.id,
      now,
    );

    await this.audit.record(
      id,
      owner.email,
      "human",
      "app.created",
      `Created app ${slug} (visibility: restricted)`,
      {},
      q,
    );
    return { app: (await this.getById(id, q))!, created: true };
  }

  async getById(id: string, q: DbQueries = this.db): Promise<AppRecord | null> {
    const row = await q.get<Record<string, unknown>>("SELECT * FROM apps WHERE id = ?", id);
    return row ? mapAppRow(row) : null;
  }

  async getBySlug(slug: string, q: DbQueries = this.db): Promise<AppRecord | null> {
    const row = await q.get<Record<string, unknown>>("SELECT * FROM apps WHERE slug = ?", slugify(slug));
    return row ? mapAppRow(row) : null;
  }

  /** Resolves an app by id, falling back to slug. */
  async getByKey(key: string): Promise<AppRecord | null> {
    return (await this.getById(key)) ?? (await this.getBySlug(key));
  }

  async listForUser(user: UserRecord): Promise<AppWithRole[]> {
    // Mirrors roleFromGrants in SQL so only visible apps (and their grants) are loaded; roleFromGrants still decides.
    const visibleApps = `SELECT id FROM apps
       WHERE state != 'deleted' AND (
         owner_user_id = ?
         OR visibility = 'public'
         OR (visibility = 'org' AND org_domain = ?)
         OR id IN (
           SELECT app_id FROM app_acl_grants
           WHERE (principal_type = 'user' AND principal_id = ?)
              OR (principal_type = 'invite_email' AND lower(principal_id) = lower(?))
         )
       )`;
    const visibleParams = [user.id, user.org_domain, user.id, user.email];
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM apps WHERE id IN (${visibleApps}) ORDER BY created_at DESC`,
      ...visibleParams,
    );
    const apps = rows.map(mapAppRow);
    // A subquery instead of an IN (?, ?, …) list keeps the parameter count constant however many apps are visible.
    const grantRows = await this.db.all<AppGrantRow>(
      `SELECT app_id, principal_type, principal_id, role FROM app_acl_grants
       WHERE app_id IN (${visibleApps}) ORDER BY ${GRANT_ORDER}`,
      ...visibleParams,
    );
    const grantsByApp = groupGrantsByApp(grantRows);
    const result: AppWithRole[] = [];
    for (const app of apps) {
      const grants = grantsByApp.get(app.id) ?? [];
      const role = roleFromGrants(app, user, grants);
      if (role) result.push({ ...app, role, grants });
    }
    return result;
  }

  async grants(appId: string, q: DbQueries = this.db): Promise<readonly AclGrant[]> {
    return q.all<AclGrant>(
      `SELECT principal_type, principal_id, role FROM app_acl_grants WHERE app_id = ? ORDER BY ${GRANT_ORDER}`,
      appId,
    );
  }

  async roleOf(app: AppRecord, user: UserRecord): Promise<AppRole | null> {
    if (app.owner_user_id === user.id) return "owner";
    return roleFromGrants(app, user, await this.grants(app.id));
  }

  async canEdit(app: AppRecord, user: UserRecord): Promise<boolean> {
    const role = await this.roleOf(app, user);
    return role === "owner" || role === "editor";
  }

  async updateSharing(
    appId: string,
    actor: UserRecord,
    patch: {
      readonly visibility?: Visibility;
      readonly upsertGrant?: { readonly email: string; readonly role: "user" | "editor" };
      readonly removeEmail?: string;
    },
    actorType: "human" | "agent" = "human",
  ): Promise<AppRecord> {
    const app = await this.getById(appId);
    if (!app) throw new DomainError("app_not_found", 404);

    if (patch.visibility) {
      await this.db.run("UPDATE apps SET visibility = ? WHERE id = ?", patch.visibility, appId);
    }

    if (patch.upsertGrant) {
      const email = patch.upsertGrant.email.trim().toLowerCase();
      if (email && email !== app.owner_email) {
        await this.db.run(
          `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
           VALUES (?, 'invite_email', ?, ?, ?, ?)
           ON CONFLICT (app_id, principal_type, principal_id) DO UPDATE SET role = excluded.role`,
          appId,
          email,
          patch.upsertGrant.role,
          actor.id,
          new Date().toISOString(),
        );
      }
    }

    if (patch.removeEmail) {
      const email = patch.removeEmail.trim().toLowerCase();
      if (email !== app.owner_email) {
        await this.db.run(
          "DELETE FROM app_acl_grants WHERE app_id = ? AND principal_type = 'invite_email' AND principal_id = ?",
          appId,
          email,
        );
      }
    }

    await this.db.run("UPDATE apps SET acl_epoch = acl_epoch + 1 WHERE id = ?", appId);
    await this.audit.record(appId, actor.email, actorType, "app.share.updated", "Updated sharing settings", {
      visibility: patch.visibility,
      grant: patch.upsertGrant,
      removed: patch.removeEmail,
    });
    return (await this.getById(appId))!;
  }

  /** Through `q` when it must commit with other changes (e.g. a container app's stop). */
  async setState(
    appId: string,
    state: AppState,
    actorEmail = "system",
    actorType = "admin",
    q: DbQueries = this.db,
  ): Promise<AppRecord> {
    await q.run("UPDATE apps SET state = ?, acl_epoch = acl_epoch + 1 WHERE id = ?", state, appId);
    await this.audit.record(
      appId,
      actorEmail,
      actorType,
      "app.state.changed",
      `App state changed to ${state}`,
      { state },
      q,
    );
    return (await this.getById(appId, q))!;
  }

  /** `actorType` "git": a closed pull request deleted its preview on the owner's behalf. */
  async delete(
    appId: string,
    actor: UserRecord,
    q: DbQueries = this.db,
    actorType: "human" | "git" = "human",
  ): Promise<AppRecord | null> {
    const app = await this.getById(appId, q);
    if (!app) return null;
    await q.run("UPDATE apps SET state = 'deleted', acl_epoch = acl_epoch + 1 WHERE id = ?", appId);
    await this.audit.record(appId, actor.email, actorType, "app.deleted", `Deleted app ${app.slug}`, {}, q);
    return this.getById(appId, q);
  }

  async rename(appId: string, newSlugRaw: string, actor: UserRecord): Promise<AppRecord> {
    const newSlug = slugify(newSlugRaw);
    const existing = await this.getBySlug(newSlug);
    if (existing && existing.id !== appId) {
      throw new DomainError("slug_in_use", 409, `Slug '${newSlug}' is already in use`);
    }
    const hostname = appHostname(newSlug, this.options.appDomain);
    await this.db.run(
      "UPDATE apps SET slug = ?, hostname = ?, acl_epoch = acl_epoch + 1 WHERE id = ?",
      newSlug,
      hostname,
      appId,
    );
    await this.audit.record(appId, actor.email, "human", "app.renamed", `Renamed app to ${newSlug} (${hostname})`);
    return (await this.getById(appId))!;
  }

  /**
   * Moves every app of the default environment (deleted ones too) to `<slug>.<appDomain>`; run when the server starts,
   * so a changed app domain takes effect (docs/operations/app-domain.md). Idempotent: apps already there are left
   * alone. In the same transaction, a resync marker has the environment's IAPs reload their routes from a snapshot.
   */
  async rehostToAppDomain(): Promise<readonly RehostedApp[]> {
    const { appDomain, defaultEnvId } = this.options;
    return this.db.transaction(async (tx) => {
      const rows = await tx.all<{ id: string; slug: string; hostname: string }>(
        "SELECT id, slug, hostname FROM apps WHERE env_id = ? ORDER BY created_at ASC, id ASC",
        defaultEnvId,
      );
      const moved: RehostedApp[] = [];
      for (const row of rows) {
        const to = appHostname(row.slug, appDomain);
        if (row.hostname === to) continue;
        // Conditional on the old value: another task starting at the same time may have moved it already.
        const { changes } = await tx.run(
          "UPDATE apps SET hostname = ? WHERE id = ? AND hostname = ?",
          to,
          row.id,
          row.hostname,
        );
        if (changes !== 1) continue;
        await this.audit.record(
          row.id,
          "system",
          "admin",
          "app.rehosted",
          `Moved app ${row.slug} to ${to} (was ${row.hostname})`,
          { from: row.hostname, to },
          tx,
        );
        moved.push({ id: row.id, slug: row.slug, from: row.hostname, to });
      }
      if (moved.length > 0) {
        await appendResyncMarker(tx, defaultEnvId, `${moved.length} app(s) moved to the app domain ${appDomain}`);
      }
      return moved;
    });
  }

  async setLambdaArn(q: DbQueries, appId: string, lambdaArn: string): Promise<void> {
    await q.run("UPDATE apps SET lambda_arn = ? WHERE id = ?", lambdaArn, appId);
  }

  async setGitRepo(appId: string, repoUrl: string): Promise<void> {
    await this.db.run("UPDATE apps SET git_repo_url = ? WHERE id = ?", repoUrl.trim().replace(/\.git$/, ""), appId);
  }

  async findByGitRepo(repoUrl: string): Promise<readonly AppRecord[]> {
    const normalized = repoUrl
      .trim()
      .replace(/\.git$/, "")
      .replace(/\/$/, "");
    const rows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM apps WHERE state != 'deleted' AND git_repo_url = ?",
      normalized,
    );
    return rows.map(mapAppRow);
  }

  async copyAclToPreview(sourceAppId: string, previewAppId: string): Promise<void> {
    const src = await this.getById(sourceAppId);
    if (!src) return;
    await this.db.run(
      "UPDATE apps SET visibility = ?, acl_epoch = acl_epoch + 1 WHERE id = ?",
      src.visibility,
      previewAppId,
    );
    const grants = await this.grants(sourceAppId);
    const now = new Date().toISOString();
    for (const g of grants) {
      await this.db.run(
        `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (app_id, principal_type, principal_id) DO UPDATE SET role = excluded.role`,
        previewAppId,
        g.principal_type,
        g.principal_id,
        g.role,
        src.owner_user_id,
        now,
      );
    }
  }

  manifest(app: AppRecord): Partial<EasierManifest> {
    return parseJsonOr<Partial<EasierManifest>>(app.manifest_json, {});
  }
}
