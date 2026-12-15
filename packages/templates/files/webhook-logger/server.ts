// Logs webhooks so you can see exactly what a service sends. Services post to /hooks/incoming: easier.toml opens
// that one path to the internet, and Easier checks each request's signature (WEBHOOK_SECRET) before it gets here.
// The log itself (/) stays private to the people you share the app with. "Send a test event" works before any
// secret is set. Requests are kept in SQLite at $EASIER_DB_PATH (the latest 500). Every delivery is logged, a
// service's retries and replays of the same event included (nothing is deduplicated).
//
// Run it locally with `bun server.ts` (data then goes to .easier-dev/, which deploys leave out). Who may read the log
// is decided by Easier before a request gets here; the app itself never grants anything from a missing header.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";

const KEEP = 500;
const MAX_BODY = 64 * 1024;
const port = Number(process.env.PORT || 8080);
let dbPath = process.env.EASIER_DB_PATH;
if (!dbPath) {
  mkdirSync(".easier-dev", { recursive: true });
  dbPath = ".easier-dev/app.db";
}
const db = new Database(dbPath);
db.exec(`CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  headers TEXT NOT NULL,
  body TEXT NOT NULL
)`);

type Logged = { id: number; received_at: string; method: string; path: string; headers: string; body: string };

/** Headers worth seeing; never cookies, credentials or Easier's own. */
function keptHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    if (key === "cookie" || key === "authorization" || key.startsWith("x-easier-")) return;
    out[key] = value;
  });
  return out;
}

async function record(req: Request, path: string, body?: string): Promise<void> {
  const text = body ?? (await req.text());
  db.query("INSERT INTO requests (received_at, method, path, headers, body) VALUES (?, ?, ?, ?, ?)").run(
    new Date().toISOString(),
    req.method,
    path,
    JSON.stringify(keptHeaders(req)),
    text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}\n… (cut at 64 KB)` : text,
  );
  db.query("DELETE FROM requests WHERE id <= (SELECT MAX(id) FROM requests) - ?").run(KEEP);
}

/**
 * Refuses a post sent from another site (cross-site request forgery: a page elsewhere pressing "Send a test event"
 * with the visitor's sign-in). Browsers say where a request comes from in Sec-Fetch-Site and Origin.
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

function pretty(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

function page(origin: string, logged: Logged[]): string {
  const hookUrl = `${origin}/hooks/incoming`;
  const items = logged
    .map((r) => {
      const headers = JSON.parse(r.headers) as Record<string, string>;
      return `<details class="req"><summary><code>${esc(r.method)} ${esc(r.path)}</code> <span class="muted">${esc(
        r.received_at.replace("T", " ").slice(0, 19),
      )} UTC · ${esc(headers["content-type"] || "no content type")}</span></summary>
<h3>Headers</h3><pre>${esc(Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n"))}</pre>
<h3>Body</h3><pre>${esc(pretty(r.body)) || '<span class="muted">(empty)</span>'}</pre></details>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Webhook logger</title>
  <style>
    :root { color-scheme: light dark; --bg: #f8fafc; --fg: #0f172a; --muted: #64748b; --card: #fff; --line: #e2e8f0; --accent: #4f46e5; }
    @media (prefers-color-scheme: dark) { :root { --bg: #0b1020; --fg: #e2e8f0; --muted: #94a3b8; --card: #121a2e; --line: #1e293b; --accent: #818cf8; } }
    body { margin: 0; font: 15px/1.5 system-ui, sans-serif; background: var(--bg); color: var(--fg); }
    main { max-width: 900px; margin: 0 auto; padding: 2rem 1rem 3rem; }
    .panel, .req { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 0.9rem 1rem; margin: 0.75rem 0; }
    pre { background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 0.6rem; overflow-x: auto; font-size: 0.85rem; white-space: pre-wrap; word-break: break-word; }
    summary { cursor: pointer; }
    h3 { font-size: 0.85rem; margin: 0.8rem 0 0.3rem; color: var(--muted); }
    .muted { color: var(--muted); font-size: 0.9rem; }
    button { font: inherit; font-weight: 600; padding: 0.5rem 0.9rem; border: 0; border-radius: 8px; background: var(--accent); color: #fff; cursor: pointer; }
  </style>
</head>
<body>
  <main>
    <h1>Webhook logger</h1>
    <div class="panel">
      <p>Point a service's webhook at <code>${esc(hookUrl)}</code> and give it the same secret as the app's
      <code>WEBHOOK_SECRET</code> (set it on the app's page in Easier). Until it is set, Easier refuses posts to that address.</p>
      <p class="muted">Try it from a terminal:</p>
      <pre>body='{"hello":"world"}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | sed 's/^.* //')
curl -X POST ${esc(hookUrl)} -H "Content-Type: application/json" -H "X-Hub-Signature-256: sha256=$sig" -d "$body"</pre>
      <form method="post" action="/test"><button type="submit">Send a test event</button>
      <span class="muted">&nbsp; logs a sample request from you, no secret needed</span></form>
    </div>
    <p class="muted">${logged.length === 0 ? "Nothing received yet." : `Latest ${logged.length} requests (newest first; reload to refresh).`}</p>
    ${items}
  </main>
</body>
</html>`;
}

Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/hooks/incoming" && req.method === "POST") {
      await record(req, url.pathname);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/test" && req.method === "POST") {
      if (!fromThisSite(req)) return new Response("Test events can only be sent from this app's page.", { status: 403 });
      const from = req.headers.get("x-easier-user-email") || "anonymous";
      await record(req, "/test", JSON.stringify({ event: "test", sent_by: from, at: new Date().toISOString() }));
      return new Response(null, { status: 303, headers: { Location: "/" } });
    }
    if (url.pathname === "/" && req.method === "GET") {
      const logged = db.query("SELECT * FROM requests ORDER BY id DESC LIMIT 50").all() as Logged[];
      // Behind Easier the app sees its public address in the Host header (forwarded by the proxy).
      const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || url.host;
      const proto = req.headers.get("x-forwarded-proto") || url.protocol.replace(":", "");
      return new Response(page(`${proto}://${host}`, logged), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`Webhook logger listening on :${port}`);
