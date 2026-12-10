import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AclGrant,
  AppRole,
  AppState,
  EasierManifest,
  IapAclRecord,
  IapConnectorRecord,
  IapRouteRecord,
  IapSnapshot,
  Visibility,
} from "@easier/schema";
import type { ParsedEnvSchema } from "@easier/varlock-bridge";
import { PostgresAdapter, SqliteAdapter, type DbAdapter } from "./db-adapter.ts";
import { fileText, type DeployFiles } from "./files.ts";

/** Expected, user-facing failure with an HTTP status and stable error code. */
export class DomainError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = "DomainError";
  }
}

function parseJsonOr<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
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

export const DYNAMIC_ENTRYPOINTS = ["server.ts", "index.ts", "server.js", "index.js", "app.py"] as const;

export function isDynamicRelease(files: DeployFiles): boolean {
  // A root index.html means index.js/index.ts are browser scripts, not server entrypoints.
  const entrypoints = "index.html" in files ? DYNAMIC_ENTRYPOINTS.filter((ep) => !ep.startsWith("index.")) : DYNAMIC_ENTRYPOINTS;
  return entrypoints.some((ep) => ep in files);
}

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
  readonly git_repo_url: string;
  readonly lambda_arn: string;
  readonly env_id: string;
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
  /** Null for releases created before per-release metadata was recorded. */
  readonly runtime_tier: AppRecord["runtime_tier"] | null;
  readonly db_engine: AppRecord["db_engine"] | null;
  readonly manifest_json: string | null;
  readonly env_schema_json: string | null;
  /** Null until the release has been successfully published; unpublished releases are never rollback targets. */
  readonly activated_at: string | null;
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

export type ConnectorRecord = IapConnectorRecord;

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
  readonly db: DbAdapter;
  readonly storageDir: string;
  readonly appDomain: string;
  readonly defaultEnvId: string;
  private ready: Promise<void>;

  constructor(options: {
    readonly dbPath: string;
    readonly databaseUrl?: string;
    readonly storageDir: string;
    readonly appDomain?: string;
    readonly defaultEnvId?: string;
  }) {
    mkdirSync(options.storageDir, { recursive: true });
    this.storageDir = options.storageDir;
    this.appDomain = options.appDomain ?? "localhost";
    this.defaultEnvId = options.defaultEnvId ?? "local";

    if (options.databaseUrl && /^postgres(ql)?:\/\//.test(options.databaseUrl)) {
      this.db = new PostgresAdapter(options.databaseUrl);
    } else {
      this.db = new SqliteAdapter(options.dbPath);
    }
    this.ready = this.migrate();
  }

  async waitReady(): Promise<void> {
    await this.ready;
  }

  private async ensureColumn(table: string, col: string, ddl: string): Promise<void> {
    if (this.db.kind === "postgres") {
      await this.db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${ddl}`);
      return;
    }
    const cols = await this.db.all<{ name: string }>(`PRAGMA table_info(${table})`);
    if (!cols.some((c) => c.name === col)) {
      await this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    }
  }

  private async migrate(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        org_domain TEXT NOT NULL,
        session_ver BIGINT NOT NULL DEFAULT 1,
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
        expires_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS magic_links (
        token_hash TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        app_id TEXT NOT NULL DEFAULT '',
        return_to TEXT NOT NULL DEFAULT '/',
        expires_at BIGINT NOT NULL,
        used_at BIGINT,
        created_at BIGINT NOT NULL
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
        acl_epoch BIGINT NOT NULL DEFAULT 1,
        env_schema_json TEXT,
        env_config_json TEXT NOT NULL DEFAULT '{}',
        env_keys_set_json TEXT NOT NULL DEFAULT '[]',
        manifest_json TEXT NOT NULL DEFAULT '{}',
        git_repo_url TEXT NOT NULL DEFAULT '',
        lambda_arn TEXT NOT NULL DEFAULT '',
        env_id TEXT NOT NULL DEFAULT 'local',
        release_seq BIGINT NOT NULL DEFAULT 0,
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
        runtime_tier TEXT,
        db_engine TEXT,
        manifest_json TEXT,
        env_schema_json TEXT,
        activated_at TEXT,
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
        owner_user_id TEXT NOT NULL DEFAULT '',
        env_id TEXT NOT NULL DEFAULT 'local',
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

      CREATE TABLE IF NOT EXISTS environments (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        ownership TEXT NOT NULL DEFAULT 'byoc',
        aws_account_id TEXT NOT NULL DEFAULT '',
        aws_region TEXT NOT NULL DEFAULT 'eu-west-1',
        role_arn TEXT NOT NULL DEFAULT '',
        external_id TEXT NOT NULL,
        data_bucket TEXT NOT NULL DEFAULT '',
        app_domain TEXT NOT NULL,
        default_runtime TEXT NOT NULL DEFAULT 'auto',
        status TEXT NOT NULL DEFAULT 'pending_bootstrap',
        last_verified_at TEXT,
        created_at TEXT NOT NULL
      );
    `);

    await this.ensureColumn("apps", "env_schema_json", "TEXT");
    await this.ensureColumn("apps", "env_config_json", "TEXT NOT NULL DEFAULT '{}'");
    await this.ensureColumn("apps", "env_keys_set_json", "TEXT NOT NULL DEFAULT '[]'");
    await this.ensureColumn("apps", "manifest_json", "TEXT NOT NULL DEFAULT '{}'");
    await this.ensureColumn("apps", "git_repo_url", "TEXT NOT NULL DEFAULT ''");
    await this.ensureColumn("apps", "lambda_arn", "TEXT NOT NULL DEFAULT ''");
    await this.ensureColumn("apps", "env_id", "TEXT NOT NULL DEFAULT 'local'");
    await this.ensureColumn("apps", "release_seq", "BIGINT NOT NULL DEFAULT 0");
    await this.ensureColumn("connectors", "owner_user_id", "TEXT NOT NULL DEFAULT ''");
    await this.ensureColumn("connectors", "env_id", "TEXT NOT NULL DEFAULT 'local'");
    await this.ensureColumn("releases", "actor_type", "TEXT NOT NULL DEFAULT 'human'");
    await this.ensureColumn("releases", "runtime_tier", "TEXT");
    await this.ensureColumn("releases", "db_engine", "TEXT");
    await this.ensureColumn("releases", "manifest_json", "TEXT");
    await this.ensureColumn("releases", "env_schema_json", "TEXT");
    await this.ensureColumn("releases", "activated_at", "TEXT");
    await this.ensureColumn("approval_requests", "expires_at", "TEXT");

    // Before staged publishing, every release row was activated on creation.
    await this.db.run("UPDATE releases SET activated_at = created_at WHERE activated_at IS NULL AND runtime_tier IS NULL");
    await this.db.run(
      "UPDATE releases SET activated_at = created_at WHERE activated_at IS NULL AND id IN (SELECT active_release_id FROM apps)",
    );
    // Active releases predating per-release metadata inherit it from their app.
    await this.db.run(
      `UPDATE releases SET
         runtime_tier = (SELECT a.runtime_tier FROM apps a WHERE a.active_release_id = releases.id),
         db_engine = (SELECT a.db_engine FROM apps a WHERE a.active_release_id = releases.id),
         manifest_json = (SELECT a.manifest_json FROM apps a WHERE a.active_release_id = releases.id),
         env_schema_json = (SELECT a.env_schema_json FROM apps a WHERE a.active_release_id = releases.id)
       WHERE runtime_tier IS NULL AND id IN (SELECT active_release_id FROM apps)`,
    );
    // The release counter must never fall behind existing releases.
    await this.db.run(
      `UPDATE apps SET release_seq = (SELECT MAX(r.seq_num) FROM releases r WHERE r.app_id = apps.id)
       WHERE release_seq < (SELECT COALESCE(MAX(r.seq_num), 0) FROM releases r WHERE r.app_id = apps.id)`,
    );
    try {
      await this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS releases_app_seq_uq ON releases (app_id, seq_num)");
    } catch (err) {
      console.warn("[store] could not create unique (app_id, seq_num) index:", err);
    }

    // Rows created before env scoping defaulted to 'local'; adopt them into this deployment's environment.
    if (this.defaultEnvId !== "local") {
      await this.db.run("UPDATE apps SET env_id = ? WHERE env_id = 'local'", this.defaultEnvId);
      await this.db.run("UPDATE connectors SET env_id = ? WHERE env_id = 'local'", this.defaultEnvId);
    }
  }

  async recordAudit(
    appId: string,
    actorEmail: string,
    actorType: string,
    eventType: string,
    message: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await this.ready;
    await this.db.run(
      `INSERT INTO audit_events (id, app_id, actor_email, actor_type, event_type, message, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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

  async listAppLogs(appId: string, limit = 50): Promise<readonly AuditEventRecord[]> {
    await this.ready;
    const audits = await this.db.all<AuditEventRecord>(
      "SELECT * FROM audit_events WHERE app_id = ? ORDER BY created_at DESC LIMIT ?",
      appId,
      Math.max(1, Math.min(200, limit)),
    );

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
          // ignore
        }
      }
    }

    return [...runtimeEvents, ...audits]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }

  async setDataPlaneSecrets(app: AppRecord, actor: UserRecord, secrets: Record<string, string>): Promise<readonly string[]> {
    await this.ready;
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
    writeFileSync(secretsPath, JSON.stringify({ ...existing, ...secrets }, null, 2), { mode: 0o600 });

    const keysSet = new Set<string>([...parseJsonOr<string[]>(app.env_keys_set_json, []), ...Object.keys(secrets)]);
    await this.db.run("UPDATE apps SET env_keys_set_json = ? WHERE id = ?", JSON.stringify([...keysSet]), app.id);

    const updatedKeys = Object.keys(secrets);
    await this.recordAudit(
      app.id,
      actor.email,
      "human",
      "app.secrets.updated",
      `Updated secret keys in Data Plane storage: ${updatedKeys.join(", ")}`,
      { keys: updatedKeys },
    );
    return updatedKeys;
  }

  async upsertUser(emailRaw: string, displayName?: string): Promise<UserRecord> {
    await this.ready;
    const email = emailRaw.trim().toLowerCase();
    const atIdx = email.indexOf("@");
    const orgDomain = atIdx > 0 ? email.slice(atIdx + 1) : "local";
    const name = displayName?.trim() || (atIdx > 0 ? email.slice(0, atIdx) : email);
    await this.db.run(
      `INSERT INTO users (id, email, display_name, org_domain, session_ver, created_at) VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (email) DO NOTHING`,
      makeId("usr"),
      email,
      name,
      orgDomain,
      new Date().toISOString(),
    );
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM users WHERE email = ?", email);
    return this.mapUserRow(row!);
  }

  private mapUserRow(row: Record<string, unknown>): UserRecord {
    return {
      id: String(row["id"]),
      email: String(row["email"]),
      display_name: String(row["display_name"]),
      org_domain: String(row["org_domain"]),
      session_ver: Number(row["session_ver"]),
    };
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    await this.ready;
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", id);
    return row ? this.mapUserRow(row) : null;
  }

  async createToken(userId: string, actorType: "human" | "agent" = "human"): Promise<string> {
    await this.ready;
    const token = `eas_${randomBytes(24).toString("hex")}`;
    await this.db.run(
      "INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, ?, ?, ?)",
      token,
      userId,
      actorType,
      new Date().toISOString(),
    );
    return token;
  }

  async resolveToken(token: string): Promise<{ readonly user: UserRecord; readonly actorType: "human" | "agent" } | null> {
    await this.ready;
    const row = await this.db.get<{ user_id: string; actor_type: "human" | "agent" }>(
      "SELECT user_id, actor_type FROM tokens WHERE token = ?",
      token,
    );
    if (!row) return null;
    const user = await this.getUserById(row.user_id);
    if (!user) return null;
    return { user, actorType: row.actor_type };
  }

  async createAuthCode(appId: string, userId: string): Promise<string> {
    await this.ready;
    const code = `code_${randomBytes(20).toString("hex")}`;
    const expiresAt = Date.now() + 30_000;
    await this.db.run(
      "INSERT INTO auth_codes (code, app_id, user_id, expires_at) VALUES (?, ?, ?, ?)",
      code,
      appId,
      userId,
      expiresAt,
    );
    return code;
  }

  async consumeAuthCode(code: string, appId: string): Promise<UserRecord | null> {
    await this.ready;
    // DELETE ... RETURNING makes consumption single-use even under concurrent exchanges.
    const row = await this.db.get<{ app_id: string; user_id: string; expires_at: number | string }>(
      "DELETE FROM auth_codes WHERE code = ? RETURNING app_id, user_id, expires_at",
      code,
    );
    if (!row) return null;
    if (row.app_id !== appId || Number(row.expires_at) < Date.now()) {
      return null;
    }
    return this.getUserById(row.user_id);
  }

  private hashToken(rawToken: string): string {
    return createHash("sha256").update(rawToken).digest("hex");
  }

  async createMagicLink(
    emailRaw: string,
    options?: { readonly appId?: string; readonly returnTo?: string },
  ): Promise<{ readonly rawToken: string; readonly expiresAt: number } | { readonly rateLimited: true }> {
    await this.ready;
    const email = emailRaw.trim().toLowerCase();
    const now = Date.now();
    const windowStart = now - 10 * 60 * 1000;
    const recent = await this.db.get<{ cnt: number | string }>(
      "SELECT COUNT(*) AS cnt FROM magic_links WHERE email = ? AND created_at > ?",
      email,
      windowStart,
    );
    if (Number(recent?.cnt ?? 0) >= 5) {
      return { rateLimited: true };
    }

    const rawToken = randomBytes(32).toString("base64url");
    const tokenHash = this.hashToken(rawToken);
    const expiresAt = now + 10 * 60 * 1000;

    await this.db.run(
      `INSERT INTO magic_links (token_hash, email, app_id, return_to, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      tokenHash,
      email,
      options?.appId ?? "",
      options?.returnTo ?? "/",
      expiresAt,
      now,
    );

    return { rawToken, expiresAt };
  }

  async peekMagicLink(rawToken: string): Promise<{
    readonly email: string;
    readonly app_id: string;
    readonly return_to: string;
  } | null> {
    await this.ready;
    const tokenHash = this.hashToken(rawToken);
    const row = await this.db.get<{
      email: string;
      app_id: string;
      return_to: string;
      expires_at: number | string;
      used_at: number | string | null;
    }>("SELECT email, app_id, return_to, expires_at, used_at FROM magic_links WHERE token_hash = ?", tokenHash);
    if (!row || row.used_at !== null || Number(row.expires_at) < Date.now()) {
      return null;
    }
    return { email: row.email, app_id: row.app_id, return_to: row.return_to };
  }

  async consumeMagicLink(rawToken: string): Promise<{
    readonly email: string;
    readonly app_id: string;
    readonly return_to: string;
  } | null> {
    await this.ready;
    const tokenHash = this.hashToken(rawToken);
    const now = Date.now();
    const row = await this.db.get<{
      email: string;
      app_id: string;
      return_to: string;
      expires_at: number | string;
      used_at: number | string | null;
    }>("SELECT email, app_id, return_to, expires_at, used_at FROM magic_links WHERE token_hash = ?", tokenHash);
    if (!row || row.used_at !== null || Number(row.expires_at) < now) {
      return null;
    }
    const res = await this.db.run(
      "UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL",
      now,
      tokenHash,
    );
    if (res.changes < 1) return null;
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
      spa_fallback: Boolean(Number(row["spa_fallback"])),
      visibility: row["visibility"] as Visibility,
      org_domain: String(row["org_domain"]),
      state: row["state"] as AppState,
      active_release_id: String(row["active_release_id"]),
      acl_epoch: Number(row["acl_epoch"]),
      env_schema_json: row["env_schema_json"] ? String(row["env_schema_json"]) : null,
      env_config_json: String(row["env_config_json"] ?? "{}"),
      env_keys_set_json: String(row["env_keys_set_json"] ?? "[]"),
      manifest_json: String(row["manifest_json"] ?? "{}"),
      git_repo_url: String(row["git_repo_url"] ?? ""),
      lambda_arn: String(row["lambda_arn"] ?? ""),
      env_id: String(row["env_id"] ?? "local"),
      created_at: String(row["created_at"]),
    };
  }

  async createOrGetApp(owner: UserRecord, slugInput: string): Promise<{ readonly app: AppRecord; readonly created: boolean }> {
    await this.ready;
    const slug = slugify(slugInput);
    const existing = await this.getAppBySlug(slug);
    if (existing) {
      return { app: existing, created: false };
    }

    const id = makeId("app");
    const shortId = randomBytes(3).toString("hex");
    const hostname = `${slug}.${this.appDomain}`;
    const now = new Date().toISOString();

    await this.db.run(
      `INSERT INTO apps (id, short_id, slug, hostname, owner_user_id, owner_email, runtime_tier, db_engine, spa_fallback, visibility, org_domain, state, active_release_id, acl_epoch, env_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'static', 'none', 1, 'restricted', ?, 'active', '', 1, ?, ?)`,
      id,
      shortId,
      slug,
      hostname,
      owner.id,
      owner.email,
      owner.org_domain,
      this.defaultEnvId,
      now,
    );

    await this.db.run(
      `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
       VALUES (?, 'invite_email', ?, 'owner', ?, ?)`,
      id,
      owner.email,
      owner.id,
      now,
    );

    await this.recordAudit(id, owner.email, "human", "app.created", `Created app ${slug} (visibility: restricted)`);
    return { app: (await this.getAppById(id))!, created: true };
  }

  async getAppById(id: string): Promise<AppRecord | null> {
    await this.ready;
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM apps WHERE id = ?", id);
    return row ? this.mapAppRow(row) : null;
  }

  async getAppBySlug(slug: string): Promise<AppRecord | null> {
    await this.ready;
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM apps WHERE slug = ?", slugify(slug));
    return row ? this.mapAppRow(row) : null;
  }

  async listAppsForUser(user: UserRecord): Promise<Array<AppRecord & { readonly role: AppRole; readonly grants: readonly AclGrant[] }>> {
    await this.ready;
    const allRows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM apps WHERE state != 'deleted' ORDER BY created_at DESC",
    );
    const result: Array<AppRecord & { readonly role: AppRole; readonly grants: readonly AclGrant[] }> = [];
    for (const raw of allRows) {
      const app = this.mapAppRow(raw);
      const grants = await this.getGrants(app.id);
      const role = roleFromGrants(app, user, grants);
      if (role) result.push({ ...app, role, grants });
    }
    return result;
  }

  async getGrants(appId: string): Promise<readonly AclGrant[]> {
    await this.ready;
    return this.db.all<AclGrant>(
      "SELECT principal_type, principal_id, role FROM app_acl_grants WHERE app_id = ? ORDER BY created_at ASC",
      appId,
    );
  }

  async evaluateUserRole(app: AppRecord, user: UserRecord): Promise<AppRole | null> {
    if (app.owner_user_id === user.id) return "owner";
    return roleFromGrants(app, user, await this.getGrants(app.id));
  }

  async canEdit(app: AppRecord, user: UserRecord): Promise<boolean> {
    const role = await this.evaluateUserRole(app, user);
    return role === "owner" || role === "editor";
  }

  async listReleases(appId: string): Promise<readonly ReleaseRecord[]> {
    await this.ready;
    return this.db.all<ReleaseRecord>(
      "SELECT * FROM releases WHERE app_id = ? ORDER BY seq_num DESC LIMIT 20",
      appId,
    );
  }

  async getRelease(appId: string, releaseId: string): Promise<ReleaseRecord | null> {
    await this.ready;
    return this.db.get<ReleaseRecord>("SELECT * FROM releases WHERE app_id = ? AND id = ?", appId, releaseId);
  }

  releaseDir(appId: string, release: Pick<ReleaseRecord, "id" | "runtime_tier">): string {
    return join(this.storageDir, "apps", appId, release.runtime_tier === "static" ? "static" : "releases", release.id);
  }

  /**
   * Stages a release (files on disk + release row) WITHOUT activating it.
   * Callers publish artifacts (e.g. S3) and then call `activateRelease`.
   */
  async createRelease(
    app: AppRecord,
    actor: UserRecord,
    files: DeployFiles,
    options: {
      readonly actorType: "human" | "agent" | "git";
      readonly parsedEnvSchema?: ParsedEnvSchema;
      readonly manifest?: EasierManifest;
    },
  ): Promise<ReleaseRecord> {
    await this.ready;
    const isDynamic = isDynamicRelease(files);
    const usesSqlite =
      isDynamic &&
      Object.values(files).some((bytes) => {
        const text = fileText(bytes);
        return text !== null && (text.includes("EASIER_DB_PATH") || text.includes("bun:sqlite") || text.includes("sqlite3"));
      });
    const runtimeTier: AppRecord["runtime_tier"] = isDynamic ? "serverless" : "static";
    const dbEngine: AppRecord["db_engine"] = usesSqlite ? "sqlite" : app.db_engine;
    const releaseId = makeId("rel");
    const releaseDir = this.releaseDir(app.id, { id: releaseId, runtime_tier: runtimeTier });

    const hash = createHash("sha256");
    const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
    for (const [relPath, bytes] of entries) {
      const dest = join(releaseDir, relPath);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
      hash.update(relPath);
      hash.update("\0");
      hash.update(bytes);
    }

    const base = {
      id: releaseId,
      app_id: app.id,
      created_by: actor.id,
      actor_type: options.actorType,
      source_hash: hash.digest("hex"),
      file_count: entries.length,
      runtime_tier: runtimeTier,
      db_engine: dbEngine,
      manifest_json: JSON.stringify(options.manifest ?? {}),
      env_schema_json: options.parsedEnvSchema ? JSON.stringify(options.parsedEnvSchema) : null,
      created_at: new Date().toISOString(),
    };

    try {
      // Atomic per-app counter: the row update serializes concurrent deploys on both SQLite and Postgres.
      const seq = await this.db.get<{ release_seq: number | string }>(
        "UPDATE apps SET release_seq = release_seq + 1 WHERE id = ? RETURNING release_seq",
        app.id,
      );
      if (!seq) throw new DomainError("app_not_found", 404);
      await this.db.run(
        `INSERT INTO releases (id, app_id, seq_num, created_by, actor_type, source_hash, file_count, runtime_tier, db_engine, manifest_json, env_schema_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        base.id,
        base.app_id,
        Number(seq.release_seq),
        base.created_by,
        base.actor_type,
        base.source_hash,
        base.file_count,
        base.runtime_tier,
        base.db_engine,
        base.manifest_json,
        base.env_schema_json,
        base.created_at,
      );
    } catch (err) {
      rmSync(releaseDir, { recursive: true, force: true });
      throw err;
    }
    return (await this.getRelease(app.id, releaseId))!;
  }

  /** Removes a staged release that was never activated (e.g. its artifact upload failed). */
  async discardRelease(release: ReleaseRecord): Promise<void> {
    await this.ready;
    const deleted = await this.db.run(
      "DELETE FROM releases WHERE id = ? AND id NOT IN (SELECT active_release_id FROM apps WHERE id = ?)",
      release.id,
      release.app_id,
    );
    // Keep the artifacts of a release the app already points at.
    if (deleted.changes === 1) rmSync(this.releaseDir(release.app_id, release), { recursive: true, force: true });
  }

  /** Points the app at `release`, restoring that release's runtime tier, db engine, manifest and env schema. */
  async activateRelease(
    app: AppRecord,
    release: ReleaseRecord,
    actor: UserRecord,
    actorType: "human" | "agent" | "git",
    kind: "deployed" | "rolled_back",
  ): Promise<AppRecord> {
    await this.ready;
    // Only the active release is backfilled for legacy rows; it already matches the app's values.
    const legacy = release.runtime_tier === null;
    await this.db.run(
      "UPDATE releases SET activated_at = COALESCE(activated_at, ?) WHERE id = ?",
      new Date().toISOString(),
      release.id,
    );
    await this.db.run(
      `UPDATE apps SET active_release_id = ?, runtime_tier = ?, db_engine = ?, manifest_json = ?, env_schema_json = ?,
         state = CASE WHEN state = 'creating' THEN 'active' ELSE state END
       WHERE id = ?`,
      release.id,
      legacy ? app.runtime_tier : release.runtime_tier,
      legacy ? app.db_engine : release.db_engine,
      legacy ? app.manifest_json : (release.manifest_json ?? "{}"),
      legacy ? app.env_schema_json : release.env_schema_json,
      app.id,
    );
    const updated = (await this.getAppById(app.id))!;
    this.writeRuntimeConfigBestEffort(updated);

    const tier = updated.runtime_tier;
    await this.recordAudit(
      app.id,
      actor.email,
      actorType,
      kind === "deployed" ? "app.deployed" : "app.rolled_back",
      kind === "deployed"
        ? `Deployed ${tier} release #${release.seq_num} (${release.file_count} files${updated.db_engine === "sqlite" ? ", sqlite" : ""}) via ${actorType}`
        : `Rolled back to release #${release.seq_num} (${release.id})`,
      {
        release_id: release.id,
        seq_num: release.seq_num,
        file_count: release.file_count,
        runtime_tier: tier,
        db_engine: updated.db_engine,
      },
    );
    return updated;
  }

  async rollbackRelease(
    app: AppRecord,
    actor: UserRecord,
    actorType: "human" | "agent",
    targetReleaseId?: string,
  ): Promise<{ readonly app: AppRecord; readonly release: ReleaseRecord }> {
    await this.ready;
    let target: ReleaseRecord | null;
    if (targetReleaseId) {
      target = await this.getRelease(app.id, targetReleaseId);
      if (target && target.activated_at === null) {
        throw new DomainError("release_not_published", 409, "That release was never successfully published");
      }
    } else {
      const active = app.active_release_id ? await this.getRelease(app.id, app.active_release_id) : null;
      target = await this.db.get<ReleaseRecord>(
        "SELECT * FROM releases WHERE app_id = ? AND seq_num < ? AND activated_at IS NOT NULL ORDER BY seq_num DESC LIMIT 1",
        app.id,
        active ? Number(active.seq_num) : Number.MAX_SAFE_INTEGER,
      );
    }
    if (!target || target.id === app.active_release_id) {
      throw new DomainError("no_previous_release", 400, "No previous release available to roll back to");
    }
    if (target.runtime_tier === null) {
      target = this.inferLegacyReleaseTier(target, app);
    }
    const updated = await this.activateRelease(app, target, actor, actorType, "rolled_back");
    return { app: updated, release: target };
  }

  /**
   * Releases created before per-release metadata only reveal their tier through where their
   * artifacts were written. Refuse rather than guess when that can't be determined locally.
   */
  private inferLegacyReleaseTier(release: ReleaseRecord, app: AppRecord): ReleaseRecord {
    const appDir = join(this.storageDir, "apps", release.app_id);
    const isStatic = existsSync(join(appDir, "static", release.id));
    const isDynamic = existsSync(join(appDir, "releases", release.id));
    if (isStatic === isDynamic) {
      throw new DomainError(
        "release_metadata_unknown",
        409,
        "This release predates rollback metadata and its runtime can't be determined; redeploy it instead.",
      );
    }
    // Manifest/env schema of legacy releases weren't recorded; keep the app's current ones.
    return {
      ...release,
      runtime_tier: isStatic ? "static" : "serverless",
      db_engine: isStatic ? "none" : app.db_engine,
      manifest_json: app.manifest_json,
      env_schema_json: app.env_schema_json,
    };
  }

  private writeRuntimeConfigBestEffort(app: AppRecord): void {
    try {
      this.writeRuntimeConfig(app);
    } catch (err) {
      console.error(`[store] failed writing runtime config for ${app.id}:`, err);
    }
  }

  /** Effective non-sensitive config (schema defaults + overrides) for the local runtime, read by the IAP. */
  private writeRuntimeConfig(app: AppRecord): void {
    const config: Record<string, string> = {};
    for (const entry of this.getEnvSchemaSummary(app).entries) {
      if (!entry.sensitive && entry.value !== undefined) config[entry.key] = String(entry.value);
    }
    const path = join(this.storageDir, "apps", app.id, "config.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  }

  getEnvSchemaSummary(app: AppRecord) {
    const configMap = parseJsonOr<Record<string, string>>(app.env_config_json, {});
    const keysSet = new Set<string>([...parseJsonOr<string[]>(app.env_keys_set_json, []), ...Object.keys(configMap)]);
    const parsed = parseJsonOr<ParsedEnvSchema | null>(app.env_schema_json, null);

    if (!parsed) {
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
        missing_required: [] as string[],
      };
    }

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
        value: !entry.sensitive ? (configMap[entry.key] ?? entry.defaultValue) : undefined,
      };
    });

    return {
      has_schema: true,
      entries,
      missing_required: entries.filter((e) => e.required && !e.is_set).map((e) => e.key),
    };
  }

  async setNonSensitiveConfig(
    app: AppRecord,
    actor: UserRecord,
    actorType: "human" | "agent",
    vars: Record<string, string>,
  ): Promise<{ readonly updatedKeys: readonly string[] }> {
    await this.ready;
    const parsed = parseJsonOr<ParsedEnvSchema | null>(app.env_schema_json, null);
    const schemaByKey = new Map(parsed?.entries.map((e) => [e.key, e]) ?? []);

    const blockedSensitive: string[] = [];
    for (const key of Object.keys(vars)) {
      const decl = schemaByKey.get(key);
      const isSensitive = decl ? decl.sensitive : (parsed?.defaultSensitive ?? true);
      if (isSensitive) blockedSensitive.push(key);
    }

    if (blockedSensitive.length > 0) {
      throw new DomainError(
        "sensitive_keys_require_human_channel",
        403,
        `Refused to accept @sensitive variables (${blockedSensitive.join(", ")}) over config API. Humans must set secrets directly via \`easier env set\` or the Dashboard.`,
        { blocked_keys: blockedSensitive },
      );
    }

    const configMap = parseJsonOr<Record<string, string>>(app.env_config_json, {});
    for (const [k, v] of Object.entries(vars)) configMap[k] = String(v);
    const keysSet = new Set<string>([...parseJsonOr<string[]>(app.env_keys_set_json, []), ...Object.keys(vars)]);

    await this.db.run(
      "UPDATE apps SET env_config_json = ?, env_keys_set_json = ? WHERE id = ?",
      JSON.stringify(configMap),
      JSON.stringify([...keysSet]),
      app.id,
    );
    this.writeRuntimeConfigBestEffort((await this.getAppById(app.id))!);

    const updatedKeys = Object.keys(vars);
    await this.recordAudit(
      app.id,
      actor.email,
      actorType,
      "app.config.updated",
      `Updated non-sensitive config keys: ${updatedKeys.join(", ")}`,
      { keys: updatedKeys },
    );
    return { updatedKeys };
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
    await this.ready;
    const app = await this.getAppById(appId);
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
    await this.recordAudit(appId, actor.email, actorType, "app.share.updated", "Updated sharing settings", {
      visibility: patch.visibility,
      grant: patch.upsertGrant,
      removed: patch.removeEmail,
    });
    return (await this.getAppById(appId))!;
  }

  async setAppState(appId: string, state: AppState, actorEmail = "system", actorType = "admin"): Promise<AppRecord> {
    await this.ready;
    await this.db.run("UPDATE apps SET state = ?, acl_epoch = acl_epoch + 1 WHERE id = ?", state, appId);
    await this.recordAudit(appId, actorEmail, actorType, "app.state.changed", `App state changed to ${state}`, { state });
    return (await this.getAppById(appId))!;
  }

  async deleteApp(appId: string, actor: UserRecord): Promise<AppRecord | null> {
    await this.ready;
    const app = await this.getAppById(appId);
    if (!app) return null;
    await this.db.run("UPDATE apps SET state = 'deleted', acl_epoch = acl_epoch + 1 WHERE id = ?", appId);
    await this.recordAudit(appId, actor.email, "human", "app.deleted", `Deleted app ${app.slug}`);
    return this.getAppById(appId);
  }

  async createAccessRequest(app: AppRecord, requester: UserRecord): Promise<ApprovalRecord> {
    await this.ready;
    const existing = await this.db.get<ApprovalRecord>(
      "SELECT * FROM approval_requests WHERE app_id = ? AND requested_by = ? AND action_kind = 'access_request' AND status = 'pending'",
      app.id,
      requester.id,
    );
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

    await this.db.run(
      `INSERT INTO approval_requests (id, app_id, app_slug, requested_by, requested_by_email, actor_type, action_kind, payload_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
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
    await this.recordAudit(
      app.id,
      requester.email,
      "human",
      "approval.requested",
      `${requester.email} requested access to ${app.slug}`,
      { approval_id: id },
    );
    return record;
  }

  async createShareWidenApproval(
    app: AppRecord,
    requester: UserRecord,
    targetVisibility: Visibility,
    grant?: { readonly email: string; readonly role: "user" | "editor" },
  ): Promise<ApprovalRecord> {
    await this.ready;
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
      payload_json: JSON.stringify({ current_visibility: app.visibility, target_visibility: targetVisibility, grant }),
      status: "pending",
      expires_at: expiresAt,
      created_at: now,
    };

    await this.db.run(
      `INSERT INTO approval_requests (id, app_id, app_slug, requested_by, requested_by_email, actor_type, action_kind, payload_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'agent', 'share_widen', ?, 'pending', ?, ?)`,
      record.id,
      record.app_id,
      record.app_slug,
      record.requested_by,
      record.requested_by_email,
      record.payload_json,
      expiresAt,
      now,
    );
    await this.recordAudit(
      app.id,
      requester.email,
      "agent",
      "approval.requested",
      `Agent requested widening ${app.slug} visibility to '${targetVisibility}' (requires human approval)`,
      { approval_id: id, target_visibility: targetVisibility },
    );
    return record;
  }

  async listPendingApprovalsForOwner(owner: UserRecord): Promise<readonly ApprovalRecord[]> {
    await this.ready;
    return this.db.all<ApprovalRecord>(
      `SELECT ar.* FROM approval_requests ar
       JOIN apps a ON a.id = ar.app_id
       WHERE a.owner_user_id = ? AND ar.status = 'pending'
       ORDER BY ar.created_at DESC`,
      owner.id,
    );
  }

  async decideApproval(
    approvalId: string,
    decider: UserRecord,
    decision: "approved" | "denied",
    grantRole: "user" | "editor" = "user",
  ): Promise<{ readonly approval: ApprovalRecord; readonly updatedApp: AppRecord | null }> {
    await this.ready;
    const req = await this.db.get<ApprovalRecord>("SELECT * FROM approval_requests WHERE id = ?", approvalId);
    if (!req) throw new DomainError("approval_not_found", 404, "Approval request not found");

    const app = await this.getAppById(req.app_id);
    if (!app || !(await this.canEdit(app, decider))) {
      throw new DomainError("forbidden", 403);
    }
    if (req.status !== "pending") throw new DomainError("approval_already_decided", 409, "Approval request already decided");

    if (req.expires_at && Date.parse(req.expires_at) < Date.now()) {
      await this.db.run("UPDATE approval_requests SET status = 'expired' WHERE id = ? AND status = 'pending'", approvalId);
      throw new DomainError("approval_expired", 410, "Approval request has expired");
    }

    const payload = parseJsonOr<{
      target_visibility?: Visibility;
      grant?: { email: string; role: "user" | "editor" };
    }>(req.payload_json, {});

    // Conditional update: only one concurrent decision can win.
    const decided = await this.db.run(
      "UPDATE approval_requests SET status = ?, decided_by = ? WHERE id = ? AND status = 'pending'",
      decision,
      decider.id,
      approvalId,
    );
    if (decided.changes !== 1) throw new DomainError("approval_already_decided", 409, "Approval request already decided");

    let updatedApp: AppRecord | null = null;
    if (decision === "approved") {
      if (req.action_kind === "access_request") {
        updatedApp = await this.updateSharing(
          app.id,
          decider,
          { upsertGrant: { email: req.requested_by_email, role: grantRole } },
          "human",
        );
      } else if (req.action_kind === "share_widen") {
        updatedApp = await this.updateSharing(
          app.id,
          decider,
          { visibility: payload.target_visibility, upsertGrant: payload.grant },
          "human",
        );
      }
    }

    await this.recordAudit(
      app.id,
      decider.email,
      "human",
      `approval.${decision}`,
      `Human ${decision} ${req.action_kind} (${approvalId})`,
      { approval_id: approvalId, action_kind: req.action_kind },
    );

    const updatedApproval = (await this.db.get<ApprovalRecord>(
      "SELECT * FROM approval_requests WHERE id = ?",
      approvalId,
    ))!;

    return { approval: updatedApproval, updatedApp };
  }

  async renameApp(appId: string, newSlugRaw: string, actor: UserRecord): Promise<AppRecord> {
    await this.ready;
    const newSlug = slugify(newSlugRaw);
    const existing = await this.getAppBySlug(newSlug);
    if (existing && existing.id !== appId) {
      throw new DomainError("slug_in_use", 409, `Slug '${newSlug}' is already in use`);
    }
    const hostname = `${newSlug}.${this.appDomain}`;
    await this.db.run(
      "UPDATE apps SET slug = ?, hostname = ?, acl_epoch = acl_epoch + 1 WHERE id = ?",
      newSlug,
      hostname,
      appId,
    );
    await this.recordAudit(appId, actor.email, "human", "app.renamed", `Renamed app to ${newSlug} (${hostname})`);
    return (await this.getAppById(appId))!;
  }

  async setAppGitRepo(appId: string, repoUrl: string): Promise<void> {
    await this.ready;
    await this.db.run("UPDATE apps SET git_repo_url = ? WHERE id = ?", repoUrl.trim().replace(/\.git$/, ""), appId);
  }

  async findAppsByGitRepo(repoUrl: string): Promise<readonly AppRecord[]> {
    await this.ready;
    const normalized = repoUrl.trim().replace(/\.git$/, "").replace(/\/$/, "");
    const rows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM apps WHERE state != 'deleted' AND git_repo_url = ?",
      normalized,
    );
    return rows.map((r) => this.mapAppRow(r));
  }

  async copyAclToPreviewApp(sourceAppId: string, previewAppId: string): Promise<void> {
    await this.ready;
    const src = await this.getAppById(sourceAppId);
    if (!src) return;
    await this.db.run("UPDATE apps SET visibility = ?, acl_epoch = acl_epoch + 1 WHERE id = ?", src.visibility, previewAppId);
    const grants = await this.getGrants(sourceAppId);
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

  appManifest(app: AppRecord): Partial<EasierManifest> {
    return parseJsonOr<Partial<EasierManifest>>(app.manifest_json, {});
  }

  buildRouteRecord(app: AppRecord): IapRouteRecord {
    const manifest = this.appManifest(app);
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
      lambda_arn: app.lambda_arn || undefined,
      webhooks: manifest.webhooks ?? [],
      crons: manifest.crons ?? [],
    };
  }

  async buildAclRecord(app: AppRecord): Promise<IapAclRecord> {
    return {
      app_id: app.id,
      visibility: app.visibility,
      org_domain: app.org_domain,
      acl_epoch: app.acl_epoch,
      grants: [...(await this.getGrants(app.id))],
    };
  }

  async listConnectors(ownerUserId?: string): Promise<readonly ConnectorRecord[]> {
    await this.ready;
    const rows = ownerUserId
      ? await this.db.all<Record<string, unknown>>(
          "SELECT * FROM connectors WHERE owner_user_id = ? ORDER BY name ASC",
          ownerUserId,
        )
      : await this.db.all<Record<string, unknown>>("SELECT * FROM connectors ORDER BY name ASC");
    return rows.map((r) => this.mapConnectorRow(r));
  }

  private mapConnectorRow(r: Record<string, unknown>): ConnectorRecord {
    return {
      name: String(r["name"]),
      owner_user_id: String(r["owner_user_id"] ?? ""),
      env_id: String(r["env_id"] ?? "local"),
      kind: "http-proxy",
      target_base_url: String(r["target_base_url"]),
      allowed_methods: parseJsonOr<string[]>(String(r["allowed_methods_json"] ?? ""), ["GET"]),
      allowed_path_prefixes: parseJsonOr<string[]>(String(r["allowed_path_prefixes_json"] ?? ""), ["/"]),
      auth_header_name: String(r["auth_header_name"] ?? "Authorization"),
      auth_header_prefix: String(r["auth_header_prefix"] ?? "Bearer "),
      docs: String(r["docs"] ?? ""),
      revoked: Boolean(Number(r["revoked"])),
      created_at: String(r["created_at"]),
    };
  }

  async upsertConnector(input: {
    readonly name: string;
    readonly owner_user_id: string;
    readonly env_id?: string;
    readonly target_base_url: string;
    readonly allowed_methods?: readonly string[];
    readonly allowed_path_prefixes?: readonly string[];
    readonly auth_header_name?: string;
    readonly auth_header_prefix?: string;
    readonly docs?: string;
    readonly secret_value?: string;
  }): Promise<ConnectorRecord> {
    await this.ready;
    const name = slugify(input.name);
    const existingRow = await this.getConnector(name);
    if (existingRow && existingRow.owner_user_id !== input.owner_user_id) {
      throw new DomainError("forbidden_connector_owner", 403);
    }
    if (existingRow && existingRow.target_base_url !== input.target_base_url) {
      throw new DomainError("connector_target_immutable", 409, "A connector's target URL cannot be changed; create a new connector instead.");
    }
    const envId = input.env_id ?? existingRow?.env_id ?? this.defaultEnvId;
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO connectors (name, owner_user_id, env_id, kind, target_base_url, allowed_methods_json, allowed_path_prefixes_json, auth_header_name, auth_header_prefix, docs, revoked, created_at)
       VALUES (?, ?, ?, 'http-proxy', ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (name) DO UPDATE SET
         allowed_methods_json = excluded.allowed_methods_json,
         allowed_path_prefixes_json = excluded.allowed_path_prefixes_json,
         auth_header_name = excluded.auth_header_name,
         auth_header_prefix = excluded.auth_header_prefix,
         docs = excluded.docs`,
      name,
      input.owner_user_id,
      envId,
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

    return (await this.getConnector(name))!;
  }

  async getConnector(name: string): Promise<ConnectorRecord | null> {
    await this.ready;
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM connectors WHERE name = ?", name);
    return row ? this.mapConnectorRow(row) : null;
  }

  async setConnectorRevoked(name: string, revoked: boolean, actorUserId: string): Promise<ConnectorRecord | null> {
    await this.ready;
    const cleaned = slugify(name);
    const existing = await this.getConnector(cleaned);
    if (!existing) return null;
    if (existing.owner_user_id !== actorUserId) {
      throw new DomainError("forbidden_connector_owner", 403);
    }
    await this.db.run("UPDATE connectors SET revoked = ? WHERE name = ?", revoked ? 1 : 0, cleaned);
    return this.getConnector(cleaned);
  }

  async listIntegrationRequests() {
    await this.ready;
    return this.db.all<{
      id: string;
      requested_by_email: string;
      name: string;
      category: string;
      notes: string;
      votes: number;
      created_at: string;
    }>("SELECT * FROM integration_requests ORDER BY votes DESC, created_at DESC LIMIT 50");
  }

  async createIntegrationRequest(email: string, name: string, category = "connector", notes = "") {
    await this.ready;
    const id = makeId("ireq");
    const now = new Date().toISOString();
    await this.db.run(
      "INSERT INTO integration_requests (id, requested_by_email, name, category, notes, votes, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      id,
      email,
      name.trim(),
      category,
      notes.trim(),
      now,
    );
    return { id, requested_by_email: email, name: name.trim(), category, notes: notes.trim(), votes: 1, created_at: now };
  }

  async listEnvironments(ownerUserId: string) {
    await this.ready;
    return this.db.all<{
      id: string;
      owner_user_id: string;
      slug: string;
      ownership: string;
      aws_account_id: string;
      aws_region: string;
      role_arn: string;
      external_id: string;
      data_bucket: string;
      app_domain: string;
      default_runtime: string;
      status: string;
      last_verified_at: string | null;
      created_at: string;
    }>("SELECT * FROM environments WHERE owner_user_id = ? ORDER BY created_at DESC", ownerUserId);
  }

  async getEnvironmentById(id: string) {
    await this.ready;
    return this.db.get<{
      id: string;
      owner_user_id: string;
      slug: string;
      ownership: string;
      aws_account_id: string;
      aws_region: string;
      role_arn: string;
      external_id: string;
      data_bucket: string;
      app_domain: string;
      default_runtime: string;
      status: string;
      last_verified_at: string | null;
      created_at: string;
    }>("SELECT * FROM environments WHERE id = ?", id);
  }

  async createByocEnvironment(
    ownerUserId: string,
    input: { readonly slug: string; readonly aws_region: string; readonly app_domain: string; readonly default_runtime: string },
  ) {
    await this.ready;
    const id = makeId("env");
    const slug = slugify(input.slug);
    const externalId = `ext_${randomBytes(24).toString("hex")}`;
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO environments (id, owner_user_id, slug, ownership, aws_region, external_id, app_domain, default_runtime, status, created_at)
       VALUES (?, ?, ?, 'byoc', ?, ?, ?, ?, 'pending_bootstrap', ?)`,
      id,
      ownerUserId,
      slug,
      input.aws_region,
      externalId,
      input.app_domain.trim(),
      input.default_runtime === "container" ? "container" : "auto",
      now,
    );
    return (await this.getEnvironmentById(id))!;
  }

  async markEnvironmentVerified(
    id: string,
    details: { readonly role_arn: string; readonly data_bucket: string; readonly aws_account_id: string },
  ) {
    await this.ready;
    const now = new Date().toISOString();
    await this.db.run(
      `UPDATE environments
       SET role_arn = ?, data_bucket = ?, aws_account_id = ?, status = 'healthy', last_verified_at = ?
       WHERE id = ?`,
      details.role_arn,
      details.data_bucket,
      details.aws_account_id,
      now,
      id,
    );
    return (await this.getEnvironmentById(id))!;
  }

  async deleteEnvironment(id: string, ownerUserId: string) {
    await this.ready;
    await this.db.run("DELETE FROM environments WHERE id = ? AND owner_user_id = ?", id, ownerUserId);
  }

  async buildIapSnapshot(envId: string): Promise<IapSnapshot & { readonly connectors: readonly ConnectorRecord[] }> {
    await this.ready;
    const allApps = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM apps WHERE state != 'deleted' AND env_id = ?",
      envId,
    );
    const routes: IapRouteRecord[] = [];
    const acls: IapAclRecord[] = [];
    for (const raw of allApps) {
      const app = this.mapAppRow(raw);
      routes.push(this.buildRouteRecord(app));
      acls.push(await this.buildAclRecord(app));
    }

    const users = await this.db.all<{ id: string; session_ver: number | string }>(
      "SELECT id, session_ver FROM users WHERE session_ver > 1",
    );
    const revoked: Record<string, number> = {};
    for (const u of users) {
      revoked[u.id] = Number(u.session_ver);
    }

    const envConnectors = (
      await this.db.all<Record<string, unknown>>("SELECT * FROM connectors WHERE env_id = ? ORDER BY name ASC", envId)
    ).map((r) => this.mapConnectorRow(r));

    return {
      env_id: envId,
      routes,
      acls,
      connectors: envConnectors,
      revoked_users: revoked,
    };
  }
}
