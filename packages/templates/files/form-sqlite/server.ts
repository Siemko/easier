// A form whose answers are saved in SQLite. Easier signs people in before they reach the app and tells it who they
// are (the x-easier-user-email header), so the form never asks for a name or email. Edit FIELDS to change the form.
//
// The database lives at $EASIER_DB_PATH, on storage that survives restarts and redeploys. Answers download as CSV at
// /answers.csv. Run it locally with `bun server.ts` (data then goes to .easier-dev/, which deploys leave out).
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";

const TITLE = "Team feedback";
const FIELDS = [
  { name: "topic", label: "Topic", type: "select", options: ["Idea", "Bug", "Question", "Kudos"] },
  { name: "message", label: "Your message", type: "textarea" },
] as const;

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

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const csvCell = (s: unknown) => `"${String(s ?? "").replace(/"/g, '""')}"`;

function fieldHtml(f: (typeof FIELDS)[number]): string {
  const id = `f-${f.name}`;
  const input =
    f.type === "select"
      ? `<select id="${id}" name="${f.name}" required>${f.options.map((o) => `<option>${esc(o)}</option>`).join("")}</select>`
      : `<textarea id="${id}" name="${f.name}" rows="4" maxlength="4000" required></textarea>`;
  return `<label for="${id}">${esc(f.label)}</label>${input}`;
}

function page(viewer: string, answers: Answer[], saved: boolean): string {
  const rows = answers
    .map((a) => {
      const data = JSON.parse(a.data) as Record<string, string>;
      return `<tr><td>${esc(a.submitted_at.slice(0, 16).replace("T", " "))}</td><td>${esc(a.submitted_by)}</td>${FIELDS.map(
        (f) => `<td>${esc(data[f.name])}</td>`,
      ).join("")}</tr>`;
    })
    .join("");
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
    .panel { overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
    th, td { text-align: left; padding: 0.4rem 0.5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
    a { color: var(--accent); }
  </style>
</head>
<body>
  <main>
    <h1>${esc(TITLE)}</h1>
    <p class="muted">Signed in as ${esc(viewer)}. Answers are saved with your email.</p>
    <form method="post" action="/answers">
      ${FIELDS.map(fieldHtml).join("\n      ")}
      <button type="submit">Send</button>
      ${saved ? '<span class="ok">&nbsp; Saved, thank you!</span>' : ""}
    </form>
    <div class="panel">
      <p><strong>${answers.length === 0 ? "No answers yet" : `Latest ${answers.length} answers`}</strong> · <a href="/answers.csv">Download all as CSV</a></p>
      <table>
        <thead><tr><th>When (UTC)</th><th>From</th>${FIELDS.map((f) => `<th>${esc(f.label)}</th>`).join("")}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </main>
</body>
</html>`;
}

Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);
    const viewer = req.headers.get("x-easier-user-email") || "local@example.com";

    if (url.pathname === "/answers" && req.method === "POST") {
      const form = await req.formData();
      const data: Record<string, string> = {};
      for (const f of FIELDS) data[f.name] = String(form.get(f.name) ?? "").slice(0, 4000);
      db.query("INSERT INTO answers (submitted_by, submitted_at, data) VALUES (?, ?, ?)").run(
        viewer,
        new Date().toISOString(),
        JSON.stringify(data),
      );
      // After a post, back to the page (so a reload doesn't send the answer twice).
      return new Response(null, { status: 303, headers: { Location: "/?saved=1" } });
    }

    if (url.pathname === "/answers.csv") {
      const all = db.query("SELECT * FROM answers ORDER BY id").all() as Answer[];
      const header = ["submitted_at", "submitted_by", ...FIELDS.map((f) => f.name)].map(csvCell).join(",");
      const lines = all.map((a) => {
        const data = JSON.parse(a.data) as Record<string, string>;
        return [a.submitted_at, a.submitted_by, ...FIELDS.map((f) => data[f.name])].map(csvCell).join(",");
      });
      return new Response([header, ...lines].join("\n") + "\n", {
        headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="answers.csv"' },
      });
    }

    if (url.pathname === "/") {
      const latest = db.query("SELECT * FROM answers ORDER BY id DESC LIMIT 50").all() as Answer[];
      return new Response(page(viewer, latest, url.searchParams.has("saved")), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`${TITLE} listening on :${port}`);
