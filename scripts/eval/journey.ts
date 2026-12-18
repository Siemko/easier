#!/usr/bin/env bun
/**
 * End-to-end journey test against a real control plane (production by default): the user-facing features a person
 * uses, driven through the same API as the CLI and dashboard, then cleaned up. It runs as the control plane's e2e
 * service accounts (apps/control-plane/src/e2e-account.ts), never as a person. Runbook: docs/operations/e2e-journey.md
 * (what it covers, the accounts, and the manual checks it can't do).
 *
 * Env:
 *   EASIER_E2E_TOKEN          required: the e2e@e2e.invalid service token (`token` of the e2e credential)
 *   EASIER_E2E_VIEWER_TOKEN   optional: the viewer's service token (`viewer_token`), to test sharing with a person
 *   EASIER_API_URL            default https://api.easier.sh
 *   E2E_ONLY                  comma-separated parts to run: static,server,sharing,container (default: all)
 *   E2E_KEEP=1                keep the apps afterwards (to look at them); they're deleted otherwise
 */
import { createHmac } from "node:crypto";
import { checkUrl, EasierApi, probeUrl, type ProbeResult } from "./easier-api.ts";

const REQUEST_TIMEOUT_MS = 20_000;

/** The accounts the control plane provisions from EASIER_E2E_CREDENTIAL (apps/control-plane/src/e2e-account.ts). */
export const E2E_EMAIL = "e2e@e2e.invalid";
export const E2E_VIEWER_EMAIL = "viewer@e2e-viewer.invalid";

/** Apps of the e2e account older than this are an earlier run's leftovers (a run takes about 10 minutes). */
export const LEFTOVER_AGE_MS = 60 * 60_000;

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures (pure, unit-tested in journey.test.ts)

export type Files = Record<string, string>;

export function staticSite(nonce: string): Files {
  return {
    "index.html": `<!doctype html><html><head><meta charset="utf-8"><title>journey</title></head><body><p>journey static ${nonce}</p></body></html>\n`,
    "about.html": `<!doctype html><html><body><p>about ${nonce}</p></body></html>\n`,
  };
}

/**
 * A zero-dependency node:http server on Lambda. Its routes compare `req.url` exactly, like hand-written servers do (the
 * #88 regression: the app saw "/?" for "/"). Never echoes a secret's value, only whether it is set.
 */
export function serverApp(nonce: string, version: string): Files {
  const server = `const http = require("node:http");
const VERSION = ${JSON.stringify(version)};
const NONCE = ${JSON.stringify(nonce)};
http.createServer((req, res) => {
  const send = (status, body) => { res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }); res.end(body); };
  if (req.method === "GET" && req.url === "/") return send(200, "journey server " + VERSION + " " + NONCE);
  if (req.method === "GET" && req.url.startsWith("/health")) return send(200, "ok " + req.url);
  if (req.method === "GET" && req.url === "/env") {
    return send(200, JSON.stringify({
      greeting: process.env.GREETING || null,
      secret_set: Boolean(process.env.SECRET_TOKEN),
      secret_length: (process.env.SECRET_TOKEN || "").length,
      user: req.headers["x-easier-user-email"] || null,
    }));
  }
  if (req.method === "POST" && req.url === "/hooks/test") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => send(200, "hook received " + body.length + " bytes, actor=" + (req.headers["x-easier-actor-type"] || "")));
    return;
  }
  if (req.method === "POST" && req.url === "/cron/tick") return send(200, "tick " + NONCE);
  send(404, "Not Found");
}).listen(Number(process.env.PORT) || 8080, "0.0.0.0");
`;
  return {
    "server.js": server,
    "package.json": JSON.stringify({ name: "journey-server", private: true, scripts: { start: "node server.js" } }, null, 2),
    ".env.schema": "# @sensitive=false\nGREETING=\nSECRET_TOKEN=\nWEBHOOK_SECRET=\n",
    "easier.toml": [
      "[[crons]]",
      'name = "tick"',
      'schedule = "@daily"',
      'path = "/cron/tick"',
      "",
      "[[webhooks]]",
      'path = "/hooks/test"',
      'methods = ["POST"]',
      'verify = { type = "hmac-sha256", header = "X-Signature", secret_env = "WEBHOOK_SECRET", prefix = "sha256=" }',
      "",
    ].join("\n"),
  };
}

/** A SQLite app (the container tier: ECS + EFS). GET /add?v=… stores a value; GET /list returns them all. */
export function sqliteApp(version: string): Files {
  const server = `const http = require("node:http");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.EASIER_DB_PATH || "app.db");
db.exec("CREATE TABLE IF NOT EXISTS items (v TEXT NOT NULL)");
http.createServer((req, res) => {
  const url = new URL(req.url, "http://app");
  const send = (status, body) => { res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }); res.end(body); };
  if (url.pathname === "/add") {
    db.prepare("INSERT INTO items (v) VALUES (?)").run(url.searchParams.get("v") || "");
    return send(200, "added");
  }
  if (url.pathname === "/list") {
    return send(200, ${JSON.stringify(version)} + " " + db.prepare("SELECT v FROM items").all().map((r) => r.v).join(","));
  }
  send(200, "journey sqlite " + ${JSON.stringify(version)});
}).listen(Number(process.env.PORT) || 8080, "0.0.0.0");
`;
  return {
    "server.js": server,
    "package.json": JSON.stringify({ name: "journey-sqlite", private: true, scripts: { start: "node server.js" } }, null, 2),
  };
}

/** The `X-Signature` value the app's [[webhooks]] rule verifies (hex HMAC-SHA256 of the body, GitHub-style prefix). */
export function signWebhook(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Running

class JourneyFailure extends Error {}
function fail(message: string): never {
  throw new JourneyFailure(message);
}

interface App {
  readonly id: string;
  readonly slug: string;
  readonly url: string;
}

interface Status {
  readonly app: { active_release_id: string; runtime_tier: string; visibility: string };
  readonly build: { release_id: string; status: string; error?: string | null; log_tail?: string | null } | null;
  readonly runtime_sync: { pending: boolean; error: string | null } | null;
  readonly runtime: { state?: string; last_error?: string | null } | null;
  readonly releases: ReadonlyArray<{ id: string; seq_num: number }>;
  readonly crons: ReadonlyArray<{ name: string; last_run: unknown }>;
}

export class Journey {
  private readonly results: Array<{ name: string; ok: boolean; detail: string }> = [];
  private readonly created: App[] = [];

  constructor(
    readonly apiUrl: string,
    private readonly token: string,
    readonly viewer: { token: string; email: string } | null,
    private readonly runId: string,
  ) {}

  async step<T>(name: string, fn: () => Promise<{ value: T; detail?: string }>): Promise<T> {
    const started = performance.now();
    const took = () => `${((performance.now() - started) / 1000).toFixed(1)}s`;
    try {
      const { value, detail } = await fn();
      console.log(`✓ ${name} (${took()})${detail ? ` — ${detail}` : ""}`);
      this.results.push({ name, ok: true, detail: detail ?? "" });
      return value;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(`✗ ${name} (${took()}) — ${message}`);
      this.results.push({ name, ok: false, detail: message });
      throw new JourneyFailure(`${name}: ${message}`);
    }
  }

  /** A part runs its steps in order and stops at its first failure; the other parts still run. */
  async part(name: string, fn: () => Promise<void>): Promise<void> {
    console.log(`\n## ${name}`);
    try {
      await fn();
    } catch (err) {
      if (!(err instanceof JourneyFailure)) {
        const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
        console.log(`✗ ${name}: unexpected error — ${message}`);
        this.results.push({ name, ok: false, detail: message });
      }
    }
  }

  get failed(): number {
    return this.results.filter((r) => !r.ok).length;
  }

  get passed(): number {
    return this.results.filter((r) => r.ok).length;
  }

  async api<T = Record<string, unknown>>(method: string, path: string, body?: unknown, ok = [200, 201, 202]): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!ok.includes(res.status)) fail(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 400)}`);
    try {
      return JSON.parse(text) as T;
    } catch {
      return fail(`${method} ${path}: non-JSON answer ${text.slice(0, 200)}`);
    }
  }

  status(app: App): Promise<Status> {
    return this.api<Status>("GET", `/v1/apps/${app.id}/status`);
  }

  async createApp(kind: string): Promise<App> {
    const res = await this.api<{ app: App; created?: boolean }>("POST", "/v1/apps", { name: `e2e-${this.runId}-${kind}` });
    this.created.push(res.app);
    return res.app;
  }

  /** Deploys `files` and waits until the release is live (built and deployed, for server and container apps). */
  async deploy(app: App, files: Files, timeoutMs = 10 * 60_000): Promise<{ releaseId: string; tier: string }> {
    const res = await this.api<{ release: { id: string; runtime_tier?: string }; build?: { status: string } }>(
      "POST",
      `/v1/apps/${app.id}/deploy`,
      { files },
    );
    const releaseId = res.release.id;
    if (!res.build || res.build.status === "succeeded") return { releaseId, tier: res.release.runtime_tier ?? "static" };
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await Bun.sleep(5_000);
      const s = await this.status(app);
      if (!s.build || s.build.release_id !== releaseId) fail("the build was superseded by another deploy");
      if (s.build!.status === "succeeded") return { releaseId, tier: s.app.runtime_tier };
      if (s.build!.status === "failed") {
        fail(`build failed: ${s.build!.error ?? "?"}${s.runtime?.last_error ? ` (${s.runtime.last_error})` : ""}\n${s.build!.log_tail ?? ""}`);
      }
    }
    return fail(`still building after ${timeoutMs / 60_000} minutes`);
  }

  /** Waits until a Lambda app picked up a config, secret or release change (runtime_sync.pending false). */
  async waitSynced(app: App, timeoutMs = 3 * 60_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const s = await this.status(app);
      if (!s.runtime_sync || !s.runtime_sync.pending) return;
      await Bun.sleep(3_000);
    }
    fail(`runtime_sync still pending after ${timeoutMs / 1000}s`);
  }

  /** GETs `path` of the app as the owner (signing in through the IAP like a browser). */
  probe(app: App, path: string, token = this.token): Promise<ProbeResult> {
    return probeUrl(checkUrl(app.url, path), { apiUrl: this.apiUrl, token, appId: app.id, timeoutMs: REQUEST_TIMEOUT_MS });
  }

  /** Polls until the app serves `path` with a 200 whose body includes `expected` (an IAP route update takes moments). */
  async expectServed(app: App, path: string, expected: string, opts: { token?: string; timeoutMs?: number } = {}): Promise<string> {
    const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
    let last = "";
    while (Date.now() < deadline) {
      const r = await this.probe(app, path, opts.token);
      if (r.status === 200 && !r.signInFailed && new URL(r.finalUrl).host === new URL(app.url).host && r.body.includes(expected)) {
        return r.body;
      }
      last = r.error || `HTTP ${r.status} at ${r.finalUrl}: ${r.body.replace(/\s+/g, " ").slice(0, 160)}`;
      await Bun.sleep(3_000);
    }
    return fail(`${path} never served "${expected}" (last: ${last})`);
  }

  /** Polls until `token`'s user can't reach the app (sent to sign-in or an access page instead). */
  async expectNoAccess(app: App, token: string, timeoutMs = 60_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    let last = "";
    while (Date.now() < deadline) {
      const r = await this.probe(app, "/", token);
      const reachedApp = r.status === 200 && new URL(r.finalUrl).host === new URL(app.url).host;
      if (!reachedApp && !r.error) return `HTTP ${r.status} at ${new URL(r.finalUrl).host}`;
      last = r.error || `HTTP ${r.status} at ${r.finalUrl}`;
      await Bun.sleep(3_000);
    }
    return fail(`still reaches the app after ${timeoutMs / 1000}s (last: ${last})`);
  }

  /** A request without any session (an anonymous visitor). */
  async anonymous(app: App, path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(checkUrl(app.url, path), { redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...init });
  }

  async cleanup(): Promise<void> {
    if (process.env["E2E_KEEP"] === "1") {
      console.log(`\nKept (E2E_KEEP=1): ${this.created.map((a) => a.url).join(" ")}`);
      return;
    }
    console.log("");
    for (const app of this.created) {
      try {
        await this.api("DELETE", `/v1/apps/${app.id}`);
        console.log(`deleted ${app.slug}`);
      } catch (err) {
        console.log(`! could not delete ${app.slug}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  summary(): string {
    const lines = this.results.filter((r) => !r.ok).map((r) => `  ✗ ${r.name}: ${r.detail.split("\n")[0]}`);
    return [`${this.passed} passed, ${this.failed} failed`, ...lines].join("\n");
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The journey

async function run(j: Journey, parts: ReadonlySet<string>, nonce: string): Promise<void> {
  // New accounts need an operator's review before making apps public (docs/operations/abuse.md).
  let publicAllowed = false;
  await j.part("Account", async () => {
    await j.step("control plane healthy", async () => {
      const res = await fetch(`${j.apiUrl}/healthz`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      const body = (await res.json()) as { ok?: boolean; version?: string };
      if (res.status !== 200 || body.ok !== true) fail(`HTTP ${res.status} ${JSON.stringify(body)}`);
      return { value: undefined, detail: `version ${body.version}` };
    });
    await j.step("the e2e account acts as a person (not an agent)", async () => {
      const me = await j.api<{ user: { email: string }; actor_type: string; public_sharing?: { allowed?: boolean; reason?: string } }>(
        "GET",
        "/v1/me",
      );
      if (me.actor_type === "agent") fail("EASIER_E2E_TOKEN is an agent token; secrets and deletes need a person's");
      publicAllowed = me.public_sharing?.allowed === true;
      const sharing = publicAllowed ? "may share publicly" : `public sharing ${me.public_sharing?.reason ?? "not allowed"}`;
      return { value: undefined, detail: `${me.user.email}, ${sharing}` };
    });
    await j.step("usage and plan limits readable", async () => {
      const usage = await j.api<Record<string, unknown>>("GET", "/v1/me/usage");
      return { value: undefined, detail: `plan ${JSON.stringify(usage["plan"] ?? "?")}` };
    });
  });

  let staticApp: App | null = null;
  if (parts.has("static") || parts.has("sharing")) {
    await j.part("Static site", async () => {
      const app = await j.step("create app (private by default)", async () => {
        const app = await j.createApp("static");
        const s = await j.status(app);
        if (s.app.visibility !== "restricted") fail(`new app is ${s.app.visibility}, expected restricted`);
        return { value: app, detail: app.url };
      });
      await j.step("deploy files", async () => {
        const { tier } = await j.deploy(app, staticSite(nonce));
        if (tier !== "static") fail(`went to the ${tier} tier`);
        return { value: undefined };
      });
      await j.step("owner opens it after signing in", async () => {
        await j.expectServed(app, "/", `journey static ${nonce}`);
        await j.expectServed(app, "/about.html", `about ${nonce}`);
        return { value: undefined };
      });
      await j.step("anonymous visitor is sent to sign-in", async () => {
        const res = await j.anonymous(app, "/");
        const location = res.headers.get("location") ?? "";
        if (res.status !== 302 || !location.includes("/auth/authorize")) fail(`HTTP ${res.status} → ${location}`);
        return { value: undefined };
      });
      await j.step("kill switch: quarantine stops it, resume brings it back", async () => {
        await j.api("POST", `/v1/apps/${app.id}/quarantine`);
        const deadline = Date.now() + 60_000;
        let status = 0;
        while (Date.now() < deadline) {
          status = (await j.probe(app, "/")).status;
          if (status === 451) break;
          await Bun.sleep(2_000);
        }
        if (status !== 451) fail(`quarantined app answered ${status}, expected 451`);
        await j.api("POST", `/v1/apps/${app.id}/resume`);
        await j.expectServed(app, "/", `journey static ${nonce}`, { timeoutMs: 60_000 });
        return { value: undefined };
      });
      staticApp = app;
    });
  }

  if (parts.has("sharing") && staticApp) {
    const app: App = staticApp;
    await j.part("Sharing", async () => {
      const viewer = j.viewer;
      if (viewer) {
        await j.step("a person it isn't shared with can't open it", async () => ({
          value: undefined,
          detail: await j.expectNoAccess(app, viewer.token, 30_000),
        }));
        await j.step("share with that person: they can open it", async () => {
          await j.api("PUT", `/v1/apps/${app.id}/shares`, { grant: { email: viewer.email, role: "user" } });
          await j.expectServed(app, "/", `journey static ${nonce}`, { token: viewer.token, timeoutMs: 60_000 });
          return { value: undefined };
        });
        await j.step("revoke: they lose access", async () => {
          await j.api("PUT", `/v1/apps/${app.id}/shares`, { remove_email: viewer.email });
          return { value: undefined, detail: await j.expectNoAccess(app, viewer.token) };
        });
      } else {
        console.log("- sharing with a person (skipped: set EASIER_E2E_VIEWER_TOKEN)");
      }
      if (!publicAllowed) {
        await j.step("guardrail: an unreviewed account can't make an app public", async () => {
          const res = await j.api<{ error?: string }>("PUT", `/v1/apps/${app.id}/shares`, { visibility: "public" }, [403]);
          if (res.error !== "public_sharing_requires_review") fail(`refused with ${JSON.stringify(res)}`);
          return {
            value: undefined,
            detail: `${E2E_EMAIL} should be on the internal plan, which may share publicly (restart the control plane to reconcile it)`,
          };
        });
        return;
      }
      await j.step("make public: anonymous visitors get it, with the abuse-report header", async () => {
        await j.api("PUT", `/v1/apps/${app.id}/shares`, { visibility: "public" });
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          const res = await j.anonymous(app, "/");
          const body = await res.text();
          if (res.status === 200 && body.includes(nonce)) {
            if (!res.headers.get("x-easier-report-abuse")) fail("public response has no X-Easier-Report-Abuse header");
            return { value: undefined };
          }
          await Bun.sleep(2_000);
        }
        return fail("anonymous visitors never got the page");
      });
      await j.step("back to private: anonymous visitors are sent to sign-in again", async () => {
        await j.api("PUT", `/v1/apps/${app.id}/shares`, { visibility: "restricted" });
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          const res = await j.anonymous(app, "/");
          if (res.status === 302) return { value: undefined };
          await Bun.sleep(2_000);
        }
        return fail("still public after 60s");
      });
    });
  }

  if (parts.has("server")) {
    await j.part("Server app (Lambda)", async () => {
      const app = await j.step("create app", async () => ({ value: await j.createApp("server") }));
      const v1 = await j.step("deploy a node:http server (cloud build)", async () => {
        const { releaseId, tier } = await j.deploy(app, serverApp(nonce, "v1"));
        if (tier !== "serverless") fail(`went to the ${tier} tier, expected serverless`);
        return { value: releaseId, detail: releaseId };
      });
      await j.step("exact routes match (no stray '?' on req.url)", async () => {
        await j.expectServed(app, "/", `journey server v1 ${nonce}`);
        const health = await j.expectServed(app, "/health?probe=1", "ok /health?probe=1");
        return { value: undefined, detail: health };
      });
      await j.step("the app receives the signed-in user's identity", async () => {
        const body = await j.expectServed(app, "/env", "secret_set");
        const env = JSON.parse(body) as { user: string | null };
        if (!env.user) fail(`no X-Easier-User-Email reached the app: ${body}`);
        return { value: undefined, detail: env.user };
      });
      await j.step("config change reaches the running app without a deploy", async () => {
        await j.api("PUT", `/v1/apps/${app.id}/config`, { vars: { GREETING: `hi-${nonce}` } });
        await j.waitSynced(app);
        await j.expectServed(app, "/env", `"greeting":"hi-${nonce}"`, { timeoutMs: 60_000 });
        return { value: undefined };
      });
      const secret = `s3cr3t-${crypto.randomUUID()}`;
      const hookSecret = `hook-${crypto.randomUUID()}`;
      await j.step("secrets reach the app (and are never echoed)", async () => {
        await j.api("POST", `/v1/apps/${app.id}/secrets`, { secrets: { SECRET_TOKEN: secret, WEBHOOK_SECRET: hookSecret } });
        await j.waitSynced(app);
        await j.expectServed(app, "/env", `"secret_length":${secret.length}`, { timeoutMs: 60_000 });
        return { value: undefined };
      });
      await j.step("webhook: unsigned and wrongly signed requests are refused at the proxy", async () => {
        const body = JSON.stringify({ hello: nonce });
        const unsigned = await j.anonymous(app, "/hooks/test", { method: "POST", body });
        const wrong = await j.anonymous(app, "/hooks/test", {
          method: "POST",
          body,
          headers: { "X-Signature": signWebhook("wrong-secret", body) },
        });
        if (unsigned.status !== 401 || wrong.status !== 401) fail(`unsigned → ${unsigned.status}, wrong → ${wrong.status}`);
        return { value: undefined };
      });
      await j.step("webhook: a correctly signed request reaches the app without sign-in", async () => {
        const body = JSON.stringify({ hello: nonce });
        const res = await j.anonymous(app, "/hooks/test", {
          method: "POST",
          body,
          headers: { "X-Signature": signWebhook(hookSecret, body), "Content-Type": "application/json" },
        });
        const text = await res.text();
        if (res.status !== 200 || !text.includes(`hook received ${body.length} bytes, actor=webhook`)) {
          fail(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        return { value: undefined };
      });
      await j.step("cron: Run now calls the app and records the run", async () => {
        const ran = await j.api<{ ok: boolean; status: number; body: string }>("POST", `/v1/apps/${app.id}/crons/tick/run`);
        if (!ran.ok || !ran.body.includes(`tick ${nonce}`)) fail(`run answered ${ran.status}: ${ran.body}`);
        const s = await j.status(app);
        const tick = s.crons.find((c) => c.name === "tick");
        if (!tick?.last_run) fail(`no run recorded: ${JSON.stringify(s.crons)}`);
        return { value: undefined, detail: `HTTP ${ran.status}` };
      });
      await j.step("audit log records the changes, never a secret's value", async () => {
        const res = await j.api<{ logs: Array<{ event_type: string }> }>("GET", `/v1/apps/${app.id}/logs?limit=100`);
        const raw = JSON.stringify(res);
        if (raw.includes(secret) || raw.includes(hookSecret)) fail("a secret value appears in the logs");
        const types = new Set(res.logs.map((l) => l.event_type));
        return { value: undefined, detail: [...types].slice(0, 8).join(", ") };
      });
      await j.step("deploy v2, then roll back to v1", async () => {
        await j.deploy(app, serverApp(nonce, "v2"));
        await j.expectServed(app, "/", `journey server v2 ${nonce}`);
        await j.api("POST", `/v1/apps/${app.id}/rollback`, { release_id: v1 });
        await j.waitSynced(app);
        await j.expectServed(app, "/", `journey server v1 ${nonce}`);
        return { value: undefined };
      });
    });
  }

  if (parts.has("container")) {
    await j.part("SQLite app (ECS + EFS)", async () => {
      const app = await j.step("create app", async () => ({ value: await j.createApp("sqlite") }));
      await j.step("deploy a node:sqlite app (container tier)", async () => {
        const { tier } = await j.deploy(app, sqliteApp("v1"), 15 * 60_000);
        if (tier !== "container") fail(`went to the ${tier} tier, expected container`);
        return { value: undefined };
      });
      await j.step("it writes to and reads from its database", async () => {
        await j.expectServed(app, `/add?v=${nonce}`, "added", { timeoutMs: 5 * 60_000 });
        await j.expectServed(app, "/list", nonce);
        return { value: undefined };
      });
      await j.step("data survives a new release", async () => {
        await j.deploy(app, sqliteApp("v2"), 15 * 60_000);
        await j.expectServed(app, "/list", `v2 `, { timeoutMs: 5 * 60_000 });
        await j.expectServed(app, "/list", nonce);
        return { value: undefined };
      });
    });
  }
}

/**
 * The journey deletes apps, so it only runs as the e2e account (and the viewer only as the viewer account): a person's
 * token is refused before anything is touched. Returns the error, or null.
 */
export function wrongAccount(role: "EASIER_E2E_TOKEN" | "EASIER_E2E_VIEWER_TOKEN", email: string): string | null {
  const expected = role === "EASIER_E2E_TOKEN" ? E2E_EMAIL : E2E_VIEWER_EMAIL;
  return email === expected ? null : `${role} belongs to ${email}, not ${expected}. See docs/operations/e2e-journey.md.`;
}

if (import.meta.main) {
  const apiUrl = (process.env["EASIER_API_URL"] || "https://api.easier.sh").replace(/\/+$/, "");
  const token = process.env["EASIER_E2E_TOKEN"] ?? "";
  const viewerToken = process.env["EASIER_E2E_VIEWER_TOKEN"] ?? "";
  const keep = process.env["E2E_KEEP"] === "1";
  const all = ["static", "server", "sharing", "container"];
  const parts = new Set((process.env["E2E_ONLY"] || all.join(",")).split(",").map((p) => p.trim()));
  if (!token) {
    console.error(`EASIER_E2E_TOKEN is required (the ${E2E_EMAIL} service token). See docs/operations/e2e-journey.md.`);
    process.exit(2);
  }
  const api = new EasierApi(apiUrl, token);
  const me = await api.me();
  const viewerEmail = viewerToken ? (await new EasierApi(apiUrl, viewerToken).me()).email : null;
  const refused = wrongAccount("EASIER_E2E_TOKEN", me.email) ?? (viewerEmail && wrongAccount("EASIER_E2E_VIEWER_TOKEN", viewerEmail));
  if (refused) {
    console.error(refused);
    process.exit(2);
  }

  const runId = Date.now().toString(36).slice(-6);
  const nonce = `${runId}-${crypto.randomUUID().slice(0, 8)}`;
  const j = new Journey(apiUrl, token, viewerEmail ? { token: viewerToken, email: viewerEmail } : null, runId);
  console.log(`easier e2e journey against ${apiUrl} (run ${runId}; parts: ${[...parts].join(", ")})`);
  if (!keep) {
    // An earlier run that was killed before its cleanup (a cancelled workflow) left its apps behind.
    const leftovers = (await api.ownedApps(me.id)).filter(
      (a) => Date.now() - Date.parse(a.created_at ?? "") > LEFTOVER_AGE_MS,
    );
    for (const app of leftovers) {
      try {
        await api.deleteApp(app.id);
        console.log(`deleted ${app.slug}, left over from an earlier run`);
      } catch (err) {
        console.log(`! could not delete the leftover ${app.slug}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  const started = performance.now();
  try {
    await run(j, parts, nonce);
  } finally {
    await j.cleanup();
  }
  console.log(`\n${j.summary()}\n(${((performance.now() - started) / 1000).toFixed(0)}s)`);
  process.exit(j.failed > 0 ? 1 : 0);
}
