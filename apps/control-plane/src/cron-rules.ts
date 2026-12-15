import { createHash } from "node:crypto";
import type { EasierManifest } from "@easier/schema";
import { type CronSchedule, parseSchedule } from "./cron-expression.ts";
import { DomainError } from "./errors.ts";

/** A `[[crons]]` entry of easier.toml, as stored in the app's manifest. */
export type CronRule = NonNullable<EasierManifest["crons"]>[number];

/** A cron that can be scheduled: its rule and the schedule EventBridge Scheduler takes. */
export interface ScheduledCron {
  readonly rule: CronRule;
  readonly schedule: CronSchedule;
}

/** A release's crons, beyond this, are refused (each is a schedule, and the IAP matches requests against all of them). */
export const MAX_CRONS_PER_APP = 50;
const MAX_NAME_LENGTH = 64;
const MAX_PATH_LENGTH = 512;

/**
 * Why a cron's path can't be called, or null. A cron is a signed POST to a path of the app's own origin: one absolute
 * path, no `//` (which a URL parser reads as another host), backslashes, `@`, `..`, query, fragment, or whitespace. The
 * IAP matches the request's cleaned path against it exactly, so a path that cleaning changes would never match.
 */
export function cronPathError(path: string): string | null {
  if (typeof path !== "string" || !path.startsWith("/")) return "must start with /";
  if (path.length > MAX_PATH_LENGTH) return `is longer than ${MAX_PATH_LENGTH} characters`;
  if (path.startsWith("//") || path.includes("//")) return "must not contain //";
  if (/[\\@?#\s]/.test(path) || /[\u0000-\u001f\u007f]/.test(path)) {
    return "must not contain a backslash, @, ?, #, whitespace or control characters";
  }
  if (path.split("/").some((seg) => seg === "." || seg === "..")) return "must not contain . or .. segments";
  // Encoded dots, slashes and backslashes: a server that decodes them would read another path than the IAP checked.
  if (/%(2e|2f|5c)/i.test(path)) return "must not contain percent-encoded ., / or \\ (%2e, %2f, %5c)";
  return null;
}

/**
 * The EventBridge schedule's name for an app's cron: unique per (app, cron), within Scheduler's 64 characters of
 * `[0-9a-zA-Z-_.]`, readable by operators (it starts with the app's id).
 */
export function scheduleNameFor(appId: string, cronName: string): string {
  const digest = createHash("sha256").update(cronName).digest("hex").slice(0, 16);
  return `${appId.replace(/[^0-9a-zA-Z_.-]/g, "-").slice(0, 40)}.${digest}`;
}

/**
 * Checks a release's `[[crons]]` for scheduling (names unique, paths callable, schedules EventBridge takes) and returns
 * them with their schedules; refuses the deploy (422 `invalid_cron`) with every problem listed otherwise.
 */
export function checkCrons(crons: readonly CronRule[] | undefined): ScheduledCron[] {
  const list = crons ?? [];
  const problems: string[] = [];
  if (list.length > MAX_CRONS_PER_APP)
    problems.push(`at most ${MAX_CRONS_PER_APP} [[crons]] per app (${list.length} given)`);
  const seen = new Set<string>();
  const out: ScheduledCron[] = [];
  for (const rule of list.slice(0, MAX_CRONS_PER_APP)) {
    const label = `[[crons]] '${rule.name}'`;
    if (!rule.name.trim() || rule.name.length > MAX_NAME_LENGTH || /[\u0000-\u001f\u007f/]/.test(rule.name)) {
      problems.push(`${label}: a name needs 1-${MAX_NAME_LENGTH} characters, without / or control characters`);
      continue;
    }
    if (seen.has(rule.name)) {
      problems.push(`${label}: the name is used twice`);
      continue;
    }
    seen.add(rule.name);
    const pathError = cronPathError(rule.path);
    if (pathError) problems.push(`${label}: path '${rule.path}' ${pathError}`);
    const parsed = parseSchedule(rule.schedule, rule.timezone);
    if (!parsed.ok) problems.push(`${label}: schedule '${rule.schedule}': ${parsed.error}`);
    if (!pathError && parsed.ok) out.push({ rule, schedule: parsed.schedule });
  }
  if (problems.length > 0) {
    throw new DomainError(
      "invalid_cron",
      422,
      `easier.toml [[crons]] can't be scheduled:\n- ${problems.join("\n- ")}`,
      {
        problems,
      },
    );
  }
  return out;
}

/**
 * The schedulable crons of a stored manifest, skipping (not refusing) what can't be scheduled: an app deployed before
 * the checks, or while scheduling was off, keeps running; its invalid crons just aren't scheduled.
 */
export function schedulableCrons(crons: readonly CronRule[] | undefined): ScheduledCron[] {
  const out: ScheduledCron[] = [];
  const seen = new Set<string>();
  for (const rule of (crons ?? []).slice(0, MAX_CRONS_PER_APP)) {
    if (typeof rule?.name !== "string" || typeof rule.path !== "string" || typeof rule.schedule !== "string") continue;
    if (seen.has(rule.name) || !rule.name.trim() || rule.name.length > MAX_NAME_LENGTH) continue;
    seen.add(rule.name);
    if (cronPathError(rule.path)) continue;
    const parsed = parseSchedule(rule.schedule, rule.timezone);
    if (parsed.ok) out.push({ rule, schedule: parsed.schedule });
  }
  return out;
}
