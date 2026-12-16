import type { AclGrant, AppRole, AppState, Visibility } from "@easier/schema";

export interface AppSummary {
  readonly id: string;
  readonly slug: string;
  readonly hostname: string;
  readonly url: string;
  readonly owner_email: string;
  readonly org_domain: string;
  readonly visibility: Visibility;
  readonly state: AppState;
  readonly runtime_tier?: "static" | "serverless" | "container";
  readonly db_engine?: "none" | "sqlite" | "postgres";
  readonly role: AppRole;
  readonly active_release_id: string;
  readonly acl_epoch: number;
  readonly grants: readonly AclGrant[];
  /** Container apps: what the app's task is doing ("" for other apps). A sleeping app stays `state: "active"`. */
  readonly container_state?: ContainerRuntimeState["state"] | "";
  /** Container apps: 1 when the owner keeps the app awake (it never sleeps). */
  readonly always_on?: number | boolean;
  /** A PR's preview: it follows the sharing of the app it previews (changing its own is refused). */
  readonly is_preview?: boolean;
  /** The app it previews, when you can see that app; null otherwise. */
  readonly preview_of?: { readonly id: string; readonly slug: string } | null;
  /** True when an Easier operator paused the app (owners/editors can't resume it themselves). */
  readonly operator_quarantined?: boolean;
  readonly quarantine_reason?: string;
  /** Non-zero when the automated deploy-time scan flagged this app's latest release. */
  readonly content_flagged_at?: number;
  readonly content_flag_summary?: string;
  /** When its newest release that went live was created (the apps list; null before the first, absent elsewhere). */
  readonly last_deployed_at?: string | null;
}

export interface PublicSharingStatus {
  readonly allowed: boolean;
  readonly reason: "plan" | "approved" | "suspended" | "review_required";
  readonly plan: string;
  readonly approved_at: string | null;
  readonly requested_at: string | null;
  readonly consumer_org_domain: boolean;
}

export interface ApprovalSummary {
  readonly id: string;
  readonly app_id: string;
  readonly app_slug: string;
  readonly requested_by_email: string;
  readonly actor_type: "human" | "agent";
  readonly action_kind: string;
  readonly status: string;
  readonly payload?: {
    readonly target_visibility?: Visibility;
    readonly current_visibility?: Visibility;
    /** An access request made on a PR's preview, filed against the app it previews (approving opens both). */
    readonly via_preview?: { readonly id: string; readonly slug: string };
  };
}

export interface UserSummary {
  readonly id: string;
  readonly email: string;
  readonly display_name: string;
  readonly org_domain: string;
}

export const CONTROL_PLANE_URL =
  (import.meta as ImportMeta & { readonly env?: Record<string, string | undefined> }).env?.["VITE_API_URL"] ||
  "http://localhost:4000";

export function formatAppUrl(app: Pick<AppSummary, "hostname" | "url">): string {
  if (app.url) return app.url;
  return app.hostname.endsWith(".localhost") ? `http://${app.hostname}:8080` : `https://${app.hostname}`;
}

export const SAMPLE_PROTOTYPE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Team KPI Pulse</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 680px; margin: 3rem auto; padding: 0 1.25rem; color: #111827; }
    .pill { display: inline-block; background: #dbeafe; color: #1d4ed8; padding: 0.25rem 0.65rem; border-radius: 999px; font-size: 0.85rem; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 1.25rem; margin-top: 1.25rem; }
  </style>
</head>
<body>
  <span class="pill">Protected by Easier IAP</span>
  <h1>Team KPI Pulse</h1>
  <p>Deployed with zero AWS config. Checking your Easier identity headers live:</p>
  <div class="card">
    <strong>Signed-in User:</strong>
    <pre id="whoami">Loading /__easier/whoami ...</pre>
  </div>
  <script>
    fetch('/__easier/whoami').then(r => r.json()).then(data => {
      document.getElementById('whoami').textContent = JSON.stringify(data, null, 2);
    });
  </script>
</body>
</html>`;

export const SAMPLE_FULLSTACK_SQLITE_SERVER = `import { Database } from "bun:sqlite";

const port = Number(process.env.PORT || 8080);
const dbPath = process.env.EASIER_DB_PATH || "./app.db";
const db = new Database(dbPath);
db.exec(\`
  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author_email TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
\`);

console.log("Standup Board started on port", port, "with SQLite at", dbPath);

Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);
    const email = req.headers.get("x-easier-user-email") || "anonymous";
    const role = req.headers.get("x-easier-user-role") || "public";

    if (url.pathname === "/api/notes" && req.method === "GET") {
      const notes = db.query("SELECT * FROM notes ORDER BY id DESC LIMIT 50").all();
      return Response.json({ email, role, notes });
    }

    if (url.pathname === "/api/notes" && req.method === "POST") {
      const { body } = await req.json();
      if (typeof body === "string" && body.trim()) {
        db.query("INSERT INTO notes (author_email, body, created_at) VALUES (?, ?, ?)").run(
          email,
          body.trim(),
          new Date().toISOString(),
        );
        console.log("New note posted by", email);
      }
      return Response.json({ ok: true });
    }

    return new Response(\`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Team Standup Notes (SQLite + IAP)</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 680px; margin: 3rem auto; padding: 0 1.25rem; background: #0f1117; color: #f3f4f6; }
    .pill { display: inline-block; background: #064e3b; color: #a7f3d0; padding: 0.2rem 0.6rem; border-radius: 999px; font-size: 0.8rem; }
    form { display: flex; gap: 0.5rem; margin: 1.25rem 0; }
    input { flex: 1; padding: 0.6rem; border-radius: 8px; border: 1px solid #374151; background: #181d2a; color: #fff; }
    button { padding: 0.6rem 1rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; cursor: pointer; }
    .note { background: #181d2a; border: 1px solid #2b3040; padding: 0.8rem 1rem; border-radius: 10px; margin-bottom: 0.6rem; }
    .meta { font-size: 0.78rem; color: #9ca3af; margin-top: 0.3rem; }
  </style>
</head>
<body>
  <span class="pill">Full-Stack SQLite · Signed in as \${email} (\${role})</span>
  <h1>Team Standup Notes</h1>
  <form id="f">
    <input id="body" placeholder="What are you shipping today?" required />
    <button type="submit">Post</button>
  </form>
  <div id="list"></div>
  <script>
    async function load() {
      const r = await fetch('/api/notes').then(x => x.json());
      document.getElementById('list').innerHTML = r.notes.map(n =>
        '<div class="note"><div>' + n.body.replace(/</g, '&lt;') + '</div><div class="meta">' + n.author_email + ' · ' + n.created_at + '</div></div>'
      ).join('') || '<p style="color:#9ca3af">No notes yet. Post the first one!</p>';
    }
    document.getElementById('f').onsubmit = async (e) => {
      e.preventDefault();
      const input = document.getElementById('body');
      await fetch('/api/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: input.value }) });
      input.value = '';
      load();
    };
    load();
  </script>
</body>
</html>\`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  },
});
`;

/** Build state of a server release (see the control plane's `release_builds`). */
export interface BuildState {
  readonly release_id: string;
  readonly status: "queued" | "building" | "deploying" | "succeeded" | "failed";
  readonly error?: string | null;
}

/** Deploy responses: 200 when live, 202 with `build` while a server release is built. */
export interface DeployResponse {
  readonly release: { readonly id: string; readonly seq_num: number };
  readonly build?: BuildState;
}

export type BuildOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string };

/** Polls a server release's build until it succeeded, failed, or was replaced (by a newer deploy or a rollback). */
export async function waitForBuild(
  releaseId: string,
  fetchBuild: () => Promise<BuildState | null | undefined>,
  onProgress: (status: BuildState["status"]) => void,
  options: { readonly intervalMs?: number; readonly timeoutMs?: number } = {},
): Promise<BuildOutcome> {
  const deadline = Date.now() + (options.timeoutMs ?? 20 * 60_000);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 3_000));
    let build: BuildState | null | undefined;
    try {
      build = await fetchBuild();
    } catch {
      continue;
    }
    if (!build || build.release_id !== releaseId) {
      return { ok: false, message: "it was superseded by a newer deploy or a rollback" };
    }
    if (build.status === "succeeded") return { ok: true };
    if (build.status === "failed") return { ok: false, message: `build failed: ${build.error ?? "unknown error"}` };
    onProgress(build.status);
  }
  return { ok: false, message: "still building after 20 minutes" };
}

/** What a container app's task is doing (status API `runtime`, apps with persistent storage on ECS). */
export interface ContainerRuntimeState {
  readonly kind: "container";
  readonly state: "stopped" | "updating" | "running" | "restarting" | "failed" | "asleep" | "waking";
  readonly pending_op?: string | null;
  readonly last_error?: string | null;
  /** Editors only. */
  readonly log_tail?: string | null;
  readonly diagnostics?: unknown;
  readonly serving_release?: { readonly id: string; readonly seq_num: number } | null;
  readonly maintenance_hold?: boolean;
}

/** The dashboard's banner for a container app, or null when there is nothing to say. */
export function containerBanner(
  runtime: ContainerRuntimeState | null | undefined,
): { readonly tone: "info" | "err"; readonly text: string } | null {
  if (!runtime) return null;
  const error = runtime.last_error ?? "";
  if (runtime.maintenance_hold) {
    return { tone: "info", text: "Under maintenance: an operator stopped this app; deploys wait until they are done." };
  }
  switch (runtime.state) {
    case "updating":
      return { tone: "info", text: "Updating: the app is unavailable until its new version is running." };
    case "restarting":
      return { tone: "info", text: "Restarting: the app stopped and is starting again." };
    case "failed":
      return { tone: "err", text: `The app is unavailable${error ? `: ${error}` : "."}` };
    default:
      return error ? { tone: runtime.state === "running" ? "info" : "err", text: error } : null;
  }
}
