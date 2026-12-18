import { Schema } from "effect";

export const RuntimeTier = Schema.Literal("static", "serverless", "container");
export type RuntimeTier = typeof RuntimeTier.Type;

export const DefaultRuntimeMode = Schema.Literal("auto", "container");
export type DefaultRuntimeMode = typeof DefaultRuntimeMode.Type;

export const DatabaseEngine = Schema.Literal("none", "sqlite", "postgres");
export type DatabaseEngine = typeof DatabaseEngine.Type;

export const Visibility = Schema.Literal("restricted", "org", "public");
export type Visibility = typeof Visibility.Type;

export const AppRole = Schema.Literal("user", "editor", "owner");
export type AppRole = typeof AppRole.Type;

export const ActorType = Schema.Literal("human", "agent", "git", "admin", "system", "cron");
export type ActorType = typeof ActorType.Type;

export const AppState = Schema.Literal(
  "creating",
  "active",
  "sleeping",
  "budget_paused",
  "quarantined",
  "archived",
  "deleted",
);
export type AppState = typeof AppState.Type;

export const EgressPreset = Schema.Literal("lite-proxy", "air-gapped", "existing-vpc");
export type EgressPreset = typeof EgressPreset.Type;

export const WebhookVerify = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("hmac-sha256"),
    header: Schema.String,
    secret_env: Schema.String,
    prefix: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("slack-signing"),
    secret_env: Schema.String,
  }),
);

/**
 * Why a webhook's or cron's path can't be used, or null. The IAP gates these paths before the app sees the request,
 * comparing the request's path decoded, cleaned and case-folded (services/iap/internal/proxy/pathgate.go), and the
 * request must arrive spelled exactly as configured (else 400): a path with a character that browsers and HTTP clients
 * percent-encode (a space, `café`, `%41`) can therefore never be satisfied, and every request to it is refused.
 *
 * A path is one the IAP can match exactly: it starts with `/`; it has only ASCII letters, digits and `-._~/`; no `//`;
 * no `.` or `..` segment. A trailing `/` is allowed (Django's `path('webhooks/stripe/')`): it is part of the exact form
 * the request must use, and the paths with and without it are the same gate (`gatePathKey`).
 */
export function gatePathProblem(path: string): string | null {
  if (!path.startsWith("/")) return "must start with /";
  if (!/^[A-Za-z0-9\-._~/]*$/.test(path)) {
    return "may only contain ASCII letters, digits and - . _ ~ / (no spaces, no non-ASCII letters, no % escapes, no query, no `;`)";
  }
  if (path.includes("//")) return "must not contain //";
  if (path.split("/").some((segment) => segment === "." || segment === "..")) return "must not contain . or .. segments";
  return null;
}

/**
 * The form in which the IAP compares a webhook's or cron's path with a request's: folded to lower case, without a
 * trailing `/` (services/iap/internal/proxy/pathgate.go, `gateKey`). Two rules with the same key are one gate to the
 * proxy, so a deploy refuses them. Only meaningful for a path `gatePathProblem` accepts.
 */
export function gatePathKey(path: string): string {
  const folded = path.toLowerCase();
  return folded.length > 1 && folded.endsWith("/") ? folded.slice(0, -1) : folded;
}

/**
 * Webhook and cron paths the proxy can't tell apart without mixing up the rules. The proxy compares a request's path
 * folded to lower case and without a trailing `/` (`gatePathKey`), then requires the request to spell it as configured:
 *
 * - the same key spelled differently (`/Hooks/Events` and `/hooks/events`, `/x` and `/x/`): the proxy would bind a request
 *   to one rule and refuse the other's spelling, so one of the two could never be reached. Refused, for two webhooks
 *   or two crons as much as for a webhook and a cron.
 * - a webhook and a cron on one path, however spelled: a cron is recognised by its path alone (the gate for crons runs
 *   first and answers any method), so the webhook's requests would be taken for the cron's and refused its signature.
 *
 * Not refused: the *identical* path in several webhook rules (the proxy binds a request to the first rule that lists
 * its method, as `[[webhooks]]` rules with other methods or verifiers on one path always did) and the identical path in
 * several crons (two schedules for one endpoint). Reported on the later rule's path.
 */
function gatePathCollisions(manifest: {
  readonly webhooks?: ReadonlyArray<{ readonly path: string }>;
  readonly crons?: ReadonlyArray<{ readonly path: string }>;
}): ReadonlyArray<{ readonly path: ReadonlyArray<PropertyKey>; readonly message: string }> {
  type Rule = { readonly kind: "webhooks" | "crons"; readonly i: number; readonly path: string };
  const rules: Rule[] = [
    ...(manifest.webhooks ?? []).map((rule, i) => ({ kind: "webhooks" as const, i, path: rule.path })),
    ...(manifest.crons ?? []).map((rule, i) => ({ kind: "crons" as const, i, path: rule.path })),
  ];
  const byKey = new Map<string, Rule[]>();
  const issues: Array<{ path: ReadonlyArray<PropertyKey>; message: string }> = [];
  for (const rule of rules) {
    if (gatePathProblem(rule.path) !== null) continue; // reported on its own
    const key = gatePathKey(rule.path);
    const earlier = byKey.get(key) ?? [];
    byKey.set(key, [...earlier, rule]);
    // The first earlier rule it can't share a path with: of the other kind, or spelled differently.
    const other = earlier.find((e) => e.kind !== rule.kind) ?? earlier.find((e) => e.path !== rule.path);
    if (other === undefined) continue;
    const named = `${other.kind}[${other.i}].path ${JSON.stringify(other.path)}`;
    // Messages keep the "Expected a path that <problem>, actual <path>" shape that manifest-problems.ts rewrites.
    const problem =
      other.kind !== rule.kind
        ? `is also the path of ${named} (the same once case and a trailing / are ignored): a path is either a webhook's or a cron's, so give one of them another path`
        : `differs only in letter case or a trailing / from ${named}: use one spelling of it in both (requests must use it exactly as written)`;
    issues.push({
      path: [rule.kind, rule.i, "path"],
      message: `Expected a path that ${problem}, actual ${JSON.stringify(rule.path)}`,
    });
  }
  return issues;
}

/** A webhook or cron path of easier.toml, checked at deploy (`gatePathProblem`). Routes already stored aren't re-checked. */
export const GatePath = Schema.String.pipe(
  Schema.filter((path) => {
    const problem = gatePathProblem(path);
    if (problem === null) return true;
    return `Expected a path that ${problem}, actual ${JSON.stringify(path)}`;
  }),
);

export const WebhookRule = Schema.Struct({
  path: Schema.String,
  methods: Schema.Array(Schema.Literal("GET", "POST", "PUT", "PATCH", "DELETE")),
  verify: Schema.optional(WebhookVerify),
});

export const CronRule = Schema.Struct({
  name: Schema.String,
  schedule: Schema.String,
  timezone: Schema.optional(Schema.String),
  path: Schema.String,
});

/** The rules as easier.toml declares them: with their paths checked. (`WebhookRule` and `CronRule` read stored routes.) */
const ManifestWebhookRule = Schema.Struct({ ...WebhookRule.fields, path: GatePath });
const ManifestCronRule = Schema.Struct({ ...CronRule.fields, path: GatePath });

export const ConnectorBindingConfig = Schema.Struct({
  use: Schema.String,
  reason: Schema.optional(Schema.String),
});

export const EasierManifest = Schema.Struct({
  name: Schema.optional(Schema.String),
  env: Schema.optional(Schema.String),
  runtime: Schema.optionalWith(Schema.Literal("auto", "static", "serverless", "container"), {
    default: () => "auto" as const,
  }),
  resources: Schema.optional(
    Schema.Struct({
      memory: Schema.optional(Schema.Literal("128mb", "256mb", "512mb", "1gb", "2gb")),
      idle_timeout: Schema.optional(Schema.String),
      warm_schedule: Schema.optional(Schema.String),
      timezone: Schema.optional(Schema.String),
    }),
  ),
  storage: Schema.optional(
    Schema.Struct({
      database: Schema.optionalWith(DatabaseEngine, { default: () => "none" as const }),
      files: Schema.optionalWith(Schema.Boolean, { default: () => false }),
    }),
  ),
  /**
   * Whether a static site's `package.json` `build` script runs on Easier (in an isolated build) before it is published.
   * Git sources (a linked repository, deploy-github) are built unless `false`; uploads (dashboard, CLI, MCP, API) are
   * published as they are unless `true` (or the request asks for a build).
   */
  build: Schema.optional(Schema.Boolean),
  static: Schema.optional(
    Schema.Struct({
      spa_fallback: Schema.optionalWith(Schema.Boolean, { default: () => true }),
      /** The folder a build publishes (relative to the project root); default: the first of dist, build, out, .output/public, public with an index.html. */
      output: Schema.optional(Schema.String),
    }),
  ),
  connectors: Schema.optional(Schema.Record({ key: Schema.String, value: ConnectorBindingConfig })),
  webhooks: Schema.optional(Schema.Array(ManifestWebhookRule)),
  crons: Schema.optional(Schema.Array(ManifestCronRule)),
  security: Schema.optional(
    Schema.Struct({
      /**
       * Opt out of the IAP's refusal of cross-site requests that carry cookies: a POST/PUT/PATCH/DELETE or WebSocket
       * upgrade from another app of the domain (docs/05-security-and-isolation.md).
       */
      allow_cross_site_requests: Schema.optional(Schema.Boolean),
    }),
  ),
}).pipe(Schema.filter((manifest) => {
  const issues = gatePathCollisions(manifest);
  return issues.length === 0 ? true : issues;
}));
export type EasierManifest = typeof EasierManifest.Type;

export const AclGrant = Schema.Struct({
  principal_type: Schema.Literal("user", "invite_email", "group"),
  principal_id: Schema.String,
  role: AppRole,
});
export type AclGrant = typeof AclGrant.Type;

export const IapRouteRecord = Schema.Struct({
  app_id: Schema.String,
  slug: Schema.String,
  hostname: Schema.String,
  /** Bumped whenever the hostname changes: an IAP drops an upsert older than the route it has (absent: unversioned). */
  route_version: Schema.optional(Schema.Number),
  /**
   * Where the app's claim of its hostname falls in one order across apps: of two apps' routes for one hostname, the
   * higher claim took it later (absent: unknown, the IAP decides by route versions alone).
   */
  host_claim: Schema.optional(Schema.Number),
  runtime_tier: RuntimeTier,
  active_release_id: Schema.String,
  db_engine: DatabaseEngine,
  spa_fallback: Schema.Boolean,
  state: AppState,
  owner_email: Schema.String,
  lambda_arn: Schema.optional(Schema.String),
  /** Container apps: the proxy sidecar's address, what the app is doing, and the token its serving task expects. */
  container_host: Schema.optional(Schema.String),
  container_state: Schema.optional(
    Schema.Literal("running", "updating", "restarting", "failed", "asleep", "waking"),
  ),
  serving_token: Schema.optional(Schema.String),
  webhooks: Schema.optional(Schema.Array(WebhookRule)),
  crons: Schema.optional(Schema.Array(CronRule)),
  /** The manifest's `[security] allow_cross_site_requests = true` (absent: false). */
  allow_cross_site_requests: Schema.optional(Schema.Boolean),
});
export type IapRouteRecord = typeof IapRouteRecord.Type;

export const IapConnectorRecord = Schema.Struct({
  name: Schema.String,
  owner_user_id: Schema.String,
  env_id: Schema.String,
  kind: Schema.Literal("http-proxy"),
  target_base_url: Schema.String,
  allowed_methods: Schema.Array(Schema.String),
  allowed_path_prefixes: Schema.Array(Schema.String),
  auth_header_name: Schema.String,
  auth_header_prefix: Schema.String,
  docs: Schema.String,
  revoked: Schema.Boolean,
  created_at: Schema.String,
});
export type IapConnectorRecord = typeof IapConnectorRecord.Type;

export const IapAclRecord = Schema.Struct({
  app_id: Schema.String,
  visibility: Visibility,
  org_domain: Schema.optional(Schema.String),
  /** Bumped by every change of the app's ACL: an IAP drops an `acl.upsert` at or below the epoch it holds. */
  acl_epoch: Schema.Number,
  grants: Schema.Array(AclGrant),
});
export type IapAclRecord = typeof IapAclRecord.Type;

export const IapSnapshot = Schema.Struct({
  env_id: Schema.String,
  routes: Schema.Array(IapRouteRecord),
  acls: Schema.Array(IapAclRecord),
  connectors: Schema.optional(Schema.Array(IapConnectorRecord)),
  revoked_users: Schema.Record({ key: Schema.String, value: Schema.Number }),
  /** Deleted apps' route versions (app id → version): IAPs drop older upserts of them (a late event can't revive one). */
  deleted_routes: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Number })),
});
export type IapSnapshot = typeof IapSnapshot.Type;

export const IapSyncEvent = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("route.upsert"),
    route: IapRouteRecord,
  }),
  Schema.Struct({
    type: Schema.Literal("route.delete"),
    app_id: Schema.String,
    /** The deleted app's route version (its tombstone in the IAP). */
    route_version: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("acl.upsert"),
    acl: IapAclRecord,
  }),
  Schema.Struct({
    type: Schema.Literal("app.state"),
    app_id: Schema.String,
    state: AppState,
  }),
  Schema.Struct({
    type: Schema.Literal("user.revoked"),
    user_id: Schema.String,
    min_session_ver: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("connector.upsert"),
    connector: IapConnectorRecord,
  }),
  // The app's secrets/runtime config changed; the data plane drops any cached copy.
  Schema.Struct({
    type: Schema.Literal("app.secrets"),
    app_id: Schema.String,
  }),
);
export type IapSyncEvent = typeof IapSyncEvent.Type;

export const ApprovalActionKind = Schema.Literal(
  "share_widen",
  "connector_attach",
  "access_request",
  "app_delete",
  "budget_raise",
);
export type ApprovalActionKind = typeof ApprovalActionKind.Type;

export const ApprovalStatus = Schema.Literal("pending", "approved", "denied", "expired");
export type ApprovalStatus = typeof ApprovalStatus.Type;

export const ApprovalRequest = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  app_id: Schema.String,
  app_slug: Schema.optional(Schema.String),
  requested_by: Schema.String,
  requested_by_email: Schema.optional(Schema.String),
  actor_type: Schema.Literal("human", "agent"),
  action_kind: ApprovalActionKind,
  status: ApprovalStatus,
  approval_url: Schema.String,
  expires_at: Schema.String,
});
export type ApprovalRequest = typeof ApprovalRequest.Type;
