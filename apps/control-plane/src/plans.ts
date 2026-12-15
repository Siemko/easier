/**
 * Plans and their per-account limits: the one place that defines them (docs/operations/quotas.md). An account's plan
 * is stored on its user row (`users.plan`, default `free`); billing (billing.ts, docs/operations/billing.md) moves it
 * between `free` and `pro`, operators set any plan (scripts/ops/quota.ts). An operator can override single limits of
 * one account (`users.quota_overrides_json`, set with scripts/ops/quota.ts).
 *
 * Limits are counted per account, i.e. per app owner: deploys by an editor or a GitHub push count against the app's
 * owner. A pull request's preview app belongs to its parent's owner and has its own allowance (`previews`), apart from
 * `active_apps`.
 */

const GiB = 1024 * 1024 * 1024;

export const QUOTA_LIMITS = [
  "active_apps",
  "deploys_per_day",
  "build_minutes_per_month",
  "storage_bytes",
  "public_apps",
  "awake_containers",
  "previews",
  "always_on_apps",
  "scheduled_crons",
  "cron_min_interval_minutes",
] as const;

export type QuotaLimit = (typeof QUOTA_LIMITS)[number];

export type PlanLimits = { readonly [K in QuotaLimit]: number };

export interface PlanDefinition {
  /** Shown to people ("the Free plan"). */
  readonly name: string;
  readonly limits: PlanLimits;
}

/**
 * Free-plan values, proposed from what each unit costs us on the hosted AWS account (to be reviewed by the owner):
 * - active_apps 10: an idle app costs next to nothing (S3 objects, an idle Lambda function or ECS service at 0 tasks,
 *   a log group, a Cloud Map entry: well under $0.10/month each); the cap bounds per-account clutter and abuse.
 * - deploys_per_day 50 (rolling 24 h): a static deploy is a few S3 PUTs; a server deploy also starts a build (capped
 *   below). 50 is far above a person's pace and stops an agent stuck in a deploy loop within the hour.
 * - build_minutes_per_month 300 (the owner's decision; 120 was proposed): CodeBuild ARM small is about $0.0034/min, so
 *   ~$1/month per account at the cap; a typical server build takes 1-3 minutes, so ~100-300 server deploys a month.
 * - storage_bytes 1 GiB: release files on S3 ($0.023/GB-month, so ~$0.02 at the cap). Each app keeps its last 10
 *   releases (release-pruning.ts), so 1 GiB is ~20 releases at the 50 MB release cap, or hundreds of typical ones.
 * - public_apps 3: public apps are reachable by anyone (egress at ~$0.09/GB, phishing/spam hosting risk); sharing
 *   with people or the organization stays unlimited.
 * - awake_containers 3: the existing per-owner cap. An awake container costs ~$0.36-1.07/day (0.25-1 vCPU Fargate
 *   ARM, EFS); apps sleep after 60 idle minutes, so the typical cost is far lower, but 3 always-on apps on the
 *   largest size is ~$3/day: the free plan's biggest exposure.
 * - previews 5: open pull request previews (not counted as active apps); each is deleted when its PR closes.
 * - always_on_apps 0: an always-on database app holds a container all day (~$0.36-1.07/day); Free apps sleep when idle.
 *   Apps kept always on before this limit existed keep it (grandfathered, `apps.always_on_grandfathered`).
 * - scheduled_crons 5, cron_min_interval_minutes 15 (proposed): a run is an EventBridge Scheduler invocation and an SQS
 *   message (~$1.40 per million together), so 5 crons every 15 minutes (~14,400 runs/month) cost ~$0.02. What a run
 *   costs on the app's side is the real exposure: a run wakes a sleeping database app (and keeps it awake for the
 *   60-minute sleep window), which `awake_containers` bounds; the interval keeps one cron from turning into a load test.
 *   A floor, not a cap: it bounds each cron's shortest time between runs, and isn't counted.
 */
export const PLANS = {
  free: {
    name: "Free",
    limits: {
      active_apps: 10,
      deploys_per_day: 50,
      build_minutes_per_month: 300,
      storage_bytes: 1 * GiB,
      public_apps: 3,
      awake_containers: 3,
      previews: 5,
      always_on_apps: 0,
      scheduled_crons: 5,
      cron_min_interval_minutes: 15,
    },
  },
  /**
   * Pro, $12/month per account (the owner's decision; Polar is the merchant of record, billing.ts). Ten times Free's
   * build minutes and apps, one always-on app (~$11-32/month at most of container time, within the price).
   */
  pro: {
    name: "Pro",
    limits: {
      active_apps: 100,
      deploys_per_day: 200,
      build_minutes_per_month: 3_000,
      storage_bytes: 20 * GiB,
      public_apps: 100,
      awake_containers: 10,
      previews: 20,
      always_on_apps: 1,
      scheduled_crons: 50,
      cron_min_interval_minutes: 5,
    },
  },
  /**
   * Service accounts (the production smoke test deploys every 30 minutes; the nightly agent evaluation creates and
   * deploys a few dozen apps) and the operators' own accounts.
   */
  internal: {
    name: "Internal",
    limits: {
      active_apps: 100,
      deploys_per_day: 1_000,
      build_minutes_per_month: 3_000,
      storage_bytes: 50 * GiB,
      public_apps: 100,
      awake_containers: 10,
      previews: 50,
      always_on_apps: 10,
      scheduled_crons: 100,
      cron_min_interval_minutes: 1,
    },
  },
} as const satisfies Record<string, PlanDefinition>;

export type PlanId = keyof typeof PLANS;

export const DEFAULT_PLAN: PlanId = "free";

/** The plans billing sets (self-serve); any other stored plan (`internal`) is an operator's and billing leaves it. */
export const BILLED_PLANS = ["free", "pro"] as const satisfies readonly PlanId[];

export function isBilledPlan(plan: string): plan is (typeof BILLED_PLANS)[number] {
  return (BILLED_PLANS as readonly string[]).includes(plan);
}

export function isPlanId(value: string): value is PlanId {
  return Object.hasOwn(PLANS, value);
}

export type QuotaOverrides = Partial<Record<QuotaLimit, number>>;

/** How each limit is counted and refused. */
export const LIMIT_INFO: {
  readonly [K in QuotaLimit]: {
    /** Plain-language name. */
    readonly label: string;
    readonly unit: "count" | "bytes" | "minutes";
    /** Usage that decays: the last 24 hours, or the calendar month (UTC). */
    readonly window: "rolling_24h" | "calendar_month" | null;
    /** 429 for the rate-like daily deploys (retry later), 402 for plan caps (free something up or upgrade). */
    readonly status: 402 | 429;
    /**
     * A floor rather than a cap: the smallest value something may have (a cron's interval), never counted as usage;
     * left out of the usage report, refused with `used` the value asked for and `max` the floor.
     */
    readonly floor?: true;
  };
} = {
  active_apps: { label: "Active apps", unit: "count", window: null, status: 402 },
  deploys_per_day: { label: "Deploys in the last 24 hours", unit: "count", window: "rolling_24h", status: 429 },
  build_minutes_per_month: { label: "Build minutes this month", unit: "minutes", window: "calendar_month", status: 402 },
  storage_bytes: { label: "Storage", unit: "bytes", window: null, status: 402 },
  public_apps: { label: "Public apps", unit: "count", window: null, status: 402 },
  awake_containers: { label: "Database apps awake at once", unit: "count", window: null, status: 402 },
  previews: { label: "Open pull request previews", unit: "count", window: null, status: 402 },
  always_on_apps: { label: "Always-on apps", unit: "count", window: null, status: 402 },
  scheduled_crons: { label: "Scheduled crons", unit: "count", window: null, status: 402 },
  cron_min_interval_minutes: {
    label: "Shortest time between a cron's runs",
    unit: "minutes",
    window: null,
    status: 402,
    floor: true,
  },
};

/** The limits counted as usage (`GET /v1/me/usage`): every limit but the floors. */
export const USAGE_LIMITS: readonly QuotaLimit[] = QUOTA_LIMITS.filter((limit) => !LIMIT_INFO[limit].floor);

/** Validates operator overrides: known limits only, each a whole number ≥ 0. Returns an error message otherwise. */
export function validateOverrides(value: unknown): QuotaOverrides | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "overrides must be a JSON object";
  const out: QuotaOverrides = {};
  for (const [key, max] of Object.entries(value)) {
    if (!(QUOTA_LIMITS as readonly string[]).includes(key)) {
      return `unknown limit '${key}' (one of ${QUOTA_LIMITS.join(", ")})`;
    }
    if (typeof max !== "number" || !Number.isSafeInteger(max) || max < 0) {
      return `${key} must be a whole number ≥ 0`;
    }
    out[key as QuotaLimit] = max;
  }
  return out;
}

/** The stored overrides; anything malformed is ignored (the plan's value applies). */
export function parseOverrides(raw: string | null | undefined): QuotaOverrides {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: QuotaOverrides = {};
  for (const limit of QUOTA_LIMITS) {
    const max = (parsed as Record<string, unknown>)[limit];
    if (typeof max === "number" && Number.isSafeInteger(max) && max >= 0) out[limit] = max;
  }
  return out;
}

/** An account's plan (an unknown stored plan counts as the default one) and its limits after overrides. */
export function effectiveLimits(
  storedPlan: string,
  overrides: QuotaOverrides,
): { readonly plan: PlanId; readonly limits: PlanLimits } {
  const plan = isPlanId(storedPlan) ? storedPlan : DEFAULT_PLAN;
  return { plan, limits: { ...PLANS[plan].limits, ...overrides } };
}

export function formatQuantity(limit: QuotaLimit, value: number): string {
  const unit = LIMIT_INFO[limit].unit;
  if (unit === "bytes") {
    if (value >= GiB) return `${Number((value / GiB).toFixed(2))} GB`;
    if (value >= 1024 * 1024) return `${Number((value / (1024 * 1024)).toFixed(1))} MB`;
    return `${Math.ceil(value / 1024)} KB`;
  }
  if (unit === "minutes") return `${value} min`;
  return String(value);
}
