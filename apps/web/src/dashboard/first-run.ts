/**
 * The template gallery's and the first-run checklist's model (pure, so it's tested without a browser). A new user's
 * shortest path is deploy → share → someone else opens it: the same milestones the activation funnel measures
 * (docs/operations/funnel.md), so the checklist and the funnel agree on what "done" means.
 */
import type { AppSummary } from "../apps.ts";

/** `GET /v1/templates` (see packages/templates). */
export interface TemplateSummary {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly runtime: "static" | "server" | "sqlite";
  readonly slug: string;
  readonly next_steps: readonly string[];
  readonly main_file: string;
  readonly files: readonly string[];
  readonly available: boolean;
  readonly unavailable_reason: string | null;
}

/**
 * `GET /v1/me/first-run`: each milestone's first time, as the funnel counts it, over every app the user owns (deleted
 * ones included), so a step once done stays done.
 */
export interface FirstRunInfo {
  readonly signed_up_at: string | null;
  /** A release of one of their apps first went live. */
  readonly first_deploy_at: string | null;
  /** A sharing change on one of their apps first widened access. */
  readonly first_share_at: string | null;
  readonly first_viewer_visit: { readonly app_id: string; readonly at: string } | null;
}

export type FirstRunStepId = "deploy" | "share" | "view";

export interface FirstRunStep {
  readonly id: FirstRunStepId;
  readonly done: boolean;
}

export interface FirstRunState {
  readonly steps: readonly FirstRunStep[];
  /** The app the next step is about: the shared one for "view", else the first live one (null: none live yet). */
  readonly app: AppSummary | null;
  /** The first step not done (null: all done). */
  readonly current: FirstRunStepId | null;
}

/** How long after signing up an account still sees the checklist once it has apps (an older account never does). */
export const FIRST_RUN_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** Shared the way the funnel counts it: visible to the org or the public, or granted to someone besides the owner. */
export function isShared(app: Pick<AppSummary, "visibility" | "grants">): boolean {
  return app.visibility !== "restricted" || app.grants.some((g) => g.role !== "owner");
}

/**
 * Each step is done once it happened (the funnel's first deploy, first share, first viewer visit, from `info`), so
 * deleting or unsharing an app never un-ticks one. The app list ticks deploy and share as soon as they happen, before
 * `info` is fetched again.
 */
export function firstRunState(myApps: readonly AppSummary[], info: FirstRunInfo | null): FirstRunState {
  const live = myApps.filter((a) => a.active_release_id);
  const shared = live.find(isShared) ?? null;
  const steps: FirstRunStep[] = [
    { id: "deploy", done: Boolean(info?.first_deploy_at) || live.length > 0 },
    { id: "share", done: Boolean(info?.first_share_at) || shared !== null },
    { id: "view", done: Boolean(info?.first_viewer_visit) },
  ];
  return { steps, app: shared ?? live[0] ?? null, current: steps.find((s) => !s.done)?.id ?? null };
}

/**
 * Whether to show the checklist: not dismissed and not finished, and either the user has no apps of their own yet or
 * signed up recently (within FIRST_RUN_WINDOW_MS), so long-time users never meet it.
 */
export function showFirstRun(args: {
  readonly state: FirstRunState;
  readonly myAppCount: number;
  readonly info: FirstRunInfo | null;
  readonly dismissed: boolean;
  readonly now: number;
}): boolean {
  if (args.dismissed || args.state.current === null) return false;
  if (args.myAppCount === 0) return true;
  const signedUp = args.info?.signed_up_at ? Date.parse(args.info.signed_up_at) : Number.NaN;
  return Number.isFinite(signedUp) && args.now - signedUp < FIRST_RUN_WINDOW_MS;
}

export function templateRuntimeLabel(t: Pick<TemplateSummary, "runtime">): string {
  if (t.runtime === "static") return "Live in seconds";
  if (t.runtime === "sqlite") return "Database · first deploy takes a few minutes";
  return "Server · first deploy takes a few minutes";
}

const DISMISS_KEY = "easier.firstRun.dismissed";

/** Per browser: a convenience, so it fails quietly (private windows, blocked storage). */
export function firstRunDismissed(): boolean {
  try {
    return globalThis.localStorage?.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissFirstRun(): void {
  try {
    globalThis.localStorage?.setItem(DISMISS_KEY, "1");
  } catch {
    // Not remembered: it shows again next time.
  }
}
