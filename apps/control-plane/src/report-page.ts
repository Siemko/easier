import { escapeHtml } from "./mailer.ts";

export const USER_REPORT_REASONS = [
  { value: "phishing", label: "Phishing, fake login or credential harvesting" },
  { value: "malware", label: "Malware, scam download or exploit" },
  { value: "impersonation", label: "Brand or person impersonation" },
  { value: "spam", label: "Spam or deceptive content" },
  { value: "other", label: "Other abuse" },
] as const;

export function renderReportAbusePage(params: {
  readonly appId: string;
  readonly appHost: string;
  readonly pagePath: string;
  readonly reason?: string;
  readonly details?: string;
  readonly reporterEmail?: string;
  readonly error?: string;
}): string {
  const selectedReason = params.reason || "phishing";
  const options = USER_REPORT_REASONS.map(
    (r) =>
      `<option value="${escapeHtml(r.value)}"${r.value === selectedReason ? " selected" : ""}>${escapeHtml(r.label)}</option>`,
  ).join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Report abuse · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1.5rem 1rem; box-sizing: border-box; }
    .card { background: #181b24; border: 1px solid #2b3040; border-radius: 14px; padding: 2rem; width: min(480px, 100%); box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
    p { color: #9ca3af; font-size: 0.92rem; line-height: 1.5; margin-top: 0; }
    label { display: block; font-size: 0.85rem; margin-bottom: 0.35rem; color: #d1d5db; font-weight: 500; }
    input, select, textarea { width: 100%; box-sizing: border-box; padding: 0.65rem 0.75rem; border-radius: 8px; border: 1px solid #374151; background: #0f1117; color: #fff; font-size: 0.94rem; margin-bottom: 1rem; font-family: inherit; }
    textarea { min-height: 110px; resize: vertical; }
    button { width: 100%; padding: 0.75rem; border-radius: 8px; border: 0; background: #ef4444; color: #fff; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
    button:hover { background: #dc2626; }
    .err { background: #450a0a; border: 1px solid #ef4444; color: #fecaca; padding: 0.75rem; border-radius: 8px; font-size: 0.88rem; margin-bottom: 1rem; }
    .note { margin-top: 1rem; font-size: 0.8rem; color: #6b7280; line-height: 1.45; }
    .hp { position: absolute; left: -9999px; opacity: 0; height: 0; width: 0; overflow: hidden; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Report abuse</h1>
    <p>Report a phishing page, malware host, or abusive app hosted on Easier. Reports go directly to the Easier operators.</p>
    ${params.error ? `<div class="err" role="alert">${escapeHtml(params.error)}</div>` : ""}
    <form method="POST" action="/report">
      <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
      <input type="hidden" name="path" value="${escapeHtml(params.pagePath)}" />
      <div class="hp" aria-hidden="true">
        <label for="website">Website</label>
        <input id="website" name="website" type="text" tabindex="-1" autocomplete="off" />
      </div>
      <label for="host">App URL or hostname</label>
      <input id="host" name="host" type="text" value="${escapeHtml(params.appHost)}" placeholder="example.apps.easier.sh" ${params.appHost ? "" : "required"} />
      <label for="reason">What is wrong with this app?</label>
      <select id="reason" name="reason">${options}</select>
      <label for="details">Details</label>
      <textarea id="details" name="details" maxlength="2000" placeholder="Describe what you saw (e.g. impersonating Microsoft login, asking for credentials).">${escapeHtml(params.details ?? "")}</textarea>
      <label for="reporter_email">Your email (optional, if you'd like a follow-up)</label>
      <input id="reporter_email" name="reporter_email" type="email" value="${escapeHtml(params.reporterEmail ?? "")}" placeholder="you@example.com" />
      <button type="submit">Submit abuse report</button>
    </form>
    <p class="note">This form is served by Easier's control plane, separate from the app you are reporting.</p>
  </div>
</body>
</html>`;
}

export function renderReportReceivedPage(params: { readonly reportId: string; readonly target: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Report received · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1.5rem 1rem; box-sizing: border-box; }
    .card { background: #181b24; border: 1px solid #2b3040; border-radius: 14px; padding: 2rem; width: min(460px, 100%); box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
    p { color: #9ca3af; font-size: 0.92rem; line-height: 1.5; }
    .ok { background: #064e3b; border: 1px solid #10b981; color: #d1fae5; padding: 0.85rem; border-radius: 8px; font-size: 0.9rem; margin: 1rem 0; }
    code { color: #e5e7eb; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Thank you — report received</h1>
    <div class="ok">
      We've recorded your report${params.target ? ` for <code>${escapeHtml(params.target)}</code>` : ""} and notified the Easier operators.
    </div>
    ${params.reportId ? `<p>Reference ID: <code>${escapeHtml(params.reportId)}</code></p>` : ""}
    <p>You can close this tab now.</p>
  </div>
</body>
</html>`;
}
