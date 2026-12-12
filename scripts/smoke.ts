#!/usr/bin/env bun
// Production smoke test: CP health → deploy a nonce page → wait for the IAP to serve it.
// Env: EASIER_SMOKE_TOKEN (required), EASIER_API_URL (default https://api.easier.sh),
// SMOKE_SKIP_IAP=1 (skip IAP checks; for a local control plane without an IAP).

const API_URL = (process.env["EASIER_API_URL"] || "https://api.easier.sh").replace(/\/+$/, "");
const TOKEN = process.env["EASIER_SMOKE_TOKEN"] ?? "";
const SKIP_IAP = process.env["SMOKE_SKIP_IAP"] === "1";
const APP_NAME = "easier-smoke";
const SERVE_TIMEOUT_MS = 90_000;
const SERVE_POLL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 15_000;

class SmokeFailure extends Error {}

function fail(message: string): never {
  throw new SmokeFailure(message);
}

async function step<T>(name: string, fn: () => Promise<{ value: T; detail?: string }>): Promise<T> {
  const started = performance.now();
  const elapsed = () => `${Math.round(performance.now() - started)}ms`;
  try {
    const { value, detail } = await fn();
    console.log(`✓ ${name} (${elapsed()})${detail ? ` — ${detail}` : ""}`);
    return value;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`✗ ${name} (${elapsed()}) — ${message}`);
    throw new SmokeFailure(`${name}: ${message}`);
  }
}

function skip(name: string): void {
  console.log(`- ${name} (skipped: SMOKE_SKIP_IAP=1)`);
}

async function request(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    return fail(`${init.method ?? "GET"} ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function readJson(res: Response, what: string): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return fail(`${what}: HTTP ${res.status}, non-JSON body: ${text.slice(0, 200)}`);
  }
}

async function api(method: string, path: string, body?: unknown, okStatuses = [200]): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await request(`${API_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) fail(`${method} ${path}: 401, smoke token rejected`);
  const json = await readJson(res, `${method} ${path}`);
  if (!okStatuses.includes(res.status)) fail(`${method} ${path}: HTTP ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const isAuthRedirect = (res: Response) =>
  res.status >= 300 && res.status < 400 && /\/auth\/|login/i.test(res.headers.get("location") ?? "");

async function run(): Promise<void> {
  if (!TOKEN) fail("EASIER_SMOKE_TOKEN is required");
  console.log(`easier smoke test against ${API_URL}${SKIP_IAP ? " (IAP checks skipped)" : ""}`);

  await step("control plane /healthz", async () => {
    const res = await request(`${API_URL}/healthz`);
    const health = await readJson(res, "GET /healthz");
    if (res.status !== 200 || health["ok"] !== true) fail(`unhealthy: HTTP ${res.status} ${JSON.stringify(health)}`);
    // Informational only: the count is per control-plane task, so a healthy fleet can report 0 here mid-rollout.
    // The nonce check below is the authoritative end-to-end signal.
    const subscribers = Number(health["iap_subscribers"] ?? 0);
    const detail = `version=${health["version"]} db=${health["db"]} iap_subscribers=${subscribers}`;
    return { value: undefined, detail };
  });

  const app = await step("ensure app", async () => {
    const res = await api("POST", "/v1/apps", { name: APP_NAME }, [200, 201]);
    const app = res["app"] as { id?: string; slug?: string; url?: string; visibility?: string } | undefined;
    if (!app?.id || !app.url) fail(`unexpected response: ${JSON.stringify(res)}`);
    // The control plane provisions the smoke app as public; the agent-typed smoke token can't widen sharing itself.
    if (app.visibility !== "public") fail(`${app.slug} is not public (visibility=${app.visibility})`);
    // The app is on the control plane's configured app domain (after a domain move: it has been moved).
    const meta = await readJson(await request(`${API_URL}/v1/meta`), "GET /v1/meta");
    const host = new URL(app.url).hostname;
    if (host !== `${app.slug}.${meta["app_domain"]}`) fail(`${app.url} is not on the app domain ${meta["app_domain"]}`);
    return { value: { id: app.id, url: app.url }, detail: `${app.slug} ${res["created"] ? "created" : "exists"}` };
  });

  const nonce = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  await step("deploy", async () => {
    const html = [
      "<!doctype html>",
      '<html><head><meta charset="utf-8"><title>Easier smoke</title></head>',
      `<body><p>smoke ${nonce}</p></body></html>`,
      "",
    ].join("\n");
    const res = await api("POST", `/v1/apps/${app.id}/deploy`, { files: { "index.html": html } });
    const release = res["release"] as { id?: string } | undefined;
    return { value: undefined, detail: `release=${release?.id ?? "?"} nonce=${nonce}` };
  });

  if (SKIP_IAP) {
    skip("app serves new release");
    skip("IAP /healthz");
    return;
  }

  const appUrl = app.url.replace(/\/+$/, "");
  await step("app serves new release", async () => {
    const deadline = Date.now() + SERVE_TIMEOUT_MS;
    let polls = 0;
    let last = "no response";
    let lastWasAuthRedirect = false;
    while (Date.now() < deadline) {
      polls++;
      try {
        const res = await fetch(`${appUrl}/?smoke=${encodeURIComponent(nonce)}`, {
          redirect: "manual",
          headers: { "Cache-Control": "no-cache" },
          signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now()))),
        });
        // Keep polling through auth redirects: right after a control-plane restart the IAP may lag the public ACL.
        lastWasAuthRedirect = isAuthRedirect(res);
        const body = await res.text();
        if (res.status === 200 && body.includes(nonce)) {
          return { value: undefined, detail: `${appUrl} after ${polls} poll(s)` };
        }
        const location = res.headers.get("location");
        if (location) last = `HTTP ${res.status} → ${location}`;
        else last = `HTTP ${res.status}${res.status === 200 ? " (old content)" : ""}`;
      } catch (err) {
        lastWasAuthRedirect = false;
        last = err instanceof Error ? err.message : String(err);
      }
      await Bun.sleep(Math.min(SERVE_POLL_MS, Math.max(0, deadline - Date.now())));
    }
    if (lastWasAuthRedirect) fail(`app not public: ${appUrl} redirects to login (${last})`);
    return fail(`nonce not served by ${appUrl} within ${SERVE_TIMEOUT_MS / 1000}s (${polls} polls, last: ${last})`);
  });

  await step("IAP /healthz", async () => {
    const res = await request(`${appUrl}/healthz`);
    const health = await readJson(res, `GET ${appUrl}/healthz`);
    if (res.status !== 200 || health["ok"] !== true || health["service"] !== "easier-iap") {
      fail(`unhealthy: HTTP ${res.status} ${JSON.stringify(health)}`);
    }
    return { value: undefined, detail: String(health["service"]) };
  });
}

const started = performance.now();
const total = () => `${((performance.now() - started) / 1000).toFixed(1)}s`;
run().then(
  () => console.log(`smoke test passed in ${total()}`),
  (err: unknown) => {
    const message =
      err instanceof SmokeFailure ? err.message : err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`smoke test FAILED after ${total()}: ${message}`);
    process.exit(1);
  },
);
