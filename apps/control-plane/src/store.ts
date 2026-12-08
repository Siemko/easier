import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import type {
  AclGrant,
  AppRole,
  AppState,
  IapAclRecord,
  IapRouteRecord,
  IapSnapshot,
  Visibility,
} from "@easier/schema";

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly display_name: string;
  readonly org_domain: string;
  readonly session_ver: number;
}

export interface AppRecord {
  readonly id: string;
  readonly short_id: string;
  readonly slug: string;
  readonly hostname: string;
  readonly owner_user_id: string;
  readonly owner_email: string;
  readonly runtime_tier: "static" | "serverless" | "container";
  readonly db_engine: "none" | "sqlite" | "postgres";
  readonly spa_fallback: boolean;
  readonly visibility: Visibility;
  readonly org_domain: string;
  readonly state: AppState;
  readonly active_release_id: string;
  readonly acl_epoch: number;
  readonly created_at: string;
}

export interface ReleaseRecord {
  readonly id: string;
  readonly app_id: string;
  readonly seq_num: number;
  readonly created_by: string;
  readonly source_hash: string;
  readonly file_count: number;
  readonly created_at: string;
}

export interface ApprovalRecord {
  readonly id: string;
  readonly app_id: string;
  readonly app_slug: string;
  readonly requested_by: string;
  readonly requested_by_email: string;
  readonly actor_type: "human" | "agent";
  readonly action_kind: "share_widen" | "connector_attach" | "access_request" | "app_delete" | "budget_raise";
  readonly payload_json: string;
  readonly status: "pending" | "approved" | "denied" | "expired";
  readonly created_at: string;
}

export interface AuthCodePayload {
  readonly code: string;
  readonly app_id: string;
  readonly user_id: string;
  readonly expires_at: number;
}

export function makeId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

export function slugify(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  return cleaned || `app-${randomBytes(3).toString("hex")}`;
}

export class ControlPlaneStore {
  readonly db: Database;
  readonly storageDir: string;
  readonly appDomain: string;

  constructor(options: { readonly dbPath: string; readonly storageDir: string; readonly appDomain?: string }) {
    if (options.dbPath !== ":memory:") {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }
    mkdirSync(options.storageDir, { recursive: true });
    this.db = new Database(options.dbPath);
    this.storageDir = options.storageDir;
    this.appDomain = options.appDomain ?? "localhost";
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        org_domain TEXT NOT NULL,
        session_ver INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tokens (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        actor_type TEXT NOT NULL DEFAULT 'human',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_codes (
        code TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS apps (
        id TEXT PRIMARY KEY,
        short_id TEXT NOT NULL UNIQUE,
        slug TEXT NOT NULL UNIQUE,
        hostname TEXT NOT NULL UNIQUE,
        owner_user_id TEXT NOT NULL REFERENCES users(id),
        owner_email TEXT NOT NULL,
        runtime_tier TEXT NOT NULL DEFAULT 'static',
        db_engine TEXT NOT NULL DEFAULT 'none',
        spa_fallback INTEGER NOT NULL DEFAULT 1,
        visibility TEXT NOT NULL DEFAULT 'restricted',
        org_domain TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        active_release_id TEXT NOT NULL DEFAULT '',
        acl_epoch INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS releases (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        seq_num INTEGER NOT NULL,
        created_by TEXT NOT NULL REFERENCES users(id),
        source_hash TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_acl_grants (
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        principal_type TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        role TEXT NOT NULL,
        granted_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (app_id, principal_type, principal_id)
      );

      CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        app_slug TEXT NOT NULL,
        requested_by TEXT NOT NULL REFERENCES users(id),
        requested_by_email TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        action_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decided_by TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  upsertUser(emailRaw: string, displayName?: string): UserRecord {
    const email = emailRaw.trim().toLowerCase();
    const existing = this.db.query("SELECT * FROM users WHERE email = ?").get(email) as UserRecord | null;
    if (existing) return existing;

    const atIdx = email.indexOf("@");
    const orgDomain = atIdx > 0 ? email.slice(atIdx + 1) : "local";
    const name = displayName?.trim() || (atIdx > 0 ? email.slice(0, atIdx) : email);
    const user: UserRecord = {
      id: makeId("usr"),
      email,
      display_name: name,
      org_domain: orgDomain,
      session_ver: 1,
    };
    this.db
      .query(
        "INSERT INTO users (id, email, display_name, org_domain, session_ver, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(user.id, user.email, user.display_name, user.org_domain, user.session_ver, new Date().toISOString());
    return user;
  }

  getUserById(id: string): UserRecord | null {
    return (this.db.query("SELECT * FROM users WHERE id = ?").get(id) as UserRecord | null) ?? null;
  }

  createToken(userId: string, actorType: "human" | "agent" = "human"): string {
    const token = `eas_${randomBytes(24).toString("hex")}`;
    this.db
      .query("INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, ?, ?, ?)")
      .run(token, userId, actorType, new Date().toISOString());
    return token;
  }

  resolveToken(token: string): { readonly user: UserRecord; readonly actorType: "human" | "agent" } | null {
    const row = this.db
      .query("SELECT user_id, actor_type FROM tokens WHERE token = ?")
      .get(token) as { user_id: string; actor_type: "human" | "agent" } | null;
    if (!row) return null;
    const user = this.getUserById(row.user_id);
    if (!user) return null;
    return { user, actorType: row.actor_type };
  }

  createAuthCode(appId: string, userId: string): string {
    const code = `code_${randomBytes(20).toString("hex")}`;
    const expiresAt = Date.now() + 30_000;
    this.db
      .query("INSERT INTO auth_codes (code, app_id, user_id, expires_at) VALUES (?, ?, ?, ?)")
      .run(code, appId, userId, expiresAt);
    return code;
  }

  consumeAuthCode(code: string, appId: string): UserRecord | null {
    const row = this.db
      .query("SELECT code, app_id, user_id, expires_at FROM auth_codes WHERE code = ?")
      .get(code) as AuthCodePayload | null;
    if (!row) return null;
    this.db.query("DELETE FROM auth_codes WHERE code = ?").run(code);
    if (row.app_id !== appId || row.expires_at < Date.now()) {
      return null;
    }
    return this.getUserById(row.user_id);
  }

  private mapAppRow(row: Record<string, unknown>): AppRecord {
    return {
      id: String(row["id"]),
      short_id: String(row["short_id"]),
      slug: String(row["slug"]),
      hostname: String(row["hostname"]),
      owner_user_id: String(row["owner_user_id"]),
      owner_email: String(row["owner_email"]),
      runtime_tier: row["runtime_tier"] as AppRecord["runtime_tier"],
      db_engine: row["db_engine"] as AppRecord["db_engine"],
      spa_fallback: Boolean(row["spa_fallback"]),
      visibility: row["visibility"] as Visibility,
      org_domain: String(row["org_domain"]),
      state: row["state"] as AppState,
      active_release_id: String(row["active_release_id"]),
      acl_epoch: Number(row["acl_epoch"]),
      created_at: String(row["created_at"]),
    };
  }

  createOrGetApp(owner: UserRecord, slugInput: string): { readonly app: AppRecord; readonly created: boolean } {
    const slug = slugify(slugInput);
    const existing = this.getAppBySlug(slug);
    if (existing) {
      return { app: existing, created: false };
    }

    const id = makeId("app");
    const shortId = randomBytes(3).toString("hex");
    const hostname = `${slug}.${this.appDomain}`;
    const now = new Date().toISOString();

    this.db
      .query(
        `INSERT INTO apps (id, short_id, slug, hostname, owner_user_id, owner_email, runtime_tier, db_engine, spa_fallback, visibility, org_domain, state, active_release_id, acl_epoch, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'static', 'none', 1, 'restricted', ?, 'active', '', 1, ?)`,
      )
      .run(id, shortId, slug, hostname, owner.id, owner.email, owner.org_domain, now);

    this.db
      .query(
        `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
         VALUES (?, 'invite_email', ?, 'owner', ?, ?)`,
      )
      .run(id, owner.email, owner.id, now);

    return { app: this.getAppById(id)!, created: true };
  }

  getAppById(id: string): AppRecord | null {
    const row = this.db.query("SELECT * FROM apps WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? this.mapAppRow(row) : null;
  }

  getAppBySlug(slug: string): AppRecord | null {
    const row = this.db
      .query("SELECT * FROM apps WHERE slug = ?")
      .get(slugify(slug)) as Record<string, unknown> | null;
    return row ? this.mapAppRow(row) : null;
  }

  listAppsForUser(user: UserRecord): Array<AppRecord & { readonly role: AppRole; readonly grants: readonly AclGrant[] }> {
    const allRows = this.db.query("SELECT * FROM apps WHERE state != 'deleted' ORDER BY created_at DESC").all() as Array<
      Record<string, unknown>
    >;
    const result: Array<AppRecord & { readonly role: AppRole; readonly grants: readonly AclGrant[] }> = [];
    for (const raw of allRows) {
      const app = this.mapAppRow(raw);
      const role = this.evaluateUserRole(app, user);
      if (role) {
        result.push({
          ...app,
          role,
          grants: this.getGrants(app.id),
        });
      }
    }
    return result;
  }

  getGrants(appId: string): readonly AclGrant[] {
    const rows = this.db
      .query("SELECT principal_type, principal_id, role FROM app_acl_grants WHERE app_id = ? ORDER BY created_at ASC")
      .all(appId) as Array<{ principal_type: AclGrant["principal_type"]; principal_id: string; role: AppRole }>;
    return rows;
  }

  evaluateUserRole(app: AppRecord, user: UserRecord): AppRole | null {
    if (app.owner_user_id === user.id) return "owner";
    const grants = this.getGrants(app.id);
    for (const g of grants) {
      if (g.principal_type === "user" && g.principal_id === user.id) return g.role;
      if (g.principal_type === "invite_email" && g.principal_id.toLowerCase() === user.email.toLowerCase()) {
        return g.role;
      }
    }
    if (app.visibility === "org" && app.org_domain === user.org_domain) {
      return "user";
    }
    if (app.visibility === "public") {
      return "user";
    }
    return null;
  }

  canEdit(app: AppRecord, user: UserRecord): boolean {
    const role = this.evaluateUserRole(app, user);
    return role === "owner" || role === "editor";
  }

  deployStaticRelease(
    app: AppRecord,
    actor: UserRecord,
    files: Record<string, string>,
  ): { readonly app: AppRecord; readonly release: ReleaseRecord } {
    const releaseId = makeId("rel");
    const countRow = this.db
      .query("SELECT COALESCE(MAX(seq_num), 0) AS max_seq FROM releases WHERE app_id = ?")
      .get(app.id) as { max_seq: number };
    const seqNum = (countRow?.max_seq ?? 0) + 1;

    const releaseDir = join(this.storageDir, "apps", app.id, "static", releaseId);
    mkdirSync(releaseDir, { recursive: true });

    const hash = createHash("sha256");
    const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
    let written = 0;

    for (const [rawRelPath, content] of entries) {
      const cleaned = normalize(rawRelPath).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
      if (!cleaned || cleaned.includes("..")) continue;
      const dest = join(releaseDir, cleaned);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, "utf8");
      hash.update(cleaned);
      hash.update("\0");
      hash.update(content);
      written++;
    }

    const now = new Date().toISOString();
    const release: ReleaseRecord = {
      id: releaseId,
      app_id: app.id,
      seq_num: seqNum,
      created_by: actor.id,
      source_hash: hash.digest("hex"),
      file_count: written,
      created_at: now,
    };

    this.db
      .query(
        "INSERT INTO releases (id, app_id, seq_num, created_by, source_hash, file_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(release.id, release.app_id, release.seq_num, release.created_by, release.source_hash, release.file_count, now);

    this.db
      .query("UPDATE apps SET active_release_id = ?, state = CASE WHEN state = 'creating' THEN 'active' ELSE state END WHERE id = ?")
      .run(releaseId, app.id);

    return { app: this.getAppById(app.id)!, release };
  }

  updateSharing(
    appId: string,
    actor: UserRecord,
    patch: {
      readonly visibility?: Visibility;
      readonly upsertGrant?: { readonly email: string; readonly role: "user" | "editor" };
      readonly removeEmail?: string;
    },
  ): AppRecord {
    const app = this.getAppById(appId);
    if (!app) throw new Error("App not found");

    if (patch.visibility) {
      this.db.query("UPDATE apps SET visibility = ? WHERE id = ?").run(patch.visibility, appId);
    }

    if (patch.upsertGrant) {
      const email = patch.upsertGrant.email.trim().toLowerCase();
      if (email && email !== app.owner_email) {
        this.db
          .query(
            `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
             VALUES (?, 'invite_email', ?, ?, ?, ?)
             ON CONFLICT (app_id, principal_type, principal_id) DO UPDATE SET role = excluded.role`,
          )
          .run(appId, email, patch.upsertGrant.role, actor.id, new Date().toISOString());
      }
    }

    if (patch.removeEmail) {
      const email = patch.removeEmail.trim().toLowerCase();
      if (email !== app.owner_email) {
        this.db
          .query("DELETE FROM app_acl_grants WHERE app_id = ? AND principal_type = 'invite_email' AND principal_id = ?")
          .run(appId, email);
      }
    }

    this.db.query("UPDATE apps SET acl_epoch = acl_epoch + 1 WHERE id = ?").run(appId);
    return this.getAppById(appId)!;
  }

  setAppState(appId: string, state: AppState): AppRecord {
    this.db.query("UPDATE apps SET state = ?, acl_epoch = acl_epoch + 1 WHERE id = ?").run(state, appId);
    return this.getAppById(appId)!;
  }

  createAccessRequest(app: AppRecord, requester: UserRecord): ApprovalRecord {
    const existing = this.db
      .query(
        "SELECT * FROM approval_requests WHERE app_id = ? AND requested_by = ? AND action_kind = 'access_request' AND status = 'pending'",
      )
      .get(app.id, requester.id) as ApprovalRecord | null;
    if (existing) return existing;

    const id = makeId("apr");
    const now = new Date().toISOString();
    const record: ApprovalRecord = {
      id,
      app_id: app.id,
      app_slug: app.slug,
      requested_by: requester.id,
      requested_by_email: requester.email,
      actor_type: "human",
      action_kind: "access_request",
      payload_json: JSON.stringify({ email: requester.email, requested_role: "user" }),
      status: "pending",
      created_at: now,
    };

    this.db
      .query(
        `INSERT INTO approval_requests (id, app_id, app_slug, requested_by, requested_by_email, actor_type, action_kind, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        record.id,
        record.app_id,
        record.app_slug,
        record.requested_by,
        record.requested_by_email,
        record.actor_type,
        record.action_kind,
        record.payload_json,
        now,
      );
    return record;
  }

  listPendingApprovalsForOwner(owner: UserRecord): readonly ApprovalRecord[] {
    return this.db
      .query(
        `SELECT ar.* FROM approval_requests ar
         JOIN apps a ON a.id = ar.app_id
         WHERE a.owner_user_id = ? AND ar.status = 'pending'
         ORDER BY ar.created_at DESC`,
      )
      .all(owner.id) as ApprovalRecord[];
  }

  decideApproval(
    approvalId: string,
    decider: UserRecord,
    decision: "approved" | "denied",
    grantRole: "user" | "editor" = "user",
  ): { readonly approval: ApprovalRecord; readonly updatedApp: AppRecord | null } {
    const req = this.db
      .query("SELECT * FROM approval_requests WHERE id = ?")
      .get(approvalId) as ApprovalRecord | null;
    if (!req) throw new Error("Approval request not found");
    if (req.status !== "pending") throw new Error("Approval request already decided");

    const app = this.getAppById(req.app_id);
    if (!app || !this.canEdit(app, decider)) {
      throw new Error("Forbidden");
    }

    this.db
      .query("UPDATE approval_requests SET status = ?, decided_by = ? WHERE id = ?")
      .run(decision, decider.id, approvalId);

    let updatedApp: AppRecord | null = null;
    if (decision === "approved" && req.action_kind === "access_request") {
      updatedApp = this.updateSharing(app.id, decider, {
        upsertGrant: { email: req.requested_by_email, role: grantRole },
      });
    }

    const updatedApproval = this.db
      .query("SELECT * FROM approval_requests WHERE id = ?")
      .get(approvalId) as ApprovalRecord;

    return { approval: updatedApproval, updatedApp };
  }

  buildRouteRecord(app: AppRecord): IapRouteRecord {
    return {
      app_id: app.id,
      slug: app.slug,
      hostname: app.hostname,
      runtime_tier: app.runtime_tier,
      active_release_id: app.active_release_id,
      db_engine: app.db_engine,
      spa_fallback: app.spa_fallback,
      state: app.state,
      owner_email: app.owner_email,
    };
  }

  buildAclRecord(app: AppRecord): IapAclRecord {
    return {
      app_id: app.id,
      visibility: app.visibility,
      org_domain: app.org_domain,
      acl_epoch: app.acl_epoch,
      grants: [...this.getGrants(app.id)],
    };
  }

  buildIapSnapshot(envId: string): IapSnapshot {
    const allApps = this.db.query("SELECT * FROM apps WHERE state != 'deleted'").all() as Array<
      Record<string, unknown>
    >;
    const routes: IapRouteRecord[] = [];
    const acls: IapAclRecord[] = [];
    for (const raw of allApps) {
      const app = this.mapAppRow(raw);
      routes.push(this.buildRouteRecord(app));
      acls.push(this.buildAclRecord(app));
    }

    const users = this.db.query("SELECT id, session_ver FROM users WHERE session_ver > 1").all() as Array<{
      id: string;
      session_ver: number;
    }>;
    const revoked: Record<string, number> = {};
    for (const u of users) {
      revoked[u.id] = u.session_ver;
    }

    return {
      env_id: envId,
      routes,
      acls,
      revoked_users: revoked,
    };
  }
}
