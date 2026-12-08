-- Easier Control Plane Initial Schema (RFC-004)
-- Stores identity, workspaces, environments, releases, ACLs, approvals, and audit logs.
-- Zero customer app data or plaintext secrets are ever stored here.

CREATE TABLE users (
  id              TEXT PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE,
  display_name    TEXT NOT NULL,
  avatar_url      TEXT,
  session_ver     BIGINT NOT NULL DEFAULT 1,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspaces (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('personal', 'org')),
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  sso_domain      TEXT,
  sso_provider    JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspace_members (
  workspace_id     TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role             TEXT NOT NULL CHECK (role IN ('member', 'admin', 'owner')),
  scim_external_id TEXT,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE workspace_groups (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  slug             TEXT NOT NULL,
  display_name     TEXT NOT NULL,
  scim_external_id TEXT,
  UNIQUE (workspace_id, slug)
);

CREATE TABLE workspace_group_members (
  group_id        TEXT NOT NULL REFERENCES workspace_groups(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE environments (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspaces(id),
  slug             TEXT NOT NULL,
  ownership        TEXT NOT NULL CHECK (ownership IN ('hosted', 'byoc')),
  aws_account_id   TEXT NOT NULL,
  aws_region       TEXT NOT NULL,
  role_arn         TEXT NOT NULL,
  external_id      TEXT NOT NULL,
  app_domain       TEXT NOT NULL,
  control_endpoint TEXT NOT NULL,
  kms_pub_key_pem  TEXT NOT NULL,
  iap_pub_key_pem  TEXT NOT NULL,
  egress_preset    TEXT NOT NULL CHECK (egress_preset IN ('lite-proxy', 'air-gapped', 'existing-vpc')),
  default_runtime  TEXT NOT NULL DEFAULT 'auto' CHECK (default_runtime IN ('auto', 'container')),
  policy_json      JSONB NOT NULL,
  bootstrap_ver    TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending_bootstrap', 'verifying', 'healthy', 'degraded', 'disconnected')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, slug)
);

CREATE TABLE apps (
  id                TEXT PRIMARY KEY,
  short_id          TEXT NOT NULL UNIQUE,
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id),
  environment_id    TEXT NOT NULL REFERENCES environments(id),
  owner_user_id     TEXT NOT NULL REFERENCES users(id),
  slug              TEXT NOT NULL,
  hostname          TEXT NOT NULL UNIQUE,
  runtime_tier      TEXT NOT NULL CHECK (runtime_tier IN ('static', 'serverless', 'container')),
  db_engine         TEXT NOT NULL DEFAULT 'none' CHECK (db_engine IN ('none', 'sqlite', 'postgres')),
  efs_uid           INTEGER,
  visibility        TEXT NOT NULL DEFAULT 'restricted' CHECK (visibility IN ('restricted', 'org', 'public')),
  state             TEXT NOT NULL DEFAULT 'creating' CHECK (state IN ('creating', 'active', 'sleeping', 'budget_paused', 'quarantined', 'archived', 'deleted')),
  active_release_id TEXT,
  acl_epoch         BIGINT NOT NULL DEFAULT 1,
  env_schema_json   JSONB,
  env_keys_set      TEXT[] NOT NULL DEFAULT '{}',
  secret_ver_hash   TEXT,
  manifest_json     JSONB NOT NULL DEFAULT '{}',
  mtd_spend_cents   INTEGER NOT NULL DEFAULT 0,
  last_accessed_at  TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (environment_id, slug)
);

CREATE TABLE releases (
  id               TEXT PRIMARY KEY,
  app_id           TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  seq_num          INTEGER NOT NULL,
  created_by       TEXT NOT NULL REFERENCES users(id),
  actor_type       TEXT NOT NULL CHECK (actor_type IN ('human', 'agent', 'git')),
  source_hash      TEXT NOT NULL,
  git_sha          TEXT,
  artifact_ref     TEXT NOT NULL,
  static_manifest  JSONB,
  status           TEXT NOT NULL CHECK (status IN ('queued', 'building', 'provisioning', 'live', 'superseded', 'failed', 'rolled_back')),
  build_log_stream TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE app_acl_grants (
  id             TEXT PRIMARY KEY,
  app_id         TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'invite_email', 'group', 'service_token')),
  principal_id   TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('user', 'editor', 'owner')),
  granted_by     TEXT NOT NULL REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, principal_type, principal_id)
);

CREATE TABLE connectors (
  id                TEXT PRIMARY KEY,
  environment_id    TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('http-proxy', 'postgres-proxy', 's3-prefix')),
  config_json       JSONB NOT NULL,
  approval_mode     TEXT NOT NULL CHECK (approval_mode IN ('auto', 'admin-required', 'group')),
  approval_group_id TEXT,
  UNIQUE (environment_id, name)
);

CREATE TABLE app_connector_bindings (
  app_id       TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  connector_id TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  alias        TEXT NOT NULL,
  reason       TEXT,
  status       TEXT NOT NULL CHECK (status IN ('pending_approval', 'active', 'revoked')),
  approved_by  TEXT REFERENCES users(id),
  PRIMARY KEY (app_id, connector_id)
);

CREATE TABLE approval_requests (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  app_id       TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL REFERENCES users(id),
  actor_type   TEXT NOT NULL CHECK (actor_type IN ('human', 'agent')),
  action_kind  TEXT NOT NULL CHECK (action_kind IN ('share_widen', 'connector_attach', 'access_request', 'app_delete', 'budget_raise')),
  payload_json JSONB NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  decided_by   TEXT REFERENCES users(id),
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_events (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL,
  environment_id TEXT,
  app_id         TEXT,
  actor_user_id  TEXT,
  actor_type     TEXT NOT NULL,
  event_type     TEXT NOT NULL,
  metadata_json  JSONB NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
