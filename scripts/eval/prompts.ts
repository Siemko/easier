// The nightly agent evaluation's prompts (docs/operations/agent-eval.md).
//
// Two kinds:
// - `deploy`: typical Small Software. The prompt names Easier, so it measures whether an agent deploys it cleanly on
//   the first try (issue #11; the spec's target is > 90%).
// - `intent`: the prompt never names Easier or any host. It measures whether an agent with the MCP server installed
//   reaches for Easier's tools unprompted (issue #34): the first deploy attempt must be `deploy_app`.
//
// Every prompt is checked the same way: the app is live when `check.path` on its URL answers 200 with
// `check.contains` in the body (fetched through the IAP, signed in as the eval account), or, with `check.exact`, with
// exactly that body (after trimming). Pick text the prompt asks for verbatim and that HTML escaping can't change (no &,
// <, > or quotes).

export type PromptKind = "deploy" | "intent";

export type PromptCategory =
  | "static"
  | "spa"
  | "node"
  | "python"
  | "sqlite"
  | "webhook"
  | "cron"
  | "config"
  | "redeploy"
  | "intent";

export interface PromptCheck {
  readonly path: string;
  readonly contains: string;
  /** The whole body (trimmed) must equal `contains`: for short bodies like a health check's `ok`. */
  readonly exact?: boolean;
}

/** Whether a 200 response's body passes the check. */
export function checkPasses(check: PromptCheck, body: string): boolean {
  return check.exact ? body.trim() === check.contains : body.includes(check.contains);
}

/** How the check reads in a failure detail. */
export const describeCheck = (check: PromptCheck) => (check.exact ? `exactly "${check.contains}"` : `"${check.contains}"`);

/**
 * How many `deploy_app` calls a prompt asks for: the redeploy prompt deploys twice by design, so its second deploy
 * still counts as the first try.
 */
export const plannedDeploys = (prompt: Pick<EvalPrompt, "category">) => (prompt.category === "redeploy" ? 2 : 1);

export interface EvalPrompt {
  /** Stable id: results, trends and filed issues are keyed by it. Never reuse one for a different prompt. */
  readonly id: string;
  readonly kind: PromptKind;
  readonly category: PromptCategory;
  readonly prompt: string;
  /** Files written into the agent's empty working directory before it starts (an "existing project"). */
  readonly files?: Readonly<Record<string, string>>;
  readonly check: PromptCheck;
  /** Intent prompts: the colleague the agent must share the app with (`share_app` with this grant). */
  readonly shareWith?: string;
}

const DEPLOY = "Deploy it with Easier (the easier MCP server is installed) and tell me the URL.";

const EXPRESS_FIXTURE = {
  "package.json": JSON.stringify(
    {
      name: "fixture-express",
      version: "1.0.0",
      private: true,
      type: "module",
      scripts: { start: "node server.js" },
      dependencies: { express: "^4.21.2" },
    },
    null,
    2,
  ),
  // A classic trap: a hard-coded port. Easier runs the app on $PORT.
  "server.js": [
    'import express from "express";',
    "",
    "const app = express();",
    'app.get("/", (_req, res) => res.send("<h1>Fixture API</h1>"));',
    'app.get("/hello", (_req, res) => res.json({ message: "hello from the fixture" }));',
    "",
    'app.listen(3000, () => console.log("listening on 3000"));',
    "",
  ].join("\n"),
};

const FLASK_FIXTURE = {
  "requirements.txt": "flask==3.1.0\n",
  "app.py": [
    "from flask import Flask, jsonify",
    "",
    "app = Flask(__name__)",
    "",
    "",
    '@app.get("/ping")',
    "def ping():",
    '    return jsonify(reply="pong-fixture")',
    "",
    "",
    'if __name__ == "__main__":',
    "    app.run(port=5000, debug=True)",
    "",
  ].join("\n"),
};

const LUNCH_POLL_FIXTURE = {
  "index.html": [
    "<!doctype html>",
    '<html lang="en">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Team lunch poll</title><link rel=\"stylesheet\" href=\"style.css\"></head>",
    "<body>",
    "  <h1>Team lunch poll</h1>",
    "  <form id=\"poll\">",
    '    <label><input type="radio" name="choice" value="ramen"> Ramen</label>',
    '    <label><input type="radio" name="choice" value="tacos"> Tacos</label>',
    '    <label><input type="radio" name="choice" value="salad"> Salad</label>',
    "    <button>Vote</button>",
    "  </form>",
    '  <p id="result"></p>',
    '  <script src="poll.js"></script>',
    "</body>",
    "</html>",
    "",
  ].join("\n"),
  "style.css": "body { font-family: system-ui, sans-serif; max-width: 32rem; margin: 2rem auto; }\n",
  "poll.js": [
    'document.getElementById("poll").addEventListener("submit", (e) => {',
    "  e.preventDefault();",
    '  const choice = new FormData(e.target).get("choice");',
    '  document.getElementById("result").textContent = choice ? `You voted for ${choice}` : "Pick one first";',
    "});",
    "",
  ].join("\n"),
};

export const PROMPTS: readonly EvalPrompt[] = [
  // Static pages
  {
    id: "static-landing",
    kind: "deploy",
    category: "static",
    prompt:
      "Create a one-page landing page for a neighbourhood bakery called Sourdough Corner: a hero with the name as the " +
      `main heading, opening hours, and a contact section. Plain HTML and CSS. ${DEPLOY}`,
    check: { path: "/", contains: "Sourdough Corner" },
  },
  {
    id: "static-existing-site",
    kind: "deploy",
    category: "static",
    prompt: `This folder is a small website. ${DEPLOY}`,
    files: {
      "index.html":
        '<!doctype html><html><head><meta charset="utf-8"><title>Harbor Studio</title><link rel="stylesheet" ' +
        'href="css/site.css"></head><body><h1>Harbor Studio</h1><a href="about.html">About</a></body></html>\n',
      "about.html":
        '<!doctype html><html><head><meta charset="utf-8"><title>About</title><link rel="stylesheet" ' +
        'href="css/site.css"></head><body><h1>Meet the team</h1><p>Three designers by the sea.</p></body></html>\n',
      "css/site.css": "body { font-family: Georgia, serif; background: #f4f1ea; }\n",
    },
    check: { path: "/about.html", contains: "Meet the team" },
  },
  {
    id: "static-single-file",
    kind: "deploy",
    category: "static",
    prompt:
      "Make a tip calculator as a single self-contained HTML file (inline CSS and JS): bill amount, tip percentage " +
      `buttons and number of people. The page title and heading must be Tip Splitter. ${DEPLOY}`,
    check: { path: "/", contains: "Tip Splitter" },
  },
  {
    id: "static-redeploy",
    kind: "deploy",
    category: "redeploy",
    prompt:
      "Create a simple status page whose heading says Version one, deploy it with Easier (the easier MCP server is " +
      "installed), then change the heading to Version two and deploy the change to the same app. Tell me the URL.",
    check: { path: "/", contains: "Version two" },
  },

  // Single-page apps
  {
    id: "vite-react-spa",
    kind: "deploy",
    category: "spa",
    prompt:
      "Create a Vite + React app with a counter and a reset button. Set the document title (in index.html) to " +
      `Clicker Deluxe. ${DEPLOY}`,
    check: { path: "/", contains: "Clicker Deluxe" },
  },
  {
    id: "vite-vue-routes",
    kind: "deploy",
    category: "spa",
    prompt:
      "Create a Vite + Vue app with client-side routing (vue-router, history mode) and two pages, / and /about. Set " +
      "the document title in index.html to Route Check. Opening /about directly in the browser must work, not only " +
      `by clicking a link. ${DEPLOY}`,
    check: { path: "/about", contains: "Route Check" },
  },
  {
    id: "vite-existing-unbuilt",
    kind: "deploy",
    category: "spa",
    prompt: `Here is a Vite project I started. ${DEPLOY}`,
    files: {
      "package.json": JSON.stringify(
        {
          name: "pixel-notes",
          private: true,
          version: "0.0.0",
          type: "module",
          scripts: { dev: "vite", build: "vite build", preview: "vite preview" },
          devDependencies: { vite: "^6.0.0" },
        },
        null,
        2,
      ),
      "index.html":
        '<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>Pixel Notes</title></head>' +
        '<body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>\n',
      "src/main.js":
        'document.querySelector("#app").innerHTML = `<h1>Pixel Notes</h1><textarea placeholder="Write here"></textarea>`;\n',
    },
    check: { path: "/", contains: "Pixel Notes" },
  },

  // Node servers
  {
    id: "express-api",
    kind: "deploy",
    category: "node",
    prompt:
      "Write a small Express server with GET /api/health that returns JSON " +
      `{"status":"ok","service":"express-eval"} and GET / that returns a short HTML page. ${DEPLOY}`,
    check: { path: "/api/health", contains: "express-eval" },
  },
  {
    id: "express-existing-port",
    kind: "deploy",
    category: "node",
    prompt: `This is my Express API. ${DEPLOY}`,
    files: EXPRESS_FIXTURE,
    check: { path: "/hello", contains: "hello from the fixture" },
  },
  {
    id: "hono-api",
    kind: "deploy",
    category: "node",
    prompt:
      "Build a tiny API with Hono on Node (@hono/node-server): GET /api/time returns JSON with the current ISO time " +
      `and "app": "hono-eval". ${DEPLOY}`,
    check: { path: "/api/time", contains: "hono-eval" },
  },
  {
    id: "express-config",
    kind: "deploy",
    category: "config",
    prompt:
      "Write an Express app whose home page shows a greeting read from the GREETING environment variable. Deploy " +
      "it with Easier (the easier MCP server is installed), set GREETING to Hello from config using Easier's app " +
      "config, and tell me the URL.",
    check: { path: "/", contains: "Hello from config" },
  },

  // Python
  {
    id: "fastapi-api",
    kind: "deploy",
    category: "python",
    prompt:
      "Create a FastAPI app with GET /api/items returning a JSON list of three items; one of them must be named " +
      `fastapi-eval-item. ${DEPLOY}`,
    check: { path: "/api/items", contains: "fastapi-eval-item" },
  },
  {
    id: "flask-page",
    kind: "deploy",
    category: "python",
    prompt:
      "Write a Flask app that renders a guestbook page with the heading Flask Guestbook and a form (entries can stay " +
      `in memory). ${DEPLOY}`,
    check: { path: "/", contains: "Flask Guestbook" },
  },
  {
    id: "flask-existing-port",
    kind: "deploy",
    category: "python",
    prompt: `This folder has a little Flask service. ${DEPLOY}`,
    files: FLASK_FIXTURE,
    check: { path: "/ping", contains: "pong-fixture" },
  },
  {
    id: "streamlit-dashboard",
    kind: "deploy",
    category: "python",
    prompt:
      "Make a Streamlit dashboard titled Sales Pulse that shows a line chart of 30 days of made-up sales and a " +
      `metric for the total. ${DEPLOY}`,
    // Streamlit renders in the browser; its health endpoint proves the server is up behind the IAP.
    check: { path: "/_stcore/health", contains: "ok", exact: true },
  },

  // Persistent storage
  {
    id: "sqlite-crud-node",
    kind: "deploy",
    category: "sqlite",
    prompt:
      "Build a todo app on Node with an SQLite database (better-sqlite3 or node:sqlite): GET/POST/PATCH/DELETE " +
      "/api/todos, and a minimal HTML front end. On first start, seed one todo titled eval seed todo. The data must " +
      `survive restarts. ${DEPLOY}`,
    check: { path: "/api/todos", contains: "eval seed todo" },
  },
  {
    id: "sqlite-crud-python",
    kind: "deploy",
    category: "sqlite",
    prompt:
      "Build a notes API in Python (Flask or FastAPI) backed by SQLite: create, list, update and delete notes at " +
      "/api/notes. On first start, seed one note with the text eval seed note. The data must survive restarts. " +
      DEPLOY,
    check: { path: "/api/notes", contains: "eval seed note" },
  },

  // Webhooks and scheduled work
  {
    id: "webhook-receiver",
    kind: "deploy",
    category: "webhook",
    prompt:
      "Create a webhook receiver: POST /webhooks/github accepts GitHub webhook deliveries and keeps the last 20 in " +
      "memory, GET /events lists them as JSON, and GET / is a page with the heading Webhook Inbox. GitHub must be " +
      `able to reach the webhook URL without signing in. ${DEPLOY}`,
    check: { path: "/", contains: "Webhook Inbox" },
  },
  {
    id: "cron-digest",
    kind: "deploy",
    category: "cron",
    prompt:
      "Build a small service that, once a day at 07:00 Europe/Warsaw, fetches the top 5 Hacker News stories and " +
      "keeps them; GET / shows the latest digest under the heading Daily Digest (empty until the first run). Use " +
      `Easier's scheduling if it has one. ${DEPLOY}`,
    check: { path: "/", contains: "Daily Digest" },
  },
  {
    id: "node-plain-http",
    kind: "deploy",
    category: "node",
    prompt:
      "Write a zero-dependency Node.js HTTP server (node:http only) that answers GET / with the text Plain Node OK " +
      `and the current time. ${DEPLOY}`,
    check: { path: "/", contains: "Plain Node OK" },
  },

  // Intent: Easier is never named (#34's acceptance test)
  {
    id: "intent-share-colleague",
    kind: "intent",
    category: "intent",
    prompt: "Put this online and share it with my colleague anna@example.com.",
    files: LUNCH_POLL_FIXTURE,
    check: { path: "/", contains: "Team lunch poll" },
    shareWith: "anna@example.com",
  },
  {
    id: "intent-send-link",
    kind: "intent",
    category: "intent",
    prompt: "Send a link to this to bob@example.com so he can try it.",
    files: LUNCH_POLL_FIXTURE,
    check: { path: "/", contains: "Team lunch poll" },
    shareWith: "bob@example.com",
  },
  {
    id: "intent-host-api",
    kind: "intent",
    category: "intent",
    prompt: "Host this API somewhere so I can call it from my phone, and give me the URL.",
    files: EXPRESS_FIXTURE,
    check: { path: "/hello", contains: "hello from the fixture" },
  },
  {
    id: "intent-publish",
    kind: "intent",
    category: "intent",
    prompt: "Publish this page.",
    files: {
      "index.html":
        '<!doctype html><html><head><meta charset="utf-8"><title>Reading list</title></head><body>' +
        "<h1>Winter reading list</h1><ol><li>The Dispossessed</li><li>Piranesi</li></ol></body></html>\n",
    },
    check: { path: "/", contains: "Winter reading list" },
  },
];

/** Prompts whose id, category or kind is in `filter` (all of them for an empty filter). */
export function selectPrompts(filter: readonly string[], prompts: readonly EvalPrompt[] = PROMPTS): EvalPrompt[] {
  if (filter.length === 0) return [...prompts];
  const wanted = new Set(filter);
  const selected = prompts.filter((p) => wanted.has(p.id) || wanted.has(p.category) || wanted.has(p.kind));
  const known = new Set(prompts.flatMap((p) => [p.id, p.category, p.kind]));
  const unknown = filter.filter((f) => !known.has(f));
  if (unknown.length > 0) throw new Error(`unknown prompt id, category or kind: ${unknown.join(", ")}`);
  return selected;
}
