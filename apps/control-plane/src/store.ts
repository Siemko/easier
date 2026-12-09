import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import type { ParsedEnvSchema } from "@easier/varlock-bridge";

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
  readonly env_schema_json: string | null;
  readonly env_config_json: string;
  readonly env_keys_set_json: string;
  readonly manifest_json: string;
  readonly created_at: string;
}

export interface ReleaseRecord {
  readonly id: string;
  readonly app_id: string;
  readonly seq_num: number;
  readonly created_by: string;
  readonly actor_type: "human" | "agent" | "git";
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
  readonly expires_at: string | null;
  readonly created_at: string;
}

export interface AuditEventRecord {
  readonly id: string;
  readonly app_id: string;
  readonly actor_email: string;
  readonly actor_type: string;
  readonly event_type: string;
  readonly message: string;
  readonly metadata_json: string;
  readonly created_at: string;
}

export interface ConnectorRecord {
  readonly name: string;
  readonly kind: "http-proxy";
  readonly target_base_url: string;
  readonly allowed_methods: readonly string[];
  readonly allowed_path_prefixes: readonly string[];
  readonly auth_header_name: string;
  readonly auth_header_prefix: string;
  readonly docs: string;
  readonly revoked: boolean;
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

  private ensureColumn(table: string, col: string, ddl: string): void {
    const cols = this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === col)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    }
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

      CREATE TABLE IF NOT EXISTS magic_links (
        token_hash TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        app_id TEXT NOT NULL DEFAULT '',
        return_to TEXT NOT NULL DEFAULT '/',
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_at INTEGER NOT NULL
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
        env_schema_json TEXT,
        env_config_json TEXT NOT NULL DEFAULT '{}',
        env_keys_set_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS releases (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        seq_num INTEGER NOT NULL,
        created_by TEXT NOT NULL REFERENCES users(id),
        actor_type TEXT NOT NULL DEFAULT 'human',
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
        expires_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        event_type TEXT NOT NULL,
        message TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connectors (
        name TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'http-proxy',
        target_base_url TEXT NOT NULL,
        allowed_methods_json TEXT NOT NULL DEFAULT '["GET"]',
        allowed_path_prefixes_json TEXT NOT NULL DEFAULT '["/"]',
        auth_header_name TEXT NOT NULL DEFAULT 'Authorization',
        auth_header_prefix TEXT NOT NULL DEFAULT 'Bearer ',
        docs TEXT NOT NULL DEFAULT '',
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS integration_requests (
        id TEXT PRIMARY KEY,
        requested_by_email TEXT NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'connector',
        notes TEXT NOT NULL DEFAULT '',
        votes INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
    `);

    // Smoothly upgrade pre-existing local dev databases created in Increment 2
    this.ensureColumn("apps", "env_schema_json", "TEXT");
    this.ensureColumn("apps", "env_config_json", "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn("apps", "env_keys_set_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("apps", "manifest_json", "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn("releases", "actor_type", "TEXT NOT NULL DEFAULT 'human'");
    this.ensureColumn("approval_requests", "expires_at", "TEXT");
  }

  recordAudit(
    appId: string,
    actorEmail: string,
    actorType: string,
    eventType: string,
    message: string,
    metadata: Record<string, unknown> = {},
  ): void {
    this.db
      .query(
        `INSERT INTO audit_events (id, app_id, actor_email, actor_type, event_type, message, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        makeId("aud"),
        appId,
        actorEmail,
        actorType,
        eventType,
        message,
        JSON.stringify(metadata),
        new Date().toISOString(),
      );
  }

  listAppLogs(appId: string, limit = 50): readonly AuditEventRecord[] {
    const audits = this.db
      .query("SELECT * FROM audit_events WHERE app_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(appId, Math.max(1, Math.min(200, limit))) as AuditEventRecord[];

    const runtimeLogPath = join(this.storageDir, "apps", appId, "logs", "runtime.log");
    const runtimeEvents: AuditEventRecord[] = [];
    if (existsSync(runtimeLogPath)) {
      const lines = readFileSync(runtimeLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
      const tail = lines.slice(-limit);
      for (let i = 0; i < tail.length; i++) {
        try {
          const parsed = JSON.parse(tail[i]!) as { ts?: string; stream?: string; message?: string };
          runtimeEvents.push({
            id: `rt_${i}`,
            app_id: appId,
            actor_email: "runtime",
            actor_type: parsed.stream ?? "stdout",
            event_type: `runtime.${parsed.stream ?? "stdout"}`,
            message: parsed.message ?? "",
            metadata_json: "{}",
            created_at: parsed.ts ?? new Date().toISOString(),
          });
        } catch {
          // ignore malformed line
        }
      }
    }

    return [...runtimeEvents, ...audits]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }

  setDataPlaneSecrets(app: AppRecord, actor: UserRecord, secrets: Record<string, string>): readonly string[] {
    const secretsPath = join(this.storageDir, "apps", app.id, "secrets.json");
    mkdirSync(dirname(secretsPath), { recursive: true });
    let existing: Record<string, string> = {};
    if (existsSync(secretsPath)) {
      try {
        existing = JSON.parse(readFileSync(secretsPath, "utf8")) as Record<string, string>;
      } catch {
        existing = {};
      }
    }
    const merged = { ...existing, ...secrets };
    writeFileSync(secretsPath, JSON.stringify(merged, null, 2), { mode: 0o600 });

    const keysSet = new Set<string>([
      ...(JSON.parse(app.env_keys_set_json || "[]") as string[]),
      ...Object.keys(secrets),
    ]);
    this.db.query("UPDATE apps SET env_keys_set_json = ? WHERE id = ?").run(JSON.stringify([...keysSet]), app.id);

    const updatedKeys = Object.keys(secrets);
    this.recordAudit(
      app.id,
      actor.email,
      "human",
      "app.secrets.updated",
      `Updated secret keys in Data Plane storage: ${updatedKeys.join(", ")}`,
      { keys: updatedKeys },
    );
    return updatedKeys;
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

  private hashToken(rawToken: string): string {
    return createHash("sha256").update(rawToken).digest("hex");
  }

  createMagicLink(
    emailRaw: string,
    options?: { readonly appId?: string; readonly returnTo?: string },
  ): { readonly rawToken: string; readonly expiresAt: number } | { readonly rateLimited: true } {
    const email = emailRaw.trim().toLowerCase();
    const now = Date.now();
    const windowStart = now - 10 * 60 * 1000;
    const recent = this.db
      .query("SELECT COUNT(*) AS cnt FROM magic_links WHERE email = ? AND created_at > ?")
      .get(email, windowStart) as { cnt: number };
    if ((recent?.cnt ?? 0) >= 5) {
      return { rateLimited: true };
    }

    const rawToken = randomBytes(32).toString("base64url");
    const tokenHash = this.hashToken(rawToken);
    const expiresAt = now + 10 * 60 * 1000;

    this.db
      .query(
        `INSERT INTO magic_links (token_hash, email, app_id, return_to, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(tokenHash, email, options?.appId ?? "", options?.returnTo ?? "/", expiresAt, now);

    return { rawToken, expiresAt };
  }

  peekMagicLink(rawToken: string): {
    readonly email: string;
    readonly app_id: string;
    readonly return_to: string;
  } | null {
    const tokenHash = this.hashToken(rawToken);
    const row = this.db
      .query("SELECT email, app_id, return_to, expires_at, used_at FROM magic_links WHERE token_hash = ?")
      .get(tokenHash) as {
      email: string;
      app_id: string;
      return_to: string;
      expires_at: number;
      used_at: number | null;
    } | null;
    if (!row || row.used_at !== null || row.expires_at < Date.now()) {
      return null;
    }
    return { email: row.email, app_id: row.app_id, return_to: row.return_to };
  }

  consumeMagicLink(rawToken: string): {
    readonly email: string;
    readonly app_id: string;
    readonly return_to: string;
  } | null {
    const tokenHash = this.hashToken(rawToken);
    const now = Date.now();
    const row = this.db
      .query("SELECT email, app_id, return_to, expires_at, used_at FROM magic_links WHERE token_hash = ?")
      .get(tokenHash) as {
      email: string;
      app_id: string;
      return_to: string;
      expires_at: number;
      used_at: number | null;
    } | null;
    if (!row || row.used_at !== null || row.expires_at < now) {
      return null;
    }
    const res = this.db
      .query("UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL")
      .run(now, tokenHash);
    if (res.changes !== 1) return null;
    return { email: row.email, app_id: row.app_id, return_to: row.return_to };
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
      env_schema_json: row["env_schema_json"] ? String(row["env_schema_json"]) : null,
      env_config_json: String(row["env_config_json"] ?? "{}"),
      env_keys_set_json: String(row["env_keys_set_json"] ?? "[]"),
      manifest_json: String(row["manifest_json"] ?? "{}"),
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

    this.recordAudit(id, owner.email, "human", "app.created", `Created app ${slug} (visibility: restricted)`);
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

  listReleases(appId: string): readonly ReleaseRecord[] {
    return this.db
      .query("SELECT * FROM releases WHERE app_id = ? ORDER BY seq_num DESC LIMIT 20")
      .all(appId) as ReleaseRecord[];
  }

  deployStaticRelease(
    app: AppRecord,
    actor: UserRecord,
    files: Record<string, string>,
    options?: { readonly actorType?: "human" | "agent" | "git"; readonly parsedEnvSchema?: ParsedEnvSchema },
  ): { readonly app: AppRecord; readonly release: ReleaseRecord } {
    const releaseId = makeId("rel");
    const actorType = options?.actorType ?? "human";
    const countRow = this.db
      .query("SELECT COALESCE(MAX(seq_num), 0) AS max_seq FROM releases WHERE app_id = ?")
      .get(app.id) as { max_seq: number };
    const seqNum = (countRow?.max_seq ?? 0) + 1;

    const dynamicEntrypoints = ["server.ts", "index.ts", "server.js", "index.js", "app.py"];
    const isDynamic = dynamicEntrypoints.some((ep) => ep in files);
    const usesSqlite =
      isDynamic &&
      Object.values(files).some(
        (c) => c.includes("EASIER_DB_PATH") || c.includes("bun:sqlite") || c.includes("sqlite3"),
      );
    const runtimeTier: AppRecord["runtime_tier"] = isDynamic ? "serverless" : "static";
    const dbEngine: AppRecord["db_engine"] = usesSqlite ? "sqlite" : app.db_engine;

    const releaseDir = join(this.storageDir, "apps", app.id, isDynamic ? "releases" : "static", releaseId);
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
      actor_type: actorType,
      source_hash: hash.digest("hex"),
      file_count: written,
      created_at: now,
    };

    this.db
      .query(
        "INSERT INTO releases (id, app_id, seq_num, created_by, actor_type, source_hash, file_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        release.id,
        release.app_id,
        release.seq_num,
        release.created_by,
        release.actor_type,
        release.source_hash,
        release.file_count,
        now,
      );

    if (options?.parsedEnvSchema) {
      this.db
        .query("UPDATE apps SET env_schema_json = ? WHERE id = ?")
        .run(JSON.stringify(options.parsedEnvSchema), app.id);
    }

    if (files["easier.toml"]) {
      try {
        const parsedToml = Bun.TOML.parse(files["easier.toml"]) as Record<string, unknown>;
        this.db
          .query("UPDATE apps SET manifest_json = ? WHERE id = ?")
          .run(JSON.stringify(parsedToml), app.id);
      } catch {
        // ignore invalid toml in dev
      }
    }

    this.db
      .query(
        "UPDATE apps SET active_release_id = ?, runtime_tier = ?, db_engine = ?, state = CASE WHEN state = 'creating' THEN 'active' ELSE state END WHERE id = ?",
      )
      .run(releaseId, runtimeTier, dbEngine, app.id);

    this.recordAudit(
      app.id,
      actor.email,
      actorType,
      "app.deployed",
      `Deployed ${runtimeTier} release #${seqNum} (${written} files${dbEngine === "sqlite" ? ", sqlite" : ""}) via ${actorType}`,
      { release_id: releaseId, seq_num: seqNum, file_count: written, runtime_tier: runtimeTier, db_engine: dbEngine },
    );

    return { app: this.getAppById(app.id)!, release };
  }

  rollbackRelease(
    app: AppRecord,
    actor: UserRecord,
    actorType: "human" | "agent",
    targetReleaseId?: string,
  ): { readonly app: AppRecord; readonly release: ReleaseRecord } {
    const releases = this.listReleases(app.id);
    let target: ReleaseRecord | undefined;
    if (targetReleaseId) {
      target = releases.find((r) => r.id === targetReleaseId);
    } else {
      target = releases.find((r) => r.id !== app.active_release_id);
    }
    if (!target) {
      throw new Error("No previous release available to roll back to");
    }

    this.db.query("UPDATE apps SET active_release_id = ? WHERE id = ?").run(target.id, app.id);
    this.recordAudit(
      app.id,
      actor.email,
      actorType,
      "app.rolled_back",
      `Rolled back to release #${target.seq_num} (${target.id})`,
      { release_id: target.id, seq_num: target.seq_num },
    );
    return { app: this.getAppById(app.id)!, release: target };
  }

  getEnvSchemaSummary(app: AppRecord): {
    readonly has_schema: boolean;
    readonly entries: Array<{
      readonly key: string;
      readonly type: string;
      readonly sensitive: boolean;
      readonly required: boolean;
      readonly buildArg: boolean;
      readonly connector?: string;
      readonly description?: string;
      readonly is_set: boolean;
      readonly value?: string;
    }>;
    readonly missing_required: readonly string[];
  } {
    const configMap = JSON.parse(app.env_config_json || "{}") as Record<string, string>;
    const keysSet = new Set<string>([
      ...(JSON.parse(app.env_keys_set_json || "[]") as string[]),
      ...Object.keys(configMap),
    ]);

    if (!app.env_schema_json) {
      return {
        has_schema: false,
        entries: Object.entries(configMap).map(([key, value]) => ({
          key,
          type: "string",
          sensitive: false,
          required: false,
          buildArg: false,
          is_set: true,
          value,
        })),
        missing_required: [],
      };
    }

    const parsed = JSON.parse(app.env_schema_json) as ParsedEnvSchema;
    const entries = parsed.entries.map((entry) => {
      const hasDefault = !entry.sensitive && entry.defaultValue !== undefined;
      const isSet = keysSet.has(entry.key) || hasDefault || Boolean(entry.connector);
      return {
        key: entry.key,
        type: entry.type,
        sensitive: entry.sensitive,
        required: entry.required,
        buildArg: entry.buildArg,
        connector: entry.connector,
        description: entry.description,
        is_set: isSet,
        // NEVER expose @sensitive values!
        value: !entry.sensitive ? (configMap[entry.key] ?? entry.defaultValue) : undefined,
      };
    });

    const missingRequired = entries.filter((e) => e.required && !e.is_set).map((e) => e.key);
    return { has_schema: true, entries, missing_required: missingRequired };
  }

  setNonSensitiveConfig(
    app: AppRecord,
    actor: UserRecord,
    actorType: "human" | "agent",
    vars: Record<string, string>,
  ): { readonly updatedKeys: readonly string[] } {
    const parsed = app.env_schema_json ? (JSON.parse(app.env_schema_json) as ParsedEnvSchema) : null;
    const schemaByKey = new Map(parsed?.entries.map((e) => [e.key, e]) ?? []);

    const blockedSensitive: string[] = [];
    for (const key of Object.keys(vars)) {
      const decl = schemaByKey.get(key);
      const isSensitive = decl ? decl.sensitive : (parsed?.defaultSensitive ?? true);
      if (isSensitive) {
        blockedSensitive.push(key);
      }
    }

    if (blockedSensitive.length > 0) {
      throw new Error(`SENSITIVE_KEYS_BLOCKED:${blockedSensitive.join(",")}`);
    }

    const configMap = JSON.parse(app.env_config_json || "{}") as Record<string, string>;
    for (const [k, v] of Object.entries(vars)) {
      configMap[k] = v;
    }
    const keysSet = new Set<string>([
      ...(JSON.parse(app.env_keys_set_json || "[]") as string[]),
      ...Object.keys(vars),
    ]);

    this.db
      .query("UPDATE apps SET env_config_json = ?, env_keys_set_json = ? WHERE id = ?")
      .run(JSON.stringify(configMap), JSON.stringify([...keysSet]), app.id);

    const updatedKeys = Object.keys(vars);
    this.recordAudit(
      app.id,
      actor.email,
      actorType,
      "app.config.updated",
      `Updated non-sensitive config keys: ${updatedKeys.join(", ")}`,
      { keys: updatedKeys },
    );
    return { updatedKeys };
  }

  updateSharing(
    appId: string,
    actor: UserRecord,
    patch: {
      readonly visibility?: Visibility;
      readonly upsertGrant?: { readonly email: string; readonly role: "user" | "editor" };
      readonly removeEmail?: string;
    },
    actorType: "human" | "agent" = "human",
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
    this.recordAudit(appId, actor.email, actorType, "app.share.updated", `Updated sharing settings`, {
      visibility: patch.visibility,
      grant: patch.upsertGrant,
      removed: patch.removeEmail,
    });
    return this.getAppById(appId)!;
  }

  setAppState(appId: string, state: AppState, actorEmail = "system", actorType = "admin"): AppRecord {
    this.db.query("UPDATE apps SET state = ?, acl_epoch = acl_epoch + 1 WHERE id = ?").run(state, appId);
    this.recordAudit(appId, actorEmail, actorType, "app.state.changed", `App state changed to ${state}`, { state });
    return this.getAppById(appId)!;
  }

  deleteApp(appId: string, actor: UserRecord): AppRecord | null {
    const app = this.getAppById(appId);
    if (!app) return null;
    this.db.query("UPDATE apps SET state = 'deleted', acl_epoch = acl_epoch + 1 WHERE id = ?").run(appId);
    this.recordAudit(appId, actor.email, "human", "app.deleted", `Deleted app ${app.slug}`);
    return this.getAppById(appId);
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
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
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
      expires_at: expiresAt,
      created_at: now,
    };

    this.db
      .query(
        `INSERT INTO approval_requests (id, app_id, app_slug, requested_by, requested_by_email, actor_type, action_kind, payload_json, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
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
        expiresAt,
        now,
      );
    this.recordAudit(
      app.id,
      requester.email,
      "human",
      "approval.requested",
      `${requester.email} requested access to ${app.slug}`,
      { approval_id: id },
    );
    return record;
  }

  createShareWidenApproval(
    app: AppRecord,
    requester: UserRecord,
    targetVisibility: Visibility,
    grant?: { readonly email: string; readonly role: "user" | "editor" },
  ): ApprovalRecord {
    const id = makeId("apr");
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const record: ApprovalRecord = {
      id,
      app_id: app.id,
      app_slug: app.slug,
      requested_by: requester.id,
      requested_by_email: requester.email,
      actor_type: "agent",
      action_kind: "share_widen",
      payload_json: JSON.stringify({
        current_visibility: app.visibility,
        target_visibility: targetVisibility,
        grant,
      }),
      status: "pending",
      expires_at: expiresAt,
      created_at: now,
    };

    this.db
      .query(
        `INSERT INTO approval_requests (id, app_id, app_slug, requested_by, requested_by_email, actor_type, action_kind, payload_json, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'agent', 'share_widen', ?, 'pending', ?, ?)`,
      )
      .run(
        record.id,
        record.app_id,
        record.app_slug,
        record.requested_by,
        record.requested_by_email,
        record.payload_json,
        expiresAt,
        now,
      );
    this.recordAudit(
      app.id,
      requester.email,
      "agent",
      "approval.requested",
      `Agent requested widening ${app.slug} visibility to '${targetVisibility}' (requires human approval)`,
      { approval_id: id, target_visibility: targetVisibility },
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

    if (req.expires_at && Date.parse(req.expires_at) < Date.now()) {
      this.db.query("UPDATE approval_requests SET status = 'expired' WHERE id = ?").run(approvalId);
      throw new Error("Approval request has expired");
    }

    const app = this.getAppById(req.app_id);
    if (!app || !this.canEdit(app, decider)) {
      throw new Error("Forbidden");
    }

    this.db
      .query("UPDATE approval_requests SET status = ?, decided_by = ? WHERE id = ?")
      .run(decision, decider.id, approvalId);

    let updatedApp: AppRecord | null = null;
    if (decision === "approved") {
      if (req.action_kind === "access_request") {
        updatedApp = this.updateSharing(
          app.id,
          decider,
          { upsertGrant: { email: req.requested_by_email, role: grantRole } },
          "human",
        );
      } else if (req.action_kind === "share_widen") {
        const payload = JSON.parse(req.payload_json) as {
          target_visibility?: Visibility;
          grant?: { email: string; role: "user" | "editor" };
        };
        updatedApp = this.updateSharing(
          app.id,
          decider,
          { visibility: payload.target_visibility, upsertGrant: payload.grant },
          "human",
        );
      }
    }

    this.recordAudit(
      app.id,
      decider.email,
      "human",
      `approval.${decision}`,
      `Human ${decision} ${req.action_kind} (${approvalId})`,
      { approval_id: approvalId, action_kind: req.action_kind },
    );

    const updatedApproval = this.db
      .query("SELECT * FROM approval_requests WHERE id = ?")
      .get(approvalId) as ApprovalRecord;

    return { approval: updatedApproval, updatedApp };
  }

  buildRouteRecord(app: AppRecord): IapRouteRecord & { readonly webhooks?: unknown[]; readonly crons?: unknown[] } {
    let manifest: { webhooks?: unknown[]; crons?: unknown[] } = {};
    try {
      manifest = JSON.parse(app.manifest_json || "{}") as { webhooks?: unknown[]; crons?: unknown[] };
    } catch {
      manifest = {};
    }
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
      webhooks: manifest.webhooks ?? [],
      crons: manifest.crons ?? [],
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

  listConnectors(): readonly ConnectorRecord[] {
    const rows = this.db.query("SELECT * FROM connectors ORDER BY name ASC").all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      name: String(r["name"]),
      kind: "http-proxy" as const,
      target_base_url: String(r["target_base_url"]),
      allowed_methods: JSON.parse(String(r["allowed_methods_json"] ?? '["GET"]')) as string[],
      allowed_path_prefixes: JSON.parse(String(r["allowed_path_prefixes_json"] ?? '["/"]')) as string[],
      auth_header_name: String(r["auth_header_name"] ?? "Authorization"),
      auth_header_prefix: String(r["auth_header_prefix"] ?? "Bearer "),
      docs: String(r["docs"] ?? ""),
      revoked: Boolean(r["revoked"]),
      created_at: String(r["created_at"]),
    }));
  }

  upsertConnector(input: {
    readonly name: string;
    readonly target_base_url: string;
    readonly allowed_methods?: readonly string[];
    readonly allowed_path_prefixes?: readonly string[];
    readonly auth_header_name?: string;
    readonly auth_header_prefix?: string;
    readonly docs?: string;
    readonly secret_value?: string;
  }): ConnectorRecord {
    const name = slugify(input.name);
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO connectors (name, kind, target_base_url, allowed_methods_json, allowed_path_prefixes_json, auth_header_name, auth_header_prefix, docs, revoked, created_at)
         VALUES (?, 'http-proxy', ?, ?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT (name) DO UPDATE SET
           target_base_url = excluded.target_base_url,
           allowed_methods_json = excluded.allowed_methods_json,
           allowed_path_prefixes_json = excluded.allowed_path_prefixes_json,
           auth_header_name = excluded.auth_header_name,
           auth_header_prefix = excluded.auth_header_prefix,
           docs = excluded.docs,
           revoked = 0`,
      )
      .run(
        name,
        input.target_base_url,
        JSON.stringify(input.allowed_methods ?? ["GET"]),
        JSON.stringify(input.allowed_path_prefixes ?? ["/"]),
        input.auth_header_name ?? "Authorization",
        input.auth_header_prefix ?? "Bearer ",
        input.docs ?? "",
        now,
      );

    if (input.secret_value) {
      const secretsPath = join(this.storageDir, "_control", "connector-secrets.json");
      mkdirSync(dirname(secretsPath), { recursive: true });
      let existing: Record<string, string> = {};
      if (existsSync(secretsPath)) {
        try {
          existing = JSON.parse(readFileSync(secretsPath, "utf8")) as Record<string, string>;
        } catch {
          existing = {};
        }
      }
      existing[name] = input.secret_value;
      writeFileSync(secretsPath, JSON.stringify(existing, null, 2), { mode: 0o600 });
    }

    return this.listConnectors().find((c) => c.name === name)!;
  }

  setConnectorRevoked(name: string, revoked: boolean): ConnectorRecord | null {
    const cleaned = slugify(name);
    this.db.query("UPDATE connectors SET revoked = ? WHERE name = ?").run(revoked ? 1 : 0, cleaned);
    return this.listConnectors().find((c) => c.name === cleaned) ?? null;
  }

  listIntegrationRequests(): Array<{
    readonly id: string;
    readonly requested_by_email: string;
    readonly name: string;
    readonly category: string;
    readonly notes: string;
    readonly votes: number;
    readonly created_at: string;
  }> {
    return this.db
      .query("SELECT * FROM integration_requests ORDER BY votes DESC, created_at DESC LIMIT 50")
      .all() as Array<{
      id: string;
      requested_by_email: string;
      name: string;
      category: string;
      notes: string;
      votes: number;
      created_at: string;
    }>;
  }

  createIntegrationRequest(email: string, name: string, category = "connector", notes = "") {
    const id = makeId("ireq");
    const now = new Date().toISOString();
    this.db
      .query(
        "INSERT INTO integration_requests (id, requested_by_email, name, category, notes, votes, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run(id, email, name.trim(), category, notes.trim(), now);
    return { id, requested_by_email: email, name: name.trim(), category, notes: notes.trim(), votes: 1, created_at: now };
  }

  buildIapSnapshot(envId: string): IapSnapshot & { readonly connectors: readonly ConnectorRecord[] } {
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
      connectors: this.listConnectors(),
      revoked_users: revoked,
    };
  }
}
