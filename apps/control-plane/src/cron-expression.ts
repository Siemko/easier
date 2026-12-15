/**
 * `[[crons]]` schedules (easier.toml) as EventBridge Scheduler takes them (docs/operations/crons.md). People and agents
 * write the familiar five-field Unix form (`0 9 * * 1-5`), shortcuts (`@daily`), or EventBridge's own `cron(...)` and
 * `rate(...)`; each is checked and turned into the one form EventBridge Scheduler accepts, together with the shortest
 * time between two runs (what a plan's `cron_min_interval_minutes` bounds). One-time `at(...)` schedules aren't crons
 * and are refused.
 *
 * EventBridge's cron has six fields, `minutes hours day-of-month month day-of-week year`, days of the week 1-7 from
 * Sunday, and exactly one of the two day fields must be `?`. Unix cron has five, days of the week 0-7 from Sunday (0
 * and 7 both Sunday), and runs when either restricted day field matches; that "either" has no EventBridge equivalent,
 * so a Unix schedule restricting both is refused rather than run on fewer days than written.
 */

export interface CronSchedule {
  /** As EventBridge Scheduler takes it: `cron(…)` (six fields) or `rate(…)`. */
  readonly expression: string;
  /** IANA time zone the schedule runs in (`UTC` when the cron names none). */
  readonly timezone: string;
  /**
   * The shortest time between two runs, in minutes. For a cron, from its minutes and hours only (as if it ran every
   * day): a cron that runs once a day counts 1440 whatever its day fields say, so restricting days never makes a
   * schedule look more frequent than it is, only (at most) less.
   */
  readonly minIntervalMinutes: number;
}

export type ParsedSchedule =
  { readonly ok: true; readonly schedule: CronSchedule } | { readonly ok: false; readonly error: string };

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const DAY_MINUTES = 24 * 60;

const SHORTCUTS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

class ScheduleError extends Error {}

/**
 * The values a numeric field (minutes, hours, month, year; Unix days of the week) runs at: `*`, `n`, `a-b`, `*\/s`,
 * `a/s` (from a to the end, every s), `a-b/s`, and comma lists of those. `names` maps names (JAN, MON) to numbers.
 */
function expand(
  field: string,
  what: string,
  min: number,
  max: number,
  names?: (name: string) => number | null,
): number[] {
  const value = (raw: string): number => {
    if (/^\d+$/.test(raw)) return Number(raw);
    const named = names?.(raw.toUpperCase());
    if (named !== null && named !== undefined) return named;
    throw new ScheduleError(`${what} '${field}': '${raw}' is not a number${names ? " or a name" : ""}`);
  };
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^([^/]+)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new ScheduleError(`${what} '${field}' is not valid`);
    const range = m[1]!;
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) throw new ScheduleError(`${what} '${field}': a step must be at least 1`);
    let from: number;
    let to: number;
    if (range === "*") {
      from = min;
      to = max;
    } else if (range.includes("-")) {
      const [a, b, ...rest] = range.split("-");
      if (rest.length > 0 || !a || !b) throw new ScheduleError(`${what} '${field}' is not valid`);
      from = value(a);
      to = value(b);
    } else {
      from = value(range);
      // `a/s` runs from a to the end of the range.
      to = m[2] === undefined ? from : max;
    }
    if (from < min || to > max || from > to) {
      throw new ScheduleError(`${what} '${field}' is outside ${min}-${max}`);
    }
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

const monthName = (name: string): number | null => {
  const i = MONTHS.indexOf(name);
  return i < 0 ? null : i + 1;
};

/** The shortest gap between consecutive runs of a day's times, the next day's first run included. */
function shortestGap(minutes: readonly number[], hours: readonly number[]): number {
  const times = hours.flatMap((h) => minutes.map((m) => h * 60 + m)).sort((a, b) => a - b);
  if (times.length <= 1) return DAY_MINUTES;
  let gap = times[0]! + DAY_MINUTES - times[times.length - 1]!;
  for (let i = 1; i < times.length; i++) gap = Math.min(gap, times[i]! - times[i - 1]!);
  return gap;
}

/**
 * EventBridge's day-of-month, handed to it as written once checked: `?`, `*`, `L` (the last day), `LW` (the last
 * weekday), `L-n` (n days before the last, 1-30), `nW` (the weekday nearest day n, 1-31), or days 1-31 with ranges,
 * lists and steps.
 */
function checkAwsDayOfMonth(field: string): void {
  if (field === "?" || field === "*" || field === "L" || field === "LW") return;
  const before = /^L-(\d{1,2})$/.exec(field);
  if (before) {
    const n = Number(before[1]);
    if (n < 1 || n > 30) throw new ScheduleError(`day-of-month '${field}': L-n needs n in 1-30`);
    return;
  }
  const weekday = /^(\d{1,2})W$/.exec(field);
  if (weekday) {
    const n = Number(weekday[1]);
    if (n < 1 || n > 31) throw new ScheduleError(`day-of-month '${field}': nW needs n in 1-31`);
    return;
  }
  expand(field, "day-of-month", 1, 31);
}

/** EventBridge's days of the week: 1-7 from Sunday, or SUN-SAT. */
const awsDayName = (name: string): number | null => {
  const i = DAYS.indexOf(name);
  return i < 0 ? null : i + 1;
};

/**
 * EventBridge's day-of-week, handed to it as written once checked: `?`, `*`, `L` (the last day of the week), `nL`
 * (the last such day of the month), `n#k` (the k-th, 1-5), or days 1-7 / SUN-SAT with ranges, lists and steps.
 */
function checkAwsDayOfWeek(field: string): void {
  if (field === "?" || field === "*" || field === "L") return;
  const day = (raw: string): void => {
    const n = /^\d+$/.test(raw) ? Number(raw) : awsDayName(raw);
    if (n === null || n < 1 || n > 7) {
      throw new ScheduleError(`day-of-week '${field}': '${raw}' is not a day (1-7 from Sunday, or SUN-SAT)`);
    }
  };
  const last = /^([0-9A-Z]{1,3})L$/.exec(field);
  if (last) return day(last[1]!);
  const nth = /^([0-9A-Z]{1,3})#(\d+)$/.exec(field);
  if (nth) {
    day(nth[1]!);
    const k = Number(nth[2]);
    if (k < 1 || k > 5) throw new ScheduleError(`day-of-week '${field}': n#k needs k in 1-5`);
    return;
  }
  expand(field, "day-of-week", 1, 7, awsDayName);
}

function awsCron(fields: readonly string[]): CronSchedule["expression"] {
  return `cron(${fields.join(" ")})`;
}

/** EventBridge's six-field cron, checked; returns it normalized (upper-case names) with its shortest interval. */
function fromAwsCron(body: string): { readonly expression: string; readonly minIntervalMinutes: number } {
  const fields = body.trim().split(/\s+/);
  if (fields.length !== 6) {
    throw new ScheduleError(
      `cron(...) needs 6 fields (minutes hours day-of-month month day-of-week year), not ${fields.length}`,
    );
  }
  const [minutes, hours, dom, month, dow, year] = fields.map((f) => f.toUpperCase()) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const mins = expand(minutes, "minutes", 0, 59);
  const hrs = expand(hours, "hours", 0, 23);
  expand(month, "month", 1, 12, monthName);
  expand(year, "year", 1970, 2199);
  checkAwsDayOfMonth(dom);
  checkAwsDayOfWeek(dow);
  if ((dom === "?") === (dow === "?")) {
    throw new ScheduleError("cron(...) needs '?' in exactly one of day-of-month and day-of-week");
  }
  return { expression: awsCron([minutes, hours, dom, month, dow, year]), minIntervalMinutes: shortestGap(mins, hrs) };
}

/** Unix five-field cron, as EventBridge's six-field one. */
function fromUnixCron(body: string): { readonly expression: string; readonly minIntervalMinutes: number } {
  const fields = body.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new ScheduleError(
      `'${body}' is neither a 5-field cron (minute hour day-of-month month day-of-week) nor cron(...) or rate(...)`,
    );
  }
  const [minutes, hours, dom, month, dow] = fields as [string, string, string, string, string];
  const mins = expand(minutes, "minute", 0, 59);
  const hrs = expand(hours, "hour", 0, 23);
  expand(month, "month", 1, 12, monthName);
  const anyDom = dom === "*" || dom === "?";
  const anyDow = dow === "*" || dow === "?";
  if (!anyDom) expand(dom, "day-of-month", 1, 31);
  let awsDom = anyDom ? "*" : dom;
  let awsDow = "?";
  if (!anyDow) {
    if (!anyDom) {
      throw new ScheduleError(
        `'${body}' restricts both the day of the month and the day of the week; EventBridge can't run "either" — use one of them`,
      );
    }
    // 0-7 from Sunday (7 is Sunday too) → names, which EventBridge reads the same way whatever its numbering.
    const days = new Set(
      expand(dow, "day-of-week", 0, 7, (n) => {
        const i = DAYS.indexOf(n);
        return i < 0 ? null : i;
      }).map((d) => d % 7),
    );
    awsDom = "?";
    awsDow =
      days.size === 7
        ? "*"
        : [...days]
            .sort((a, b) => a - b)
            .map((d) => DAYS[d])
            .join(",");
  }
  return {
    expression: awsCron([minutes, hours, awsDom, month.toUpperCase(), awsDow, "*"]),
    minIntervalMinutes: shortestGap(mins, hrs),
  };
}

function fromRate(body: string): { readonly expression: string; readonly minIntervalMinutes: number } {
  const m = /^\s*(\d+)\s+(minute|minutes|hour|hours|day|days)\s*$/i.exec(body);
  if (!m) throw new ScheduleError(`rate(${body}) must be rate(<number> minutes|hours|days)`);
  const n = Number(m[1]);
  if (n < 1) throw new ScheduleError("rate(...) needs a number of at least 1");
  const unit = m[2]!.toLowerCase().replace(/s$/, "") as "minute" | "hour" | "day";
  const minutes = n * { minute: 1, hour: 60, day: DAY_MINUTES }[unit];
  // EventBridge wants the singular for 1 and the plural otherwise.
  return { expression: `rate(${n} ${unit}${n === 1 ? "" : "s"})`, minIntervalMinutes: minutes };
}

/**
 * Whether `tz` is an IANA time zone this runtime (and so EventBridge, which uses the same database) knows, spelled as
 * the database spells it: `europe/warsaw` and `utc` are refused (the runtime would accept them, EventBridge needn't).
 */
export function isValidTimezone(tz: string): boolean {
  if (!tz || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try {
    // The canonical-spelling check relies on Bun's Intl (JavaScriptCore, what production runs) returning the zone as
    // spelled when it's canonical, aliases included ('Asia/Calcutta' stays as it is). A runtime that collapses aliases
    // to their target (V8 / Node returns some as 'Asia/Kolkata') would refuse valid alias spellings here.
    return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone === tz;
  } catch {
    return false;
  }
}

/** The database's spelling of a time zone written in another case (`europe/warsaw`), or null. */
function canonicalTimezone(tz: string): string | null {
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(tz)) return null;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
    return resolved !== tz && resolved.toLowerCase() === tz.toLowerCase() ? resolved : null;
  } catch {
    return null;
  }
}

/** A cron's `schedule` and `timezone` as EventBridge Scheduler takes them, or why they can't be scheduled. */
export function parseSchedule(schedule: string, timezone?: string): ParsedSchedule {
  try {
    const raw = schedule.trim();
    if (!raw) throw new ScheduleError("the schedule is empty");
    if (raw.length > 256) throw new ScheduleError("the schedule is too long");
    const tz = timezone?.trim() || "UTC";
    if (!isValidTimezone(tz)) {
      const spelled = canonicalTimezone(tz);
      throw new ScheduleError(
        spelled
          ? `time zone '${timezone}' must be spelled '${spelled}'`
          : `'${timezone}' is not a known time zone (e.g. Europe/Warsaw, UTC)`,
      );
    }
    const call = /^(cron|rate|at)\((.*)\)$/i.exec(raw);
    let parsed: { readonly expression: string; readonly minIntervalMinutes: number };
    if (call) {
      const kind = call[1]!.toLowerCase();
      if (kind === "at")
        throw new ScheduleError("one-time at(...) schedules aren't supported; use a cron or rate(...)");
      parsed = kind === "cron" ? fromAwsCron(call[2]!) : fromRate(call[2]!);
    } else {
      parsed = fromUnixCron(SHORTCUTS[raw.toLowerCase()] ?? raw);
    }
    return { ok: true, schedule: { ...parsed, timezone: tz } };
  } catch (err) {
    if (err instanceof ScheduleError) return { ok: false, error: err.message };
    throw err;
  }
}
