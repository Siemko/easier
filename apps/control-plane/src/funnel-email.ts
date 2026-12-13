import { randomBytes } from "node:crypto";
import type { DbAdapter, DbQueries } from "./db/adapter.ts";
import {
  computeFunnel,
  formatDuration,
  FUNNEL_CHANNELS,
  WEEK_MS,
  weekStart,
  type FunnelReport,
  type Tally,
} from "./funnel.ts";
import { EmailRejectedError, escapeHtml, sendEmail, type Email } from "./mailer.ts";
import { operatorEmails } from "./operators.ts";

/**
 * The weekly activation-funnel email to the operators (docs/operations/funnel.md): last week against the week before.
 * Every control-plane task runs the timer; each week's row in `scheduled_reports` makes delivery at most once:
 *
 * - '' (due) → 'sending', claimed by one task, BEFORE the email goes to SES; nobody else claims a row in that state.
 * - 'sending' → 'sent' once SES accepted it.
 * - 'sending' → 'retry' when SES refused it (a 4xx answer, nothing sent): claimable again after the retry delay.
 * - 'sending' → 'uncertain' when the outcome is unknown (a timeout, no answer, or the email went out but recording it
 *   failed): never sent again automatically; an operator checks and resends (scripts/ops/funnel.ts --send --force).
 *
 * A task that dies mid-send leaves the row 'sending' (also never resent). Off while `EASIER_OPERATOR_EMAILS` is empty.
 */

const KIND = "funnel_weekly";
const HOUR = 3_600_000;
/** Sent from Monday 07:00 UTC, for the week that ended at Monday 00:00. */
export const SEND_AFTER_MS = 7 * HOUR;
const MAX_ATTEMPTS = 5;
const SEND_TIMEOUT_MS = 30_000;

export type WeekState = "" | "sending" | "sent" | "retry" | "uncertain";

export interface WeeklyFunnelEmailOptions {
  readonly now?: () => number;
  readonly send?: (email: Email) => Promise<unknown>;
  readonly operators?: () => ReadonlySet<string>;
  /** How long a send may take before its outcome counts as unknown (default 30 s). */
  readonly sendTimeoutMs?: number;
  /** Retry delay after SES refused the email (default 1 h). */
  readonly retryMs?: number;
  /** Timer period (default 15 min) and first run after start (default 1 min). */
  readonly intervalMs?: number;
  readonly firstRunMs?: number;
}

export type TickOutcome = "off" | "not_due" | "taken" | "sent" | "failed" | "uncertain";

/** Through the magic-link mailer, in one attempt (no SDK retry that could deliver twice); printed without a provider. */
async function sendOnce(email: Email): Promise<void> {
  const provider = await sendEmail(email, { once: true });
  if (!provider) console.log(`[funnel] no email provider configured; the weekly email:\n${email.text}`);
}

/** The week a report sent at `now` covers: the last complete one (its Monday, YYYY-MM-DD). */
export function reportPeriod(now: number): string {
  return new Date(weekStart(now) - WEEK_MS).toISOString().slice(0, 10);
}

export interface WeekStatus {
  readonly state: WeekState;
  readonly attempts: number;
  readonly sentAt: number;
  readonly lastError: string;
}

export async function weekStatus(q: DbQueries, period: string): Promise<WeekStatus | null> {
  const row = await q.get<Record<string, unknown>>(
    "SELECT state, attempts, sent_at, last_error FROM scheduled_reports WHERE kind = ? AND period = ?",
    KIND,
    period,
  );
  return row
    ? {
        state: String(row["state"] ?? "") as WeekState,
        attempts: Number(row["attempts"] ?? 0),
        sentAt: Number(row["sent_at"] ?? 0),
        lastError: String(row["last_error"] ?? ""),
      }
    : null;
}

export function describeWeekStatus(period: string, status: WeekStatus | null): string {
  const s = status ?? { state: "" as WeekState, attempts: 0, sentAt: 0, lastError: "" };
  // Written by a version without delivery states: sent.
  switch (s.sentAt > 0 && s.state === "" ? "sent" : s.state) {
    case "sent":
      return `Week of ${period}: sent ${new Date(s.sentAt).toISOString()}`;
    case "sending":
      return `Week of ${period}: being sent, or a task stopped while sending it (never resent automatically)`;
    case "uncertain":
      return `Week of ${period}: UNCERTAIN, it may or may not have gone (${s.lastError}); check, then --send --force`;
    case "retry":
      return `Week of ${period}: refused ${s.attempts} time(s), retried later (${s.lastError})`;
    default:
      return `Week of ${period}: not sent yet`;
  }
}

/**
 * Sends the week's email under the claim this caller holds (`state = 'sending'`, `claimed_by`), and records how it
 * went. Never throws.
 */
async function deliver(
  db: DbAdapter,
  claim: { readonly period: string; readonly claimant: string; readonly now: number },
  options: {
    readonly operators: ReadonlySet<string>;
    readonly send: (email: Email) => Promise<unknown>;
    readonly sendTimeoutMs: number;
    readonly retryMs: number;
    readonly clock: () => number;
  },
): Promise<"sent" | "failed" | "uncertain"> {
  const { period, claimant } = claim;
  const where = "WHERE kind = ? AND period = ? AND claimed_by = ? AND state = 'sending'";
  const settle = (state: "retry" | "uncertain", error: string, retryAt = 0) =>
    db.run(
      `UPDATE scheduled_reports SET state = '${state}', claimed_until = ?, last_error = ? ${where}`,
      retryAt,
      error.slice(0, 500),
      KIND,
      period,
      claimant,
    );
  const log = (outcome: string) => console.log(`[funnel] weekly email for the week of ${period}: ${outcome}`);

  let email: Email;
  try {
    const report = await computeFunnel(db, { asOf: claim.now, weeks: 2, operators: options.operators });
    email = weeklyFunnelEmail(report, [...options.operators].sort());
  } catch (err) {
    // Nothing was sent: retry later.
    const message = err instanceof Error ? err.message : String(err);
    log(`the report failed (${message}); retrying later`);
    await settle("retry", `report: ${message}`, options.clock() + options.retryMs).catch(() => {});
    return "failed";
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      options.send(email),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`the send timed out after ${options.sendTimeoutMs} ms`)),
          options.sendTimeoutMs,
        );
      }),
    ]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof EmailRejectedError) {
      log(`refused (${message}); retrying later`);
      await settle("retry", message, options.clock() + options.retryMs).catch((e) =>
        console.error("[funnel] recording a refused weekly email failed:", e),
      );
      return "failed";
    }
    console.error(
      `[funnel] WARNING: the weekly email for the week of ${period} may or may not have been sent (${message}); ` +
        "it won't be resent automatically: check, then scripts/ops/funnel.ts --send --force",
    );
    await settle("uncertain", message).catch((e) => console.error("[funnel] recording an uncertain weekly email failed:", e));
    return "uncertain";
  } finally {
    clearTimeout(timer);
  }

  try {
    await db.run(
      `UPDATE scheduled_reports SET state = 'sent', sent_at = ?, claimed_until = 0, last_error = '' ${where}`,
      options.clock(),
      KIND,
      period,
      claimant,
    );
  } catch (err) {
    const message = `sent, but recording it failed: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`[funnel] WARNING: the weekly email for the week of ${period} was ${message}; it won't be resent`);
    // Best effort: if this fails too, the row stays 'sending', which is never resent either.
    await settle("uncertain", message).catch(() => {});
    return "uncertain";
  }
  log(`sent to ${options.operators.size} operator(s)`);
  return "sent";
}

const claimantId = (who: string) => `${who}:${process.pid}:${randomBytes(4).toString("hex")}`;

async function ensureRow(db: DbQueries, period: string): Promise<void> {
  await db.run(
    "INSERT INTO scheduled_reports (kind, period) VALUES (?, ?) ON CONFLICT (kind, period) DO NOTHING",
    KIND,
    period,
  );
}

export class WeeklyFunnelEmail {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;
  private readonly now: () => number;
  private readonly send: (email: Email) => Promise<unknown>;
  private readonly operators: () => ReadonlySet<string>;
  private readonly claimant = claimantId("task");

  constructor(
    private readonly db: DbAdapter,
    private readonly options: WeeklyFunnelEmailOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.send = options.send ?? sendOnce;
    this.operators = options.operators ?? (() => operatorEmails());
  }

  start(): void {
    if (this.operators().size === 0) {
      console.log("[funnel] weekly email off (EASIER_OPERATOR_EMAILS is empty)");
      return;
    }
    const schedule = (delay: number) => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        this.running = this.tick()
          .catch((err) => console.error("[funnel] weekly email tick failed:", err))
          .finally(() => schedule(this.options.intervalMs ?? 15 * 60_000));
      }, delay);
      this.timer.unref?.();
    };
    schedule(this.options.firstRunMs ?? 60_000);
  }

  async stop(timeoutMs: number): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.running) await Promise.race([this.running, Bun.sleep(timeoutMs)]);
  }

  /** Sends last week's email if it's due and no task has claimed it (see the states above). */
  async tick(): Promise<TickOutcome> {
    const operators = this.operators();
    if (operators.size === 0) return "off";
    const now = this.now();
    if (now < weekStart(now) + SEND_AFTER_MS) return "not_due";
    const period = reportPeriod(now);
    const sendTimeoutMs = this.options.sendTimeoutMs ?? SEND_TIMEOUT_MS;

    await ensureRow(this.db, period);
    const { changes } = await this.db.run(
      `UPDATE scheduled_reports SET state = 'sending', claimed_by = ?, claimed_until = ?, attempts = attempts + 1
       WHERE kind = ? AND period = ? AND state IN ('', 'retry') AND sent_at = 0 AND claimed_until <= ? AND attempts < ?`,
      this.claimant,
      now + sendTimeoutMs,
      KIND,
      period,
      now,
      MAX_ATTEMPTS,
    );
    if (changes !== 1) return "taken";
    return deliver(
      this.db,
      { period, claimant: this.claimant, now },
      { operators, send: this.send, sendTimeoutMs, retryMs: this.options.retryMs ?? HOUR, clock: this.now },
    );
  }
}

/**
 * An operator's send of last week's email (scripts/ops/funnel.ts --send): refused while the week is sent, being sent or
 * uncertain, unless `force` (after checking the operators didn't get it). Uses the same claim as the timer.
 */
export async function sendWeeklyFunnelEmailNow(
  db: DbAdapter,
  options: {
    readonly now: number;
    readonly operators: ReadonlySet<string>;
    readonly force: boolean;
    readonly send?: (email: Email) => Promise<unknown>;
    readonly sendTimeoutMs?: number;
  },
): Promise<{ readonly outcome: "sent" | "failed" | "uncertain" | "refused"; readonly period: string; readonly state?: WeekState }> {
  const period = reportPeriod(options.now);
  if (options.operators.size === 0) return { outcome: "refused", period };
  await ensureRow(db, period);
  const claimant = claimantId("ops-script");
  const { changes } = await db.run(
    `UPDATE scheduled_reports SET state = 'sending', claimed_by = ?, claimed_until = ?, attempts = attempts + 1
     WHERE kind = ? AND period = ? AND (? = 1 OR (state IN ('', 'retry') AND sent_at = 0))`,
    claimant,
    options.now + (options.sendTimeoutMs ?? SEND_TIMEOUT_MS),
    KIND,
    period,
    options.force ? 1 : 0,
  );
  if (changes !== 1) return { outcome: "refused", period, state: (await weekStatus(db, period))?.state ?? "" };
  const outcome = await deliver(
    db,
    { period, claimant, now: options.now },
    {
      operators: options.operators,
      send: options.send ?? sendOnce,
      sendTimeoutMs: options.sendTimeoutMs ?? SEND_TIMEOUT_MS,
      retryMs: HOUR,
      clock: Date.now,
    },
  );
  return { outcome, period };
}

interface Row {
  readonly label: string;
  readonly last: string;
  readonly previous: string;
  readonly change: string;
}

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const day7 = (t: Tally) =>
  t.day7.eligible === 0 ? "–" : `${t.day7.active}/${t.day7.eligible} (${Math.round((100 * t.day7.active) / t.day7.eligible)}%)`;

function rows(last: Tally, previous: Tally): Row[] {
  const count = (label: string, pick: (t: Tally) => number): Row => ({
    label,
    last: String(pick(last)),
    previous: String(pick(previous)),
    change: signed(pick(last) - pick(previous)),
  });
  const duration = (label: string, pick: (t: Tally) => number | null): Row => ({
    label,
    last: formatDuration(pick(last)),
    previous: formatDuration(pick(previous)),
    change: "",
  });
  return [
    count("Sign-ups", (t) => t.signups),
    count("First deploys", (t) => t.deployed),
    count("First shares", (t) => t.shared),
    count("First viewer visits", (t) => t.viewerVisited),
    { label: "Active on day 7", last: day7(last), previous: day7(previous), change: "" },
    count("First shared URLs", (t) => t.sharedUrl.fromSignup.n),
    duration("  deploy start → URL, median", (t) => t.sharedUrl.fromDeployStart.p50Ms),
    duration("  deploy start → URL, p90", (t) => t.sharedUrl.fromDeployStart.p90Ms),
    duration("  sign-up → URL, median", (t) => t.sharedUrl.fromSignup.p50Ms),
    duration("  sign-up → URL, p90", (t) => t.sharedUrl.fromSignup.p90Ms),
  ];
}

/** The email for the report's last week against the one before (a report of 2 weeks or more). Aggregates only. */
export function weeklyFunnelEmail(report: FunnelReport, to: readonly string[]): Email {
  const last = report.weekly.at(-1)!;
  const previous = report.weekly.at(-2) ?? last;
  const table = rows(last, previous);
  const channels = FUNNEL_CHANNELS.flatMap((ch) => {
    const t = last.byChannel[ch];
    return t && t.deployed > 0 ? [`${ch} ${t.deployed}`] : [];
  });
  const channelLine = `First deploys last week by channel: ${channels.length ? channels.join(", ") : "none"}`;
  const note =
    "Each user's first, counted in the week it happened (UTC, Monday to Monday); day 7: users whose day-7 window " +
    `closed that week. Excluded: ${report.excludedAccounts} account(s) (smoke, service accounts, operators). ` +
    "Definitions: docs/operations/funnel.md";
  const subject = `Easier activation funnel: week of ${last.week}`;

  const width = Math.max(...table.map((r) => r.label.length));
  const text = [
    `Easier activation funnel, week of ${last.week} vs the week of ${previous.week}`,
    "",
    `${"".padEnd(width)}  ${"last week".padStart(10)}  ${"previous".padStart(10)}  ${"change".padStart(6)}`,
    ...table.map(
      (r) => `${r.label.padEnd(width)}  ${r.last.padStart(10)}  ${r.previous.padStart(10)}  ${r.change.padStart(6)}`.trimEnd(),
    ),
    "",
    channelLine,
    "",
    note,
    "",
  ].join("\n");

  const cell = (s: string, align = "right") => `<td style="padding:4px 12px;text-align:${align};">${escapeHtml(s)}</td>`;
  const html = `
    <div style="font-family:system-ui,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#111827;">
      <h2 style="margin:0 0 12px;">Activation funnel, week of ${escapeHtml(last.week)}</h2>
      <table style="border-collapse:collapse;font-size:14px;">
        <tr style="color:#6b7280;">${cell("", "left")}${cell("last week")}${cell(`week of ${previous.week}`)}${cell("change")}</tr>
        ${table.map((r) => `<tr>${cell(r.label, "left")}${cell(r.last)}${cell(r.previous)}${cell(r.change)}</tr>`).join("\n        ")}
      </table>
      <p style="font-size:14px;">${escapeHtml(channelLine)}</p>
      <p style="color:#6b7280;font-size:12px;line-height:1.5;">${escapeHtml(note)}</p>
    </div>
  `;
  return { to, subject, text, html };
}
