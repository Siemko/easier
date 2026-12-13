import type { DbAdapter } from "./db/adapter.ts";
import {
  computeFunnel,
  formatDuration,
  FUNNEL_CHANNELS,
  WEEK_MS,
  weekStart,
  type FunnelReport,
  type Tally,
} from "./funnel.ts";
import { escapeHtml, sendEmail, type Email } from "./mailer.ts";
import { operatorEmails } from "./operators.ts";

/**
 * The weekly activation-funnel email to the operators (docs/operations/funnel.md): last week against the week before.
 * Every control-plane task runs the timer; a week's report is claimed in `scheduled_reports`, so one task sends it.
 * Off while `EASIER_OPERATOR_EMAILS` is empty.
 */

const KIND = "funnel_weekly";
const HOUR = 3_600_000;
/** Sent from Monday 07:00 UTC, for the week that ended at Monday 00:00. */
export const SEND_AFTER_MS = 7 * HOUR;
const MAX_ATTEMPTS = 5;

export interface WeeklyFunnelEmailOptions {
  readonly now?: () => number;
  readonly send?: (email: Email) => Promise<unknown>;
  readonly operators?: () => ReadonlySet<string>;
  /** How long a task holds a week's claim while it computes and sends (default 10 min). */
  readonly claimMs?: number;
  /** Retry delay after a failed send (default 1 h). */
  readonly retryMs?: number;
  /** Timer period (default 15 min) and first run after start (default 1 min). */
  readonly intervalMs?: number;
  readonly firstRunMs?: number;
}

export type TickOutcome = "off" | "not_due" | "taken" | "sent" | "failed";

export class WeeklyFunnelEmail {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;
  private readonly now: () => number;
  private readonly send: (email: Email) => Promise<unknown>;
  private readonly operators: () => ReadonlySet<string>;

  constructor(
    private readonly db: DbAdapter,
    private readonly options: WeeklyFunnelEmailOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.send = options.send ?? sendEmail;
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

  /** Sends last week's email if it's due and no task has sent (or is sending) it. */
  async tick(): Promise<TickOutcome> {
    const operators = this.operators();
    if (operators.size === 0) return "off";
    const now = this.now();
    const weekEnd = weekStart(now);
    if (now < weekEnd + SEND_AFTER_MS) return "not_due";
    const period = new Date(weekEnd - WEEK_MS).toISOString().slice(0, 10);

    await this.db.run(
      "INSERT INTO scheduled_reports (kind, period) VALUES (?, ?) ON CONFLICT (kind, period) DO NOTHING",
      KIND,
      period,
    );
    const claimedUntil = now + (this.options.claimMs ?? 10 * 60_000);
    const { changes } = await this.db.run(
      `UPDATE scheduled_reports SET claimed_until = ?, attempts = attempts + 1
       WHERE kind = ? AND period = ? AND sent_at = 0 AND claimed_until <= ? AND attempts < ?`,
      claimedUntil,
      KIND,
      period,
      now,
      MAX_ATTEMPTS,
    );
    if (changes !== 1) return "taken";
    try {
      const report = await computeFunnel(this.db, { asOf: now, weeks: 2, operators });
      await this.send(weeklyFunnelEmail(report, [...operators].sort()));
      await this.db.run(
        `UPDATE scheduled_reports SET sent_at = ?, claimed_until = 0, last_error = ''
         WHERE kind = ? AND period = ? AND claimed_until = ?`,
        this.now(),
        KIND,
        period,
        claimedUntil,
      );
      console.log(`[funnel] weekly email for the week of ${period} sent to ${operators.size} operator(s)`);
      return "sent";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[funnel] weekly email for the week of ${period} failed: ${message}`);
      await this.db.run(
        `UPDATE scheduled_reports SET claimed_until = ?, last_error = ?
         WHERE kind = ? AND period = ? AND claimed_until = ?`,
        this.now() + (this.options.retryMs ?? HOUR),
        message.slice(0, 500),
        KIND,
        period,
        claimedUntil,
      );
      return "failed";
    }
  }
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
