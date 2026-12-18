import { randomBytes } from "node:crypto";
import type { AppState, IapConnectorRecord, Visibility } from "@easier/schema";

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
  /** Bumped whenever the hostname changes (rename, app-domain move): IAPs drop route events older than theirs. */
  readonly route_version: number;
  /** Where the app's claim of its hostname falls in one order across apps (store/apps.ts NEXT_HOST_CLAIM; 0: unknown). */
  readonly host_claim: number;
  readonly env_schema_json: string | null;
  readonly env_config_json: string;
  readonly env_keys_set_json: string;
  readonly manifest_json: string;
  readonly git_repo_url: string;
  readonly lambda_arn: string;
  /** Container apps: what the route advertises (running | updating | restarting | failed) and the serving token. */
  readonly container_state: string;
  readonly container_token: string;
  /** 1: the owner keeps the container app awake (it never sleeps, and holds a capacity slot). */
  readonly always_on: number;
  /** True when an operator quarantined this app (owners/editors cannot resume it themselves). */
  readonly operator_quarantined?: boolean;
  readonly quarantine_reason?: string;
  /** Epoch ms when the deploy-time phishing scan flagged the app's release (0: not flagged). */
  readonly content_flagged_at?: number;
  readonly content_flag_summary?: string;
  readonly content_flag_fingerprint?: string;
  readonly content_cleared_fingerprint?: string;
  /** Epoch ms when an operator cleared the app's content flag (0: not cleared). */
  readonly content_cleared_at?: number;
  readonly env_id: string;
  readonly created_at: string;
  /** Epoch ms when the app was deleted (0: not deleted, or deleted before this was recorded). */
  readonly deleted_at?: number;
  /** Epoch ms when the purge of the deleted app's runtime data began (0: not begun); it can't be restored from then on. */
  readonly purge_started_at?: number;
  /** Epoch ms when that purge finished (0: not yet). */
  readonly purged_at?: number;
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
  /** Total size of the release's files (`storage_bytes` quota); -1 for releases from before it was recorded. */
  readonly bytes?: number | string;
  /** When the release was pruned (0: kept; release-pruning.ts), and when its artifacts were removed. */
  readonly pruned_at?: number | string;
  readonly artifacts_removed_at?: number | string;
  /** Its upload to the bucket: '' (none), 'uploading', 'settled' or 'failed'. */
  readonly upload?: string;
  /** When its removed files' prefix was found still empty after the upload window (0: not checked yet). */
  readonly artifacts_verified_at?: number | string;
  /** The fence of a deploy from GitHub (store/deploy-fence.ts); '' for every other release. */
  readonly deploy_fence?: string;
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

export interface EnvironmentRecord {
  readonly id: string;
  readonly owner_user_id: string;
  readonly slug: string;
  readonly ownership: string;
  readonly aws_account_id: string;
  readonly aws_region: string;
  readonly role_arn: string;
  readonly external_id: string;
  readonly data_bucket: string;
  readonly app_domain: string;
  readonly default_runtime: string;
  readonly status: string;
  readonly last_verified_at: string | null;
  readonly created_at: string;
}

export interface IntegrationRequestRecord {
  readonly id: string;
  readonly requested_by_email: string;
  readonly name: string;
  readonly category: string;
  readonly notes: string;
  readonly votes: number;
  readonly created_at: string;
}

export type AbuseReportReason = "phishing" | "malware" | "impersonation" | "spam" | "other" | "content_scan";
export type AbuseReportStatus = "open" | "resolved" | "dismissed";
export type AbuseReportSource = "user" | "scanner";

export interface AbuseReportRecord {
  readonly id: string;
  readonly app_id: string;
  readonly app_slug: string;
  readonly app_hostname: string;
  readonly owner_user_id: string;
  readonly owner_email: string;
  readonly source: AbuseReportSource;
  readonly reason: AbuseReportReason;
  readonly details: string;
  readonly page_path: string;
  readonly reporter_email: string;
  readonly reporter_ip_hash: string;
  readonly status: AbuseReportStatus;
  readonly resolved_by: string;
  readonly resolved_note: string;
  readonly resolved_at: number;
  readonly notified_at: number;
  readonly notify_error: string;
  readonly created_at: string;
}

export function makeId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

/** Slugs are DNS labels of at most this many characters (the first label of the app's hostname). */
export const MAX_SLUG_LENGTH = 42;

/**
 * The name a deleted app moves to when a new app of its owner takes its slug (`releasedSlug`): `released--<short id>-<id>`.
 * Every DNS label of at most `MAX_SLUG_LENGTH` characters is a slug `slugify` can make, so a label can't be kept out of
 * reach by its alphabet or length; the reserved shape (a double hyphen after `released`) is, instead, one `slugify`
 * never returns: it writes such an input with a single hyphen.
 */
const RELEASED_SLUG = /^released--([a-z0-9]{1,8}-[a-z0-9]{1,22})$/;

/** At most 41 characters (10 + 8 + 1 + 22), so it fits wherever a slug does, under the longest app domain too. */
export function releasedSlug(app: { readonly short_id: string; readonly id: string }): string {
  const part = (s: string, max: number) => s.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, max) || "0";
  return `released--${part(app.short_id, 8)}-${part(app.id, 22)}`;
}

/**
 * Names nobody can give a new app (or rename one to): they would read as part of the sign-in flow or the service on
 * the app domain (`login.easierapps.online`, `auth.…`), where people type their email address. Apps that already have
 * one keep it; `createOrGet` still answers with them, and a rename to the name an app has is not a change.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "www",
  "api",
  "app",
  "apps",
  "auth",
  "login",
  "signin",
  "sign-in",
  "signup",
  "sign-up",
  "log-in",
  "logout",
  "log-out",
  "register",
  "verify",
  "password",
  "reset",
  "account",
  "accounts",
  "admin",
  "dashboard",
  "console",
  "support",
  "help",
  "status",
  "docs",
  "mail",
  "email",
  "billing",
  "security",
  "abuse",
  "oauth",
  "sso",
  "id",
  "identity",
  "easier",
  "static",
  "assets",
  "cdn",
]);

export const isReservedSlug = (slug: string): boolean => RESERVED_SLUGS.has(slug);

export function slugify(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, "")
    // Never a released app's placeholder name.
    .replace(RELEASED_SLUG, "released-$1");
  return cleaned || `app-${randomBytes(3).toString("hex")}`;
}

export function parseJsonOr<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapUserRow(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row["id"]),
    email: String(row["email"]),
    display_name: String(row["display_name"]),
    org_domain: String(row["org_domain"]),
    session_ver: Number(row["session_ver"]),
  };
}

export function mapAppRow(row: Record<string, unknown>): AppRecord {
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
    route_version: Number(row["route_version"] ?? 1),
    host_claim: Number(row["host_claim"] ?? 0),
    env_schema_json: row["env_schema_json"] ? String(row["env_schema_json"]) : null,
    env_config_json: String(row["env_config_json"] ?? "{}"),
    env_keys_set_json: String(row["env_keys_set_json"] ?? "[]"),
    manifest_json: String(row["manifest_json"] ?? "{}"),
    git_repo_url: String(row["git_repo_url"] ?? ""),
    lambda_arn: String(row["lambda_arn"] ?? ""),
    container_state: String(row["container_state"] ?? ""),
    container_token: String(row["container_token"] ?? ""),
    always_on: Number(row["always_on"] ?? 0),
    operator_quarantined: Boolean(Number(row["operator_quarantined"] ?? 0)),
    quarantine_reason: String(row["quarantine_reason"] ?? ""),
    content_flagged_at: Number(row["content_flagged_at"] ?? 0),
    content_flag_summary: String(row["content_flag_summary"] ?? ""),
    content_flag_fingerprint: String(row["content_flag_fingerprint"] ?? ""),
    content_cleared_fingerprint: String(row["content_cleared_fingerprint"] ?? ""),
    content_cleared_at: Number(row["content_cleared_at"] ?? 0),
    env_id: String(row["env_id"] ?? "local"),
    created_at: String(row["created_at"]),
    deleted_at: Number(row["deleted_at"] ?? 0),
    purge_started_at: Number(row["purge_started_at"] ?? 0),
    purged_at: Number(row["purged_at"] ?? 0),
  };
}

export function mapAbuseReportRow(row: Record<string, unknown>): AbuseReportRecord {
  return {
    id: String(row["id"]),
    app_id: String(row["app_id"] ?? ""),
    app_slug: String(row["app_slug"] ?? ""),
    app_hostname: String(row["app_hostname"] ?? ""),
    owner_user_id: String(row["owner_user_id"] ?? ""),
    owner_email: String(row["owner_email"] ?? ""),
    source: (row["source"] === "scanner" ? "scanner" : "user") as AbuseReportSource,
    reason: String(row["reason"] ?? "other") as AbuseReportReason,
    details: String(row["details"] ?? ""),
    page_path: String(row["page_path"] ?? ""),
    reporter_email: String(row["reporter_email"] ?? ""),
    reporter_ip_hash: String(row["reporter_ip_hash"] ?? ""),
    status: (row["status"] === "resolved" || row["status"] === "dismissed" ? row["status"] : "open") as AbuseReportStatus,
    resolved_by: String(row["resolved_by"] ?? ""),
    resolved_note: String(row["resolved_note"] ?? ""),
    resolved_at: Number(row["resolved_at"] ?? 0),
    notified_at: Number(row["notified_at"] ?? 0),
    notify_error: String(row["notify_error"] ?? ""),
    created_at: String(row["created_at"]),
  };
}
