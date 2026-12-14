import { escapeHtml, sendEmail, type Email } from "./mailer.ts";
import { operatorEmails } from "./operators.ts";
import type { AbuseReportRecord } from "./store/records.ts";

export type EmailSender = (msg: Email) => Promise<"ses" | "resend" | null>;

export interface NotifyResult {
  readonly delivered: boolean;
  readonly provider: "ses" | "resend" | "console" | "none";
  readonly recipients: readonly string[];
  readonly error?: string;
}

/**
 * Emails all configured operators (`EASIER_OPERATOR_EMAILS`) about an abuse report (from a reporter or the deploy-time
 * scanner). Outside production without a mail provider, prints to the console like magic links. Never throws: delivery
 * outcome is recorded on the report row so reporting still succeeds if mail is temporarily unavailable.
 */
export async function notifyOperatorsOfAbuseReport(
  report: AbuseReportRecord,
  options: { readonly webOrigin: string; readonly send?: EmailSender } = { webOrigin: "https://www.easier.sh" },
): Promise<NotifyResult> {
  const recipients = [...operatorEmails()];
  if (recipients.length === 0) {
    console.log(
      `[easier-abuse] Report ${report.id} (${report.source}/${report.reason}) on ${report.app_hostname || report.app_slug || "unknown app"} — no EASIER_OPERATOR_EMAILS configured`,
    );
    return { delivered: false, provider: "none", recipients: [] };
  }

  const target = report.app_hostname || report.app_slug || report.app_id || "unknown app";
  const prefix = report.source === "scanner" ? "[Easier scan]" : "[Easier abuse]";
  const subject = `${prefix} ${report.reason} report on ${target} (${report.id})`;
  const opsUrl = `${options.webOrigin.replace(/\/$/, "")}/ops/abuse`;

  const lines = [
    `Report ID: ${report.id}`,
    `Source: ${report.source}`,
    `Reason: ${report.reason}`,
    `App: ${report.app_slug || "(unresolved)"} (${report.app_id || "—"})`,
    `Host: ${report.app_hostname || "—"}`,
    `Owner: ${report.owner_email || "—"}`,
    ...(report.page_path ? [`Page path: ${report.page_path}`] : []),
    ...(report.reporter_email ? [`Reporter: ${report.reporter_email}`] : []),
    "",
    "Details:",
    report.details || "(none)",
    "",
    `Review in dashboard: ${opsUrl}`,
    ...(report.app_id
      ? [
          `Quarantine via ops script: bun scripts/ops/abuse.ts quarantine ${report.app_slug || report.app_id} --operator <you> --reason "report ${report.id}"`,
        ]
      : []),
    ...(report.owner_email
      ? [
          `Suspend owner via ops script: bun scripts/ops/abuse.ts suspend ${report.owner_email} --operator <you> --reason "report ${report.id}"`,
        ]
      : []),
  ];
  const text = lines.join("\n");
  const html = `
    <div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#111827;">
      <h2 style="margin:0 0 12px;">${escapeHtml(prefix)} ${escapeHtml(report.reason)} on <code>${escapeHtml(target)}</code></h2>
      <table style="border-collapse:collapse;width:100%;font-size:14px;margin-bottom:16px;">
        <tr><td style="padding:4px 8px 4px 0;color:#6b7280;">Report ID</td><td><code>${escapeHtml(report.id)}</code></td></tr>
        <tr><td style="padding:4px 8px 4px 0;color:#6b7280;">Source</td><td>${escapeHtml(report.source)}</td></tr>
        <tr><td style="padding:4px 8px 4px 0;color:#6b7280;">App</td><td>${escapeHtml(report.app_slug || "(unresolved)")} (${escapeHtml(report.app_id || "—")})</td></tr>
        <tr><td style="padding:4px 8px 4px 0;color:#6b7280;">Host</td><td>${escapeHtml(report.app_hostname || "—")}</td></tr>
        <tr><td style="padding:4px 8px 4px 0;color:#6b7280;">Owner</td><td>${escapeHtml(report.owner_email || "—")}</td></tr>
        ${report.page_path ? `<tr><td style="padding:4px 8px 4px 0;color:#6b7280;">Page path</td><td><code>${escapeHtml(report.page_path)}</code></td></tr>` : ""}
        ${report.reporter_email ? `<tr><td style="padding:4px 8px 4px 0;color:#6b7280;">Reporter</td><td>${escapeHtml(report.reporter_email)}</td></tr>` : ""}
      </table>
      <div style="background:#f3f4f6;border-radius:8px;padding:12px 14px;font-size:14px;white-space:pre-wrap;">${escapeHtml(report.details || "(no details provided)")}</div>
      <p style="margin:20px 0 0;">
        <a href="${escapeHtml(opsUrl)}" style="display:inline-block;background:#111827;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:600;">
          Open Trust &amp; Safety queue
        </a>
      </p>
    </div>
  `;

  try {
    const send = options.send ?? sendEmail;
    const provider = await send({ to: recipients, subject, html, text });
    if (provider) return { delivered: true, provider, recipients };
    console.log(`\n[easier-abuse] Operator email (${recipients.join(", ")}):\n  Subject: ${subject}\n${text}\n`);
    return { delivered: true, provider: "console", recipients };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[easier-abuse] Failed to email operators for report ${report.id}:`, err);
    return { delivered: false, provider: "none", recipients, error: message };
  }
}

/** Emails operators when a free-plan user requests approval to share apps publicly (or org-wide on a consumer domain). */
export async function notifyOperatorsOfPublicSharingRequest(
  input: {
    readonly userId: string;
    readonly email: string;
    readonly orgDomain: string;
    readonly note: string;
    readonly appCount: number;
  },
  options: { readonly webOrigin: string; readonly send?: EmailSender } = { webOrigin: "https://www.easier.sh" },
): Promise<NotifyResult> {
  const recipients = [...operatorEmails()];
  if (recipients.length === 0) {
    console.log(
      `[easier-abuse] Public-sharing review requested by ${input.email} (${input.userId}) — no EASIER_OPERATOR_EMAILS configured`,
    );
    return { delivered: false, provider: "none", recipients: [] };
  }

  const opsUrl = `${options.webOrigin.replace(/\/$/, "")}/ops/abuse`;
  const subject = `[Easier review] Public sharing requested by ${input.email}`;
  const text = [
    `Account: ${input.email} (${input.userId})`,
    `Domain: ${input.orgDomain}`,
    `Active apps: ${input.appCount}`,
    ...(input.note ? ["", "Note from user:", input.note] : []),
    "",
    `Approve in dashboard: ${opsUrl}`,
    `Or via ops script: bun scripts/ops/abuse.ts approve-public ${input.email} --operator <you> --reason "reviewed"`,
  ].join("\n");
  const html = `
    <div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#111827;">
      <h2 style="margin:0 0 12px;">Public-sharing review requested</h2>
      <p style="margin:0 0 12px;"><strong>${escapeHtml(input.email)}</strong> (<code>${escapeHtml(input.userId)}</code>, ${input.appCount} active app(s)) asked to enable public sharing.</p>
      ${input.note ? `<div style="background:#f3f4f6;border-radius:8px;padding:12px 14px;font-size:14px;white-space:pre-wrap;margin-bottom:16px;">${escapeHtml(input.note)}</div>` : ""}
      <p style="margin:16px 0 0;">
        <a href="${escapeHtml(opsUrl)}" style="display:inline-block;background:#111827;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:600;">
          Review in dashboard
        </a>
      </p>
    </div>
  `;

  try {
    const send = options.send ?? sendEmail;
    const provider = await send({ to: recipients, subject, html, text });
    if (provider) return { delivered: true, provider, recipients };
    console.log(`\n[easier-abuse] Operator email (${recipients.join(", ")}):\n  Subject: ${subject}\n${text}\n`);
    return { delivered: true, provider: "console", recipients };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[easier-abuse] Failed to email operators for public-sharing review (${input.email}):`, err);
    return { delivered: false, provider: "none", recipients, error: message };
  }
}
