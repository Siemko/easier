import type { DbAdapter } from "./adapter.ts";
import { migrateTokens } from "./migrate-tokens.ts";

async function columnExists(db: DbAdapter, table: string, col: string): Promise<boolean> {
  if (db.kind === "postgres") {
    const row = await db.get(
      "SELECT 1 AS x FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?",
      table,
      col,
    );
    return row !== null;
  }
  const cols = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  return cols.some((c) => c.name === col);
}

export async function ensureColumn(db: DbAdapter, table: string, col: string, ddl: string): Promise<boolean> {
  if (db.kind === "postgres") {
    const existing = await db.get(
      "SELECT 1 AS x FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?",
      table,
      col,
    );
    await db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${ddl}`);
    return existing === null;
  }
  const cols = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === col)) {
    try {
      await db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
      return true;
    } catch (err) {
      // Another process starting on the same file added it since the check (SQLite has no ADD COLUMN IF NOT EXISTS).
      if (!/duplicate column name/i.test(String((err as Error)?.message))) throw err;
    }
  }
  return false;
}

/** The channel every insert into the outbox notifies (sse.ts listens on it). */
export const OUTBOX_CHANNEL = "iap_events";

/**
 * Postgres: every statement inserting into `iap_events` sends a `NOTIFY iap_events` in its own transaction, so it is
 * delivered when (and only if) the insert commits, whichever code path or process wrote it. The payload is empty (the
 * listeners read new rows from the table) and Postgres folds a transaction's identical notifications into one.
 * The whole migration run is serialized (`migrate`); this step's own lock also serializes it against tasks of versions
 * from before that (during a rolling deploy). Both locks are taken on the same connection, so they can't deadlock.
 */
async function ensureOutboxNotify(db: DbAdapter): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.get("SELECT pg_advisory_xact_lock(hashtext('easier.migrate.iap_events_notify'))");
    await tx.run(
      `CREATE OR REPLACE FUNCTION iap_events_notify() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN PERFORM pg_notify('${OUTBOX_CHANNEL}', ''); RETURN NULL; END $$`,
    );
    const exists = await tx.get(
      "SELECT 1 AS present FROM pg_trigger WHERE tgname = 'iap_events_notify' AND tgrelid = 'iap_events'::regclass",
    );
    if (!exists) {
      await tx.run(
        `CREATE TRIGGER iap_events_notify AFTER INSERT ON iap_events
         FOR EACH STATEMENT EXECUTE FUNCTION iap_events_notify()`,
      );
    }
  });
}

/** The session advisory lock serializing migration runs across control-plane tasks and ops scripts (Postgres). */
const MIGRATION_LOCK = "easier.migrate";

/**
 * Brings the schema up to date. Every step is idempotent, but on Postgres concurrent DDL isn't atomic even with IF NOT
 * EXISTS (two tasks creating a table at once: one fails on `pg_type_typname_nsp_index`), so the whole run holds a
 * session advisory lock on one connection: a task starting meanwhile waits, then finds every step done.
 */
export async function migrate(db: DbAdapter, options: { readonly defaultEnvId: string }): Promise<void> {
  if (db.exclusive) {
    await db.exclusive(MIGRATION_LOCK, (conn) => migrateSchema(conn, options));
    return;
  }
  await migrateSchema(db, options);
}

async function migrateSchema(db: DbAdapter, options: { readonly defaultEnvId: string }): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      org_domain TEXT NOT NULL,
      session_ver BIGINT NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      actor_type TEXT NOT NULL DEFAULT 'human',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_codes (
      code_hash TEXT PRIMARY KEY,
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

  // Outbox of IAP sync events, polled by every control-plane process (see sse.ts).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS iap_events (
      seq ${db.kind === "postgres" ? "BIGSERIAL PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT"},
      env_id TEXT NOT NULL,
      event_json TEXT NOT NULL,
      created_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS iap_events_created_at_idx ON iap_events (created_at);
  `);
  if (db.kind === "postgres") await ensureOutboxNotify(db);

  // Service-account fencing: generation high-water mark survives token revocation (Sessions.ensureServiceToken).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS service_accounts (
      email TEXT PRIMARY KEY,
      generation BIGINT NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    )
  `);
  // Container builds of dynamic releases and the Lambda functions serving them (see lambda-runtime.ts).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS release_builds (
      release_id TEXT PRIMARY KEY REFERENCES releases(id) ON DELETE CASCADE,
      app_id TEXT NOT NULL,
      status TEXT NOT NULL,
      build_id TEXT NOT NULL DEFAULT '',
      image_uri TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS release_builds_status_idx ON release_builds (status);
    CREATE INDEX IF NOT EXISTS release_builds_app_idx ON release_builds (app_id);

    CREATE TABLE IF NOT EXISTS lambda_functions (
      app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
      deployed_release_id TEXT NOT NULL DEFAULT '',
      env_gen BIGINT NOT NULL DEFAULT 0,
      synced_env_gen BIGINT NOT NULL DEFAULT 0,
      lease_owner TEXT NOT NULL DEFAULT '',
      lease_until BIGINT NOT NULL DEFAULT 0,
      sync_attempts INTEGER NOT NULL DEFAULT 0,
      retry_at BIGINT NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT ''
    );
  `);

  // The immutable Lambda version serving the release, and the config/secrets generation baked into it.
  await ensureColumn(db, "release_builds", "version_arn", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "release_builds", "version_env_gen", "BIGINT NOT NULL DEFAULT 0");
  // 1 when a newer deploy or a rollback ended the build (not a build failure worth showing).
  await ensureColumn(db, "release_builds", "superseded", "INTEGER NOT NULL DEFAULT 0");
  // Last lines of a failed build's log (redacted, capped), shown to the app's editors.
  await ensureColumn(db, "release_builds", "log_tail", "TEXT NOT NULL DEFAULT ''");
  // Rollouts of a deploying build that hit a concurrent change to the function back off between attempts.
  await ensureColumn(db, "release_builds", "deploy_attempts", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "release_builds", "next_attempt_at", "BIGINT NOT NULL DEFAULT 0");

  // Container apps (SQLite apps on ECS Fargate + EFS, see container-runtime.ts): desired state and progress of each
  // app's ECS service, every task definition revision registered for it, and the per-environment capacity lock row.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS container_services (
      app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
      target_task_def_id TEXT NOT NULL DEFAULT '',
      target_release_id TEXT NOT NULL DEFAULT '',
      target_env_gen BIGINT NOT NULL DEFAULT 0,
      desired_count INTEGER NOT NULL DEFAULT 0,
      op_gen BIGINT NOT NULL DEFAULT 0,
      op_kind TEXT NOT NULL DEFAULT '',
      op_actor_id TEXT NOT NULL DEFAULT '',
      op_actor_type TEXT NOT NULL DEFAULT '',
      op_started_at BIGINT NOT NULL DEFAULT 0,
      restore_reason TEXT NOT NULL DEFAULT '',
      phase TEXT NOT NULL DEFAULT 'idle',
      phase_started_at BIGINT NOT NULL DEFAULT 0,
      task_baseline_at BIGINT NOT NULL DEFAULT 0,
      deployment_attempt INTEGER NOT NULL DEFAULT 0,
      force_new_deployment INTEGER NOT NULL DEFAULT 0,
      next_op_kind TEXT NOT NULL DEFAULT '',
      next_release_id TEXT NOT NULL DEFAULT '',
      next_env_gen BIGINT NOT NULL DEFAULT 0,
      next_task_def_id TEXT NOT NULL DEFAULT '',
      next_actor_id TEXT NOT NULL DEFAULT '',
      next_actor_type TEXT NOT NULL DEFAULT '',
      next_gen BIGINT NOT NULL DEFAULT 0,
      serving_task_def_id TEXT NOT NULL DEFAULT '',
      serving_release_id TEXT NOT NULL DEFAULT '',
      applied_op_gen BIGINT NOT NULL DEFAULT 0,
      env_gen BIGINT NOT NULL DEFAULT 0,
      synced_env_gen BIGINT NOT NULL DEFAULT 0,
      failed_env_gen BIGINT NOT NULL DEFAULT 0,
      access_point_id TEXT NOT NULL DEFAULT '',
      discovery_service_arn TEXT NOT NULL DEFAULT '',
      service_arn TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'stopped',
      restarting_since BIGINT NOT NULL DEFAULT 0,
      capacity_reserved INTEGER NOT NULL DEFAULT 0,
      maintenance_hold INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT NOT NULL DEFAULT '',
      lease_until BIGINT NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at BIGINT NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      diagnostics_json TEXT NOT NULL DEFAULT '',
      log_tail TEXT NOT NULL DEFAULT '',
      updated_at BIGINT NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS container_task_defs (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      release_id TEXT NOT NULL,
      env_gen BIGINT NOT NULL,
      shim_version TEXT NOT NULL,
      token TEXT NOT NULL,
      arn TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS container_task_defs_app_idx ON container_task_defs (app_id);

    CREATE TABLE IF NOT EXISTS runtime_capacity (
      env_id TEXT PRIMARY KEY,
      version BIGINT NOT NULL DEFAULT 0
    );
  `);
  // The ECS deployment the current start forced (failures are attributed to it only), and when the app's capacity slot
  // was last reserved (a fresh reservation is in use even before its build row exists).
  await ensureColumn(db, "container_services", "deployment_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "container_services", "capacity_reserved_at", "BIGINT NOT NULL DEFAULT 0");
  // When the current start's forced UpdateService was about to be sent (written first: a lost response is detectable);
  // whether the previous pass already saw the service drift while starting; consecutive clean checks while idle.
  await ensureColumn(db, "container_services", "start_requested_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "start_drift_seen", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "idle_checks", "INTEGER NOT NULL DEFAULT 0");
  // Rejected forced starts of the current attempt, and when that attempt's 10-minute window began (round trips through
  // stopping after a lost start response or drift don't reset it).
  await ensureColumn(db, "container_services", "start_attempts", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "start_window_at", "BIGINT NOT NULL DEFAULT 0");
  // 1 once the start scaled its deployment (created at desired 0) to 1.
  await ensureColumn(db, "container_services", "start_scaled", "INTEGER NOT NULL DEFAULT 0");
  // Sleep of idle container apps (docs/design/4b-ecs-efs.md §6.4–6.5, see container-sleep.ts). The IAPs that must
  // report before anything sleeps, and each one's latest activity report (one row per app it listed); the sleep
  // decisions the evaluator made in shadow mode and whether a request followed them.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS iap_members (
      task_arn TEXT PRIMARY KEY,
      env_id TEXT NOT NULL,
      registered_at BIGINT NOT NULL,
      last_seq BIGINT NOT NULL DEFAULT 0,
      last_report_at BIGINT NOT NULL DEFAULT 0,
      retired_at BIGINT NOT NULL DEFAULT 0,
      retired_reason TEXT NOT NULL DEFAULT '',
      checked_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS iap_members_env_idx ON iap_members (env_id);

    CREATE TABLE IF NOT EXISTS iap_activity (
      task_arn TEXT NOT NULL,
      app_id TEXT NOT NULL,
      env_id TEXT NOT NULL,
      received_at BIGINT NOT NULL,
      last_request_at BIGINT NOT NULL,
      last_authenticated_request_at BIGINT NOT NULL DEFAULT 0,
      in_flight INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (task_arn, app_id)
    );
    CREATE INDEX IF NOT EXISTS iap_activity_app_idx ON iap_activity (app_id);

    CREATE TABLE IF NOT EXISTS container_sleep_shadow (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      env_id TEXT NOT NULL,
      slept_at BIGINT NOT NULL,
      idle_window_ms BIGINT NOT NULL,
      woke_at BIGINT NOT NULL DEFAULT 0,
      woke_by TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS container_sleep_shadow_app_idx ON container_sleep_shadow (app_id, slept_at);
  `);
  // A `bye` with requests still in flight (the member stays until ECS reports its task STOPPED); reports from a retired
  // member (a live IAP outside the membership); requests by class since the member's previous report, and the first
  // of them; the class of the request that ended a would-be sleep.
  await ensureColumn(db, "iap_members", "bye_at", "BIGINT NOT NULL DEFAULT 0");
  // 0 while ECS couldn't confirm the member is an IAP task (its lookup failed); it blocks sleeps until verified.
  await ensureColumn(db, "iap_members", "verified", "INTEGER NOT NULL DEFAULT 1");
  await ensureColumn(db, "iap_members", "verify_error", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "iap_members", "retired_reports", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "iap_members", "last_retired_report_at", "BIGINT NOT NULL DEFAULT 0");
  for (const col of ["requests_browser", "requests_api", "requests_webhook", "requests_cron", "first_request_at"]) {
    await ensureColumn(db, "iap_activity", col, "BIGINT NOT NULL DEFAULT 0");
  }
  await ensureColumn(db, "iap_activity", "first_request_class", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "container_sleep_shadow", "woke_class", "TEXT NOT NULL DEFAULT ''");
  // The last request (any, and authenticated) the IAPs reported, only ever moving forward; the pending confirmation of
  // a sleep decision; what blocks sleep; since when the app is asleep (in shadow mode: would be); and, after an op
  // started a (would-be) sleeping app, that op's completion (the 10-minute window applies until a request).
  await ensureColumn(db, "container_services", "last_request_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "last_authenticated_request_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "sleep_check_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "sleep_blocked_by", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "container_services", "slept_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "short_idle_since", "BIGINT NOT NULL DEFAULT 0");
  // Sleep and wake (§6.3, §6.6): the failed-wake cooldown (consecutive failed wakes, until when wakes are refused);
  // whether the current wake already retried once (infrastructure failures only); what woke the app (cleared once
  // the start completed, for `app.woke`); whether an anonymous visitor woke it (they hold at most 10 slots); when a
  // refused wake was last audited (at most hourly); and the owner's always-on switch.
  await ensureColumn(db, "container_services", "wake_failures", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "wake_failed_until", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "wake_retried", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "wake_trigger", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "container_services", "woken_anonymously", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "wake_refused_audit_at", "BIGINT NOT NULL DEFAULT 0");
  // The class of the request whose wake started the app (browser, api, webhook, cron), for the sleep log; and the
  // IAP's wake capability (the version of the wake protocol it implements; 0: none, it can't wake a sleeping app).
  await ensureColumn(db, "container_services", "wake_class", "TEXT NOT NULL DEFAULT ''");
  // The sleep mode (shadow or enabled, per owner) the app's sleep bookkeeping was recorded under: a switch starts the
  // decision over (except for a real sleep). '' predates it: shadow.
  await ensureColumn(db, "container_services", "sleep_mode", "TEXT NOT NULL DEFAULT ''");
  // When this start began waiting for older deployments to leave the service before its scale-up, and for a task of
  // another deployment that ECS is replacing after it (both bounded; 0: not waiting).
  await ensureColumn(db, "container_services", "start_gate_since", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "start_stray_since", "BIGINT NOT NULL DEFAULT 0");
  // How long this start window waited at the gate and for strays (the completion log and `app.woke` report them).
  await ensureColumn(db, "container_services", "start_gate_ms", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "container_services", "start_stray_ms", "BIGINT NOT NULL DEFAULT 0");
  // 1 when this start scales the existing deployment (the wake fast path) instead of forcing a new one.
  await ensureColumn(db, "container_services", "start_fast", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "iap_members", "wake_version", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "apps", "always_on", "INTEGER NOT NULL DEFAULT 0");
  // Anonymous wake budgets (§6.6), shared by every control-plane task: one counter per key and hourly window.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS wake_budget (
      key TEXT PRIMARY KEY,
      window_start BIGINT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0
    );
  `);
  // The runtime shim version a build wrapped the app image with (the CP's EASIER_RUNTIME_SHIM_VERSION at the time).
  await ensureColumn(db, "release_builds", "shim_version", "TEXT NOT NULL DEFAULT ''");
  // What the IAP needs for a container app's route: its state and the serving task definition's token.
  await ensureColumn(db, "apps", "container_state", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "apps", "container_token", "TEXT NOT NULL DEFAULT ''");

  // 1 for tokens provisioned from configuration (service accounts), see Sessions.ensureServiceToken.
  await ensureColumn(db, "tokens", "service", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "tokens", "service_generation", "BIGINT NOT NULL DEFAULT 0");
  // Tokens and auth codes hashed at rest, with a kind, an expiry and the session version they belong to.
  await migrateTokens(db);
  // Per-environment data-plane tokens (the IAPs' credentials, see store/dataplane-tokens.ts): hashed, at most two
  // active per environment (current and next, for rotation without downtime).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS dataplane_tokens (
      token_hash TEXT PRIMARY KEY,
      token_prefix TEXT NOT NULL,
      env_id TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      last_used_at BIGINT NOT NULL DEFAULT 0,
      revoked_at BIGINT NOT NULL DEFAULT 0,
      revoked_by TEXT NOT NULL DEFAULT '',
      revoke_reason TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS dataplane_tokens_env_idx ON dataplane_tokens (env_id);

    CREATE TABLE IF NOT EXISTS dataplane_token_locks (
      env_id TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      locked_until BIGINT NOT NULL
    );
  `);
  // Issue order within the environment (1, 2, …; assigned under its lifecycle lock): "newest" never depends on the
  // clock or the random prefix. Rows from before it are numbered in their old (created_at, prefix) order.
  await ensureColumn(db, "dataplane_tokens", "issue_seq", "BIGINT NOT NULL DEFAULT 0");
  await db.run(
    `UPDATE dataplane_tokens SET issue_seq = (
       SELECT COUNT(*) FROM dataplane_tokens t
       WHERE t.env_id = dataplane_tokens.env_id
         AND (t.created_at < dataplane_tokens.created_at
              OR (t.created_at = dataplane_tokens.created_at AND t.token_prefix <= dataplane_tokens.token_prefix)))
     WHERE env_id IN (SELECT env_id FROM dataplane_tokens WHERE issue_seq = 0)`,
  );
  await db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS dataplane_tokens_env_seq_uq ON dataplane_tokens (env_id, issue_seq)",
  );
  await ensureColumn(db, "apps", "env_schema_json", "TEXT");
  await ensureColumn(db, "apps", "env_config_json", "TEXT NOT NULL DEFAULT '{}'");
  await ensureColumn(db, "apps", "env_keys_set_json", "TEXT NOT NULL DEFAULT '[]'");
  await ensureColumn(db, "apps", "manifest_json", "TEXT NOT NULL DEFAULT '{}'");
  await ensureColumn(db, "apps", "git_repo_url", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "apps", "lambda_arn", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "apps", "env_id", "TEXT NOT NULL DEFAULT 'local'");
  await ensureColumn(db, "apps", "release_seq", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "connectors", "owner_user_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "connectors", "env_id", "TEXT NOT NULL DEFAULT 'local'");
  await ensureColumn(db, "releases", "actor_type", "TEXT NOT NULL DEFAULT 'human'");
  await ensureColumn(db, "releases", "runtime_tier", "TEXT");
  await ensureColumn(db, "releases", "db_engine", "TEXT");
  await ensureColumn(db, "releases", "manifest_json", "TEXT");
  await ensureColumn(db, "releases", "env_schema_json", "TEXT");
  await ensureColumn(db, "releases", "activated_at", "TEXT");
  await ensureColumn(db, "approval_requests", "expires_at", "TEXT");

  // Before staged publishing, every release row was activated on creation.
  await db.run("UPDATE releases SET activated_at = created_at WHERE activated_at IS NULL AND runtime_tier IS NULL");
  await db.run(
    "UPDATE releases SET activated_at = created_at WHERE activated_at IS NULL AND id IN (SELECT active_release_id FROM apps)",
  );
  // Active releases predating per-release metadata inherit it from their app.
  await db.run(
    `UPDATE releases SET
       runtime_tier = (SELECT a.runtime_tier FROM apps a WHERE a.active_release_id = releases.id),
       db_engine = (SELECT a.db_engine FROM apps a WHERE a.active_release_id = releases.id),
       manifest_json = (SELECT a.manifest_json FROM apps a WHERE a.active_release_id = releases.id),
       env_schema_json = (SELECT a.env_schema_json FROM apps a WHERE a.active_release_id = releases.id)
     WHERE runtime_tier IS NULL AND id IN (SELECT active_release_id FROM apps)`,
  );
  // The release counter must never fall behind existing releases.
  await db.run(
    `UPDATE apps SET release_seq = (SELECT MAX(r.seq_num) FROM releases r WHERE r.app_id = apps.id)
     WHERE release_seq < (SELECT COALESCE(MAX(r.seq_num), 0) FROM releases r WHERE r.app_id = apps.id)`,
  );
  try {
    await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS releases_app_seq_uq ON releases (app_id, seq_num)");
  } catch (err) {
    console.warn("[store] could not create unique (app_id, seq_num) index:", err);
  }

  // Pull-request previews (routes/github-webhook.ts): which app is the preview of a parent app for one pull request of
  // one repository (GitHub's immutable repository id), and the PR's closed tombstone. Every change to a PR's preview
  // locks its row first, so a close and a queued create or deploy can't interleave.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS pr_previews (
      parent_app_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      pr_number BIGINT NOT NULL,
      preview_app_id TEXT NOT NULL DEFAULT '',
      closed_at BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (parent_app_id, repo, pr_number)
    );
    CREATE INDEX IF NOT EXISTS pr_previews_preview_idx ON pr_previews (preview_app_id);
  `);
  // The PR's event order: a generation bumped by every applied webhook event, the GitHub `updated_at` (ms) of the last
  // one (a late webhook never undoes a newer event), and whether the PR's close deleted the preview (a reopen
  // restores it; a preview its owner deleted stays deleted).
  await ensureColumn(db, "pr_previews", "generation", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "pr_previews", "event_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "pr_previews", "deleted_by_close", "INTEGER NOT NULL DEFAULT 0");
  // Whether the preview's grants were synced with its parent's at least once (a full sync, issue #22): previews made
  // before that are reconciled once (PrPreviews.reconcileGrants).
  await ensureColumn(db, "pr_previews", "grants_synced", "INTEGER NOT NULL DEFAULT 0");

  // Each environment's app domain (apps are <slug>.<app_domain>): seeded once, then changed only by
  // scripts/ops/app-domain.ts (docs/operations/app-domain.md). A route's version is bumped whenever the app's hostname
  // changes, so IAPs can drop a route event built before that (from 1: IAPs treat a missing version as unversioned).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS app_domains (
      env_id TEXT PRIMARY KEY,
      app_domain TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    );
  `);
  await ensureColumn(db, "apps", "route_version", "BIGINT NOT NULL DEFAULT 1");
  // When the app was deleted (ms; 0: before this was recorded): snapshots carry tombstones of recent deletes only.
  await ensureColumn(db, "apps", "deleted_at", "BIGINT NOT NULL DEFAULT 0");
  // Apps deleted before deleted_at was recorded: the time of their latest `app.deleted` audit event, so one deleted
  // just before the upgrade keeps its tombstone. Only rows still at 0 (idempotent; ones without the event stay 0).
  const undated = await db.all<{ id: string; at: string | null }>(
    `SELECT a.id,
       (SELECT MAX(e.created_at) FROM audit_events e WHERE e.app_id = a.id AND e.event_type = 'app.deleted') AS at
     FROM apps a WHERE a.state = 'deleted' AND a.deleted_at = 0`,
  );
  for (const row of undated) {
    const at = row.at ? Date.parse(row.at) : Number.NaN;
    if (Number.isFinite(at) && at > 0) {
      await db.run("UPDATE apps SET deleted_at = ? WHERE id = ? AND deleted_at = 0", at, row.id);
    }
  }

  // Cost allocation tags on apps' existing AWS resources (cost-tagger.ts): what was last tagged (tags and targets),
  // the retry backoff after a failure, and which control-plane task holds the app until when.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS cost_tags (
      app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
      signature TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at BIGINT NOT NULL DEFAULT 0,
      claimed_until BIGINT NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      tagged_at BIGINT NOT NULL DEFAULT 0
    );
  `);

  // Activation funnel (funnel.ts, docs/operations/funnel.md): how a deploy came in (dashboard, cli, agent; '' when
  // unrecorded), when a user was first active in the day-7 window after signing up (0: not yet), each app's first
  // visit by someone other than its owner (from the IAPs' activity reports; one row per app, whoever wins), and each
  // weekly report's delivery: '' (due), 'sending' (claimed by `claimed_by`), 'sent', 'retry' (refused: again after
  // `claimed_until`) or 'uncertain' (it may have gone; never sent again automatically).
  await ensureColumn(db, "releases", "channel", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "users", "active_d7_at", "BIGINT NOT NULL DEFAULT 0");
  await db.exec(`
    CREATE INDEX IF NOT EXISTS audit_events_type_idx ON audit_events (event_type, created_at);

    CREATE TABLE IF NOT EXISTS app_first_visits (
      app_id TEXT PRIMARY KEY,
      at BIGINT NOT NULL,
      kind TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduled_reports (
      kind TEXT NOT NULL,
      period TEXT NOT NULL,
      claimed_until BIGINT NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      sent_at BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, period)
    );
  `);
  await ensureColumn(db, "scheduled_reports", "state", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "scheduled_reports", "claimed_by", "TEXT NOT NULL DEFAULT ''");
  // Weeks sent before delivery states existed (sent_at set, state empty) are sent: never again (idempotent).
  await db.run("UPDATE scheduled_reports SET state = 'sent' WHERE sent_at > 0 AND state = ''");

  // Per-account quotas (plans.ts, store/quotas.ts): the account's plan, an operator's overrides of single limits, and
  // a counter bumped to lock the account's row while a quota check and what it allows commit together. Each release's
  // size (-1: from before it was recorded, until scripts/ops/releases.ts --backfill-bytes), and when a build's image was
  // ready (the end of its build minutes).
  await ensureColumn(db, "users", "plan", "TEXT NOT NULL DEFAULT 'free'");
  await ensureColumn(db, "users", "quota_overrides_json", "TEXT NOT NULL DEFAULT '{}'");
  await ensureColumn(db, "users", "quota_seq", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "releases", "bytes", "BIGINT NOT NULL DEFAULT -1");
  await ensureColumn(db, "release_builds", "built_at", "TEXT");
  // A static site's build (its release is `static`): where its output archive goes in the bucket ('' for server builds).
  await ensureColumn(db, "release_builds", "output_key", "TEXT NOT NULL DEFAULT ''");
  // 1 while CodeBuild accepted a static build that couldn't be tracked (and stopping it failed): it may still be running,
  // so its minutes stay reserved and it counts against the owner's builds until the reconcile loop sees it end.
  await ensureColumn(db, "release_builds", "may_still_run", "INTEGER NOT NULL DEFAULT 0");
  // Release pruning (release-pruning.ts): when a release stopped being kept (no rollback to it), and when its artifacts
  // were removed (from then on it no longer counts as storage).
  await ensureColumn(db, "releases", "pruned_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "releases", "artifacts_removed_at", "BIGINT NOT NULL DEFAULT 0");
  // The release's upload to the bucket: '' (none), 'uploading' (files may still be arriving: its cleanup waits),
  // 'settled' (it finished) or 'failed' (it failed or hit its deadline).
  await ensureColumn(db, "releases", "upload", "TEXT NOT NULL DEFAULT ''");
  // When a pass found the removed release's prefix still empty after its upload window (a late write would show up
  // there and be removed again); 0: not checked yet.
  await ensureColumn(db, "releases", "artifacts_verified_at", "BIGINT NOT NULL DEFAULT 0");

  // Public sharing guardrails, account suspension, operator quarantine, deploy-time scan flags & abuse reports (issue #4).
  // Accounts predating the approval column are approved once; accounts created afterwards start at 0. A "pending" marker
  // is written before the column is added and removed with the approval in one transaction: a run stopping in between
  // retries the approval, and a database that already had the column (approvals since then, revocations) is left alone.
  await db.exec("CREATE TABLE IF NOT EXISTS migration_markers (name TEXT PRIMARY KEY, done_at BIGINT NOT NULL)");
  const approvalPending = "public_sharing_existing_approval_pending";
  if (!(await columnExists(db, "users", "public_sharing_approved_at"))) {
    await db.run("INSERT INTO migration_markers (name, done_at) VALUES (?, 0) ON CONFLICT (name) DO NOTHING", approvalPending);
  }
  await ensureColumn(db, "users", "public_sharing_approved_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "users", "public_sharing_approved_by", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "users", "public_sharing_requested_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "users", "public_sharing_request_note", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "users", "suspended_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "users", "suspended_by", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "users", "suspended_reason", "TEXT NOT NULL DEFAULT ''");
  await db.transaction(async (tx) => {
    if (!(await tx.get("SELECT 1 AS x FROM migration_markers WHERE name = ?", approvalPending))) return;
    await tx.run(
      "UPDATE users SET public_sharing_approved_at = ?, public_sharing_approved_by = 'migration:existing' WHERE public_sharing_approved_at = 0",
      Date.now(),
    );
    await tx.run("DELETE FROM migration_markers WHERE name = ?", approvalPending);
  });

  await ensureColumn(db, "apps", "operator_quarantined", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "apps", "quarantine_reason", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "apps", "content_flagged_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "apps", "content_flag_summary", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "apps", "content_cleared_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "apps", "content_cleared_by", "TEXT NOT NULL DEFAULT ''");
  // What the flag is for and what an operator's clearance covers: the findings without file paths (`scanFingerprint`).
  await ensureColumn(db, "apps", "content_flag_fingerprint", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "apps", "content_cleared_fingerprint", "TEXT NOT NULL DEFAULT ''");
  // The deploy-time scan's findings on this release ('' when clean): its activation, and a rollback to it, follow them.
  await ensureColumn(db, "releases", "content_flag_summary", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "releases", "content_flag_fingerprint", "TEXT NOT NULL DEFAULT ''");

  await db.exec(`
    CREATE TABLE IF NOT EXISTS abuse_reports (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL DEFAULT '',
      app_slug TEXT NOT NULL DEFAULT '',
      app_hostname TEXT NOT NULL DEFAULT '',
      owner_user_id TEXT NOT NULL DEFAULT '',
      owner_email TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'user',
      reason TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      page_path TEXT NOT NULL DEFAULT '',
      reporter_email TEXT NOT NULL DEFAULT '',
      reporter_ip_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      resolved_by TEXT NOT NULL DEFAULT '',
      resolved_note TEXT NOT NULL DEFAULT '',
      resolved_at BIGINT NOT NULL DEFAULT 0,
      notified_at BIGINT NOT NULL DEFAULT 0,
      notify_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS abuse_reports_status_idx ON abuse_reports (status, created_at);
    CREATE INDEX IF NOT EXISTS abuse_reports_app_idx ON abuse_reports (app_id, created_at);
    CREATE INDEX IF NOT EXISTS abuse_reports_ip_idx ON abuse_reports (reporter_ip_hash, created_at);
  `);

  // Google sign-in (issue #10; docs/operations/google-sign-in.md). `user_identities`: the Google account (its immutable
  // `sub`) linked to a user, with the email and Workspace domain (`hd`) it last signed in with. `oauth_flows`: a sign-in
  // in progress, found by the hash of the handle in the browser's short-lived flow cookie; single use, 10 minutes.
  // `iap_state` (also on magic links): the IAP's per-sign-in state, echoed to the app's callback (binds the callback
  // to the browser that started the sign-in).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS user_identities (
      provider TEXT NOT NULL,
      subject TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      hosted_domain TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL,
      last_login_at BIGINT NOT NULL,
      PRIMARY KEY (provider, subject)
    );
    CREATE INDEX IF NOT EXISTS user_identities_user_idx ON user_identities (user_id);

    CREATE TABLE IF NOT EXISTS oauth_flows (
      handle_hash TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      state TEXT NOT NULL,
      nonce TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      app_id TEXT NOT NULL DEFAULT '',
      return_to TEXT NOT NULL DEFAULT '/',
      iap_state TEXT NOT NULL DEFAULT '',
      expires_at BIGINT NOT NULL,
      created_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_flows_expires_idx ON oauth_flows (expires_at);
  `);
  await ensureColumn(db, "magic_links", "iap_state", "TEXT NOT NULL DEFAULT ''");
  // The hash of the requesting browser's sign-in cookie ('' before it was recorded): a link opened in another browser
  // says so before signing anyone in (a forwarded link would sign them in as its requester).
  await ensureColumn(db, "magic_links", "requester_hash", "TEXT NOT NULL DEFAULT ''");

  // GitHub App deploys (issue #13; docs/operations/github-app.md). `github_connections`: the GitHub account a user
  // authorized the App as (user-to-server OAuth). `github_repo_access`: the repositories GitHub said that account could
  // reach through the App's installations when the user last connected (the only source of which repositories a user
  // may link; an installation id in a redirect is never trusted). `github_app_links`: the repository and branch an app
  // deploys from, and who linked it (their authority over the app and write access are checked again before each deploy).
  // `oauth_flows.user_id`: the Easier user a connect flow belongs to (its callback must come from their session).
  // `pr_previews.comment_id`: the App's comment on the pull request with the preview's link (0: none yet).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS github_connections (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      github_user_id BIGINT NOT NULL,
      github_login TEXT NOT NULL,
      connected_at BIGINT NOT NULL,
      refreshed_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS github_connections_github_user_idx ON github_connections (github_user_id);

    CREATE TABLE IF NOT EXISTS github_repo_access (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      repo_id BIGINT NOT NULL,
      installation_id BIGINT NOT NULL,
      full_name TEXT NOT NULL,
      private INTEGER NOT NULL DEFAULT 0,
      default_branch TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (user_id, repo_id)
    );
    CREATE INDEX IF NOT EXISTS github_repo_access_installation_idx ON github_repo_access (installation_id, repo_id);

    CREATE TABLE IF NOT EXISTS github_app_links (
      app_id TEXT PRIMARY KEY,
      installation_id BIGINT NOT NULL,
      repo_id BIGINT NOT NULL,
      full_name TEXT NOT NULL,
      branch TEXT NOT NULL,
      linked_by TEXT NOT NULL,
      linked_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS github_app_links_repo_idx ON github_app_links (repo_id, installation_id);
  `);
  await ensureColumn(db, "oauth_flows", "user_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "pr_previews", "comment_id", "BIGINT NOT NULL DEFAULT 0");
  // A link's fence (routes/github-webhook.ts): `link_id` is new on every link, so unlinking or linking again makes the
  // jobs queued under the old link stale; `push_seq` counts the branch deploys claimed under it, so a newer one makes an
  // older one in flight stale.
  await ensureColumn(db, "github_app_links", "link_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "github_app_links", "push_seq", "BIGINT NOT NULL DEFAULT 0");
  // The fence a deploy from GitHub claimed (store/deploy-fence.ts), checked again when its release is created and when it
  // goes live: '' for every other release.
  await ensureColumn(db, "releases", "deploy_fence", "TEXT NOT NULL DEFAULT ''");
  // Billing with Polar (issue #7; billing.ts, store/billing.ts, docs/operations/billing.md). On the user row, what the
  // account's subscriptions add up to (derived; `users.plan` holds the plan it gives): `billing_status` '' (never
  // subscribed), 'active', 'past_due' or 'ended'; when the paid period ends; until when Pro limits stay after a failed
  // payment or the end of the subscription (the grace period; 0: none); whether it cancels at the period's end; the
  // interval ('month' | 'year'); Polar's customer id. `billing_subscriptions`: the latest state of each Polar
  // subscription as received (webhooks and the reconcile), `modified_us` (Polar's `modified_at` in microseconds, its
  // full precision) ordering out-of-order deliveries; `polar_gone_at`: when Polar answered 404 for it (the reconcile
  // stops asking). `billing_events`: the webhook deliveries processed (Polar's `webhook-id`), so a replay changes
  // nothing. The customer id is indexed: a customer without our external id is found by it.
  await ensureColumn(db, "users", "billing_status", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "users", "billing_period_end", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "users", "billing_grace_until", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "users", "billing_cancel_at_period_end", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "users", "billing_interval", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "users", "billing_customer_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, "users", "billing_updated_at", "BIGINT NOT NULL DEFAULT 0");
  await db.exec(`
    CREATE TABLE IF NOT EXISTS billing_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      customer_id TEXT NOT NULL DEFAULT '',
      product_id TEXT NOT NULL,
      status TEXT NOT NULL,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      current_period_end BIGINT NOT NULL DEFAULT 0,
      past_due_at BIGINT NOT NULL DEFAULT 0,
      ended_at BIGINT NOT NULL DEFAULT 0,
      modified_us BIGINT NOT NULL,
      received_at BIGINT NOT NULL,
      polar_gone_at BIGINT NOT NULL DEFAULT 0,
      recovered_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS billing_subscriptions_user_idx ON billing_subscriptions (user_id);
    CREATE INDEX IF NOT EXISTS users_billing_customer_idx ON users (billing_customer_id);

    CREATE TABLE IF NOT EXISTS billing_events (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT '',
      received_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS billing_events_received_idx ON billing_events (received_at);
  `);
  // The `always_on_apps` limit (Free 0, Pro 1): apps kept always on before it existed keep it (grandfathered: they
  // count, but a downgrade never turns them off; turning one off ends it). `always_on_at`: when it was turned on (ms),
  // so a downgrade turns the most recent ones off first. The marker makes the grandfathering run once, only on the
  // database that predates the column (a run stopping in between retries it).
  const grandfatherPending = "always_on_grandfather_pending";
  if (!(await columnExists(db, "apps", "always_on_grandfathered"))) {
    await db.run(
      "INSERT INTO migration_markers (name, done_at) VALUES (?, 0) ON CONFLICT (name) DO NOTHING",
      grandfatherPending,
    );
  }
  await ensureColumn(db, "apps", "always_on_grandfathered", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(db, "apps", "always_on_at", "BIGINT NOT NULL DEFAULT 0");
  await db.transaction(async (tx) => {
    if (!(await tx.get("SELECT 1 AS x FROM migration_markers WHERE name = ?", grandfatherPending))) return;
    await tx.run("UPDATE apps SET always_on_grandfathered = 1 WHERE always_on = 1");
    await tx.run("DELETE FROM migration_markers WHERE name = ?", grandfatherPending);
  });
  // Scheduled crons (issue #12; cron-scheduler.ts, docs/operations/crons.md). `cron_schedules`: the EventBridge
  // schedules this control plane manages, one per (app, cron), recorded before each is created so none is ever
  // unknown to it; `applied` is the signature of what EventBridge has ('' unknown: written again), `state` 'pending',
  // 'active' or 'error' (`last_error`, retried after `retry_at`). No foreign key: a row outlives its app until its
  // schedule is deleted. `cron_runs`: each run, scheduled or "Run now", with its outcome ('running', 'succeeded',
  // 'failed' or 'missed': nothing ran); `run_key` makes a scheduled time run once however often it is delivered.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS cron_schedules (
      schedule_name TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      cron_name TEXT NOT NULL,
      expression TEXT NOT NULL DEFAULT '',
      timezone TEXT NOT NULL DEFAULT 'UTC',
      applied TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending',
      last_error TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at BIGINT NOT NULL DEFAULT 0,
      claimed_until BIGINT NOT NULL DEFAULT 0,
      applied_at BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS cron_schedules_app_idx ON cron_schedules (app_id, cron_name);

    CREATE TABLE IF NOT EXISTS cron_runs (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      cron_name TEXT NOT NULL,
      run_trigger TEXT NOT NULL,
      run_key TEXT NOT NULL UNIQUE,
      scheduled_at BIGINT NOT NULL DEFAULT 0,
      started_at BIGINT NOT NULL,
      finished_at BIGINT NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'running',
      http_status INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT '',
      actor_email TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS cron_runs_app_idx ON cron_runs (app_id, cron_name, started_at);
    CREATE INDEX IF NOT EXISTS cron_runs_status_idx ON cron_runs (status, started_at);
  `);

  // Where each app's claim of its hostname falls in one order across apps (#67): set to the next number
  // (store/apps.ts NEXT_HOST_CLAIM) whenever an app takes its hostname, so an IAP can tell which of two apps claimed a
  // name last even if their events arrived out of order (route versions are per app). Apps from before are numbered
  // above every claim so far, in creation order (only rows still at 0, so it is idempotent).
  await ensureColumn(db, "apps", "host_claim", "BIGINT NOT NULL DEFAULT 0");
  await db.exec("CREATE INDEX IF NOT EXISTS apps_host_claim_idx ON apps (host_claim)");
  const unclaimed = await db.all<{ id: string }>(
    "SELECT id FROM apps WHERE host_claim = 0 ORDER BY created_at ASC, id ASC",
  );
  if (unclaimed.length > 0) {
    let claim = Number((await db.get<{ m: number | string | null }>("SELECT MAX(host_claim) AS m FROM apps"))?.m ?? 0);
    for (const row of unclaimed) {
      await db.run("UPDATE apps SET host_claim = ? WHERE id = ? AND host_claim = 0", ++claim, row.id);
    }
  }

  // Data retention (docs/operations/data-retention.md). A deleted app's runtime data is purged 30 days after its
  // deletion (app-purge.ts): `purge_started_at` is when its purge began (from then on it can't be restored: the
  // restore paths refuse it) and `purged_at` when everything was removed (0: not yet). `app_purges` is the purge's
  // progress: the steps done (a retry resumes after them), the backoff after a failure, and which control-plane task
  // works on the app until when. Audit events older than the retention period are deleted oldest first (audit-retention.ts).
  await ensureColumn(db, "apps", "purge_started_at", "BIGINT NOT NULL DEFAULT 0");
  await ensureColumn(db, "apps", "purged_at", "BIGINT NOT NULL DEFAULT 0");
  await db.exec(`
    CREATE TABLE IF NOT EXISTS app_purges (
      app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
      done_json TEXT NOT NULL DEFAULT '[]',
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at BIGINT NOT NULL DEFAULT 0,
      lease_owner TEXT NOT NULL DEFAULT '',
      lease_until BIGINT NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      updated_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS audit_events_created_idx ON audit_events (created_at);
  `);

  // A person's consent to be identified to an app that is theirs to open only because it is public or open to their
  // organization (routes/auth.ts, docs/04-auth-and-sharing.md): one row per (user, app), written when they press
  // "Continue" on the consent page, and deleted with "sign out everywhere".
  await db.exec(`
    CREATE TABLE IF NOT EXISTS app_sign_in_consents (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      consented_at BIGINT NOT NULL,
      PRIMARY KEY (user_id, app_id)
    );
  `);

  // Rows created before env scoping defaulted to 'local'; adopt them into this deployment's environment.
  if (options.defaultEnvId !== "local") {
    await db.run("UPDATE apps SET env_id = ? WHERE env_id = 'local'", options.defaultEnvId);
    await db.run("UPDATE connectors SET env_id = ? WHERE env_id = 'local'", options.defaultEnvId);
  }
}
