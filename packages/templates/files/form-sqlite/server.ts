// A form whose answers are saved in SQLite. Easier signs people in before they reach the app and tells it who they
// are and what they may do (the x-easier-user-email and x-easier-user-role headers), so the form never asks for a
// name or email. Edit FIELDS to change the form.
//
// Who sees what: everyone the app is shared with can send the form; only its owner and editors (the roles you give
// in Easier's Share dialog) see the answers and download them as CSV at /answers.csv. Someone who sends an answer
// sees a thank-you and their own answer, never anyone else's.
//
// The database lives at $EASIER_DB_PATH, on storage that survives restarts and redeploys. Run it locally with
// `EASIER_LOCAL_DEV=1 bun server.ts`: data then goes to .easier-dev/ (which deploys leave out) and you're the owner.
// Without that flag, a request that doesn't say who sent it is an anonymous visitor: it can send the form but never
// sees the answers. Behind Easier the flag does nothing (Easier sets EASIER_APP_ID and EASIER_DB_PATH).
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";

const TITLE = "Team feedback";
const FIELDS = [
  { name: "topic", label: "Topic", type: "select", options: ["Idea", "Bug", "Question", "Kudos"] },
  { name: "message", label: "Your message", type: "textarea" },
] as const;
/** The most answers kept: once reached, the form says it's full (raise it, or download and start a new form). */
const MAX_ANSWERS = 10_000;
/** The most a form post may send (bytes); each field keeps at most MAX_FIELD characters. */
const MAX_BODY = 32 * 1024;
const MAX_FIELD = 4000;
/** The answers page shows the latest ones; the CSV has them all. */
const SHOWN = 50;
const CSV_PAGE = 500;

const port = Number(process.env.PORT || 8080);
let dbPath = process.env.EASIER_DB_PATH;
if (!dbPath) {
  mkdirSync(".easier-dev", { recursive: true });
  dbPath = ".easier-dev/app.db";
}
const db = new Database(dbPath);
db.exec(`CREATE TABLE IF NOT EXISTS answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submitted_by TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  data TEXT NOT NULL
)`);

type Answer = { id: number; submitted_by: string; submitted_at: string; data: string };

/**
 * Local owner mode: only when you ask for it (EASIER_LOCAL_DEV=1) and the app isn't running on Easier, which always
 * sets EASIER_APP_ID and EASIER_DB_PATH. Anywhere else, a request without Easier's headers is an anonymous visitor.
 */
const LOCAL_DEV =
  process.env.EASIER_LOCAL_DEV === "1" && !process.env.EASIER_APP_ID && !process.env.EASIER_DB_PATH;
/** The app Easier runs this as (unset locally): its headers must name this app. */
const APP_ID = process.env.EASIER_APP_ID || null;

/**
 * Who's asking. Behind Easier its headers say so. A request can arrive without them, and then it's an anonymous
 * visitor (never the owner): it can send the form, saved as "anonymous", and sees no answers.
 */
function whoIs(req: Request): { email: string; canSeeAnswers: boolean; signedIn: boolean } {
  const appId = req.headers.get("x-easier-app-id");
  if (!appId && LOCAL_DEV) return { email: "local@example.com", canSeeAnswers: true, signedIn: true };
  // Headers for another app (or none at all) say nothing about this one.
  if (!appId || (APP_ID !== null && appId !== APP_ID)) return { email: "anonymous", canSeeAnswers: false, signedIn: false };
  const email = req.headers.get("x-easier-user-email");
  const role = req.headers.get("x-easier-user-role");
  // A public app's visitors may not be signed in: their answers are saved as "anonymous".
  return { email: email || "anonymous", canSeeAnswers: role === "owner" || role === "editor", signedIn: Boolean(email) };
}

/**
 * Refuses a post sent from another site (cross-site request forgery: a page elsewhere submitting this form with the
 * visitor's sign-in). Browsers say where a request comes from in Sec-Fetch-Site and Origin.
 */
function fromThisSite(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  // Behind Easier, Host is the app's public address.
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || new URL(req.url).host;
  try {
    return new URL(origin).host === host;
  } catch {
    return false; // "null" (a sandboxed page, a redirect) or anything else that isn't a URL
  }
}

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** A CSV cell. One starting like a formula (=, +, -, @, tab, CR) gets a leading ' so a spreadsheet shows it as text. */
const csvCell = (s: unknown) => {
  const text = String(s ?? "");
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
};
const answerData = (a: Answer) => JSON.parse(a.data) as Record<string, string>;
const countAnswers = () => (db.query("SELECT COUNT(*) AS n FROM answers").get() as { n: number }).n;

function fieldHtml(f: (typeof FIELDS)[number]): string {
  const id = `f-${f.name}`;
  const input =
    f.type === "select"
      ? `<select id="${id}" name="${f.name}" required>${f.options.map((o) => `<option>${esc(o)}</option>`).join("")}</select>`
      : `<textarea id="${id}" name="${f.name}" rows="4" maxlength="${MAX_FIELD}" required></textarea>`;
  return `<label for="${id}">${esc(f.label)}</label>${input}`;
}

function answersTable(answers: readonly Answer[]): string {
  const rows = answers
    .map(
      (a) =>
        `<tr><td>${esc(a.submitted_at.slice(0, 16).replace("T", " "))}</td><td>${esc(a.submitted_by)}</td>${FIELDS.map(
          (f) => `<td>${esc(answerData(a)[f.name])}</td>`,
        ).join("")}</tr>`,
    )
    .join("");
  return `<table>
        <thead><tr><th>When (UTC)</th><th>From</th>${FIELDS.map((f) => `<th>${esc(f.label)}</th>`).join("")}</tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
}

interface PageState {
  readonly who: ReturnType<typeof whoIs>;
  /** The latest answers, for the owner and editors (null: not theirs to see). */
  readonly answers: readonly Answer[] | null;
  readonly total: number;
  /** After a post: the visitor's own answer (when signed in), or just a thank-you. */
  readonly saved: { readonly own: Answer | null } | null;
  readonly notice?: string;
}

function page({ who, answers, total, saved, notice }: PageState): string {
  const full = total >= MAX_ANSWERS;
  const identity = who.signedIn
    ? `Signed in as ${esc(who.email)}. Your answers are saved with your email.`
    : "You aren't signed in, so your answers are saved as anonymous.";
  const audience = who.canSeeAnswers
    ? "You can see the answers because you own or edit this app. People you share it with as users can only send the form."
    : "Only the people who run this form (its owner and editors) can see the answers.";
  const thanks = saved
    ? `<div class="panel" role="status"><p class="ok">Saved, thank you!</p>${
        saved.own ? `<p class="muted">Your answer:</p>${answersTable([saved.own])}` : ""
      }</div>`
    : "";
  const results =
    answers === null
      ? ""
      : `<div class="panel">
      <p><strong>${answers.length === 0 ? "No answers yet" : `Latest ${answers.length} of ${total} answers`}</strong> · <a href="/answers.csv">Download all as CSV</a></p>
      ${answersTable(answers)}
    </div>`;
  const form = full
    ? `<div class="panel"><p><strong>This form is full</strong> (${MAX_ANSWERS.toLocaleString("en")} answers), so it isn't taking new ones.</p></div>`
    : `<form method="post" action="/answers">
      ${FIELDS.map(fieldHtml).join("\n      ")}
      <button type="submit">Send</button>
    </form>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(TITLE)}</title>
  <style>
    :root { color-scheme: light dark; --bg: #f8fafc; --fg: #0f172a; --muted: #64748b; --card: #fff; --line: #e2e8f0; --accent: #4f46e5; }
    @media (prefers-color-scheme: dark) { :root { --bg: #0b1020; --fg: #e2e8f0; --muted: #94a3b8; --card: #121a2e; --line: #1e293b; --accent: #818cf8; } }
    body { margin: 0; font: 15px/1.5 system-ui, sans-serif; background: var(--bg); color: var(--fg); }
    main { max-width: 820px; margin: 0 auto; padding: 2rem 1rem 3rem; }
    form, .panel { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1.1rem; margin: 1rem 0; }
    label { display: block; font-weight: 600; margin: 0.6rem 0 0.25rem; }
    select, textarea { width: 100%; box-sizing: border-box; font: inherit; padding: 0.5rem; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); }
    button { margin-top: 0.9rem; font: inherit; font-weight: 600; padding: 0.55rem 1rem; border: 0; border-radius: 8px; background: var(--accent); color: #fff; cursor: pointer; }
    .muted { color: var(--muted); }
    .ok { color: #16a34a; font-weight: 600; }
    .warn { color: #b45309; font-weight: 600; }
    .panel { overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
    th, td { text-align: left; padding: 0.4rem 0.5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
    a { color: var(--accent); }
  </style>
</head>
<body>
  <main>
    <h1>${esc(TITLE)}</h1>
    <p class="muted">${identity} ${audience}</p>
    ${notice ? `<p class="warn" role="alert">${esc(notice)}</p>` : ""}
    ${thanks}
    ${form}
    ${results}
  </main>
</body>
</html>`;
}

const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

function renderPage(req: Request, extra: Pick<PageState, "saved" | "notice"> = { saved: null }, status = 200): Response {
  const who = whoIs(req);
  const answers = who.canSeeAnswers
    ? (db.query("SELECT * FROM answers ORDER BY id DESC LIMIT ?").all(SHOWN) as Answer[])
    : null;
  return html(page({ who, answers, total: countAnswers(), ...extra }), status);
}

/** Every answer as CSV, read a page at a time (the table can be large). */
function answersCsv(): Response {
  const encoder = new TextEncoder();
  const header = ["submitted_at", "submitted_by", ...FIELDS.map((f) => f.name)].map(csvCell).join(",");
  let lastId = 0;
  let headerSent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(encoder.encode(`${header}\n`));
        return;
      }
      const batch = db.query("SELECT * FROM answers WHERE id > ? ORDER BY id LIMIT ?").all(lastId, CSV_PAGE) as Answer[];
      if (batch.length === 0) return controller.close();
      lastId = batch[batch.length - 1]!.id;
      const lines = batch.map((a) =>
        [a.submitted_at, a.submitted_by, ...FIELDS.map((f) => answerData(a)[f.name])].map(csvCell).join(","),
      );
      controller.enqueue(encoder.encode(`${lines.join("\n")}\n`));
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="answers.csv"' },
  });
}

Bun.serve({
  port,
  // Bun refuses bigger bodies outright; the check below gives a friendlier answer when the size is announced.
  maxRequestBodySize: MAX_BODY * 2,
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/answers" && req.method === "POST") {
      if (!fromThisSite(req)) return new Response("This form only accepts answers sent from its own page.", { status: 403 });
      if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) {
        return renderPage(req, { saved: null, notice: "That answer is too long to save. Shorten it and send it again." }, 413);
      }
      if (countAnswers() >= MAX_ANSWERS) return renderPage(req, { saved: null }, 507);
      const form = await req.formData();
      const data: Record<string, string> = {};
      for (const f of FIELDS) data[f.name] = String(form.get(f.name) ?? "").slice(0, MAX_FIELD);
      const who = whoIs(req);
      db.query("INSERT INTO answers (submitted_by, submitted_at, data) VALUES (?, ?, ?)").run(
        who.email,
        new Date().toISOString(),
        JSON.stringify(data),
      );
      // After a post, back to the page (so a reload doesn't send the answer twice).
      return new Response(null, { status: 303, headers: { Location: "/?saved=1" } });
    }

    if (url.pathname === "/answers.csv" && req.method === "GET") {
      if (!whoIs(req).canSeeAnswers) return new Response("Only this form's owner and editors can download its answers.", { status: 403 });
      return answersCsv();
    }

    if (url.pathname === "/" && req.method === "GET") {
      const who = whoIs(req);
      // Someone who just sent an answer sees it (signed in: their latest; anonymous ones can't be told apart).
      const own =
        url.searchParams.has("saved") && who.signedIn
          ? ((db.query("SELECT * FROM answers WHERE submitted_by = ? ORDER BY id DESC LIMIT 1").get(who.email) as Answer | null) ?? null)
          : null;
      return renderPage(req, { saved: url.searchParams.has("saved") ? { own } : null });
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(
  `${TITLE} listening on :${port}${
    LOCAL_DEV ? " (local dev: you're the owner)" : APP_ID ? "" : " (run with EASIER_LOCAL_DEV=1 to see the answers locally)"
  }`,
);
