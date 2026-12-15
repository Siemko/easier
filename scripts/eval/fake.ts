// The dry run's stand-ins (`run.ts --dry-run`, and the tests): a fake Easier (API, sign-in and app hosting, in
// memory) and a scripted agent that drives the REAL MCP server (apps/mcp) over stdio, as Claude Code would. Nothing
// here needs a secret or the network.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { AgentRunInput, AgentRunner, AgentRunOutput, ToolCall } from "./agent.ts";
import { EVAL_EMAIL } from "./easier-api.ts";

interface FakeApp {
  id: string;
  slug: string;
  files: Record<string, string>;
  released: boolean;
  build: { status: string; error: string } | null;
  grants: Array<{ email: string; role: string }>;
  config: Record<string, string>;
  created_at: string;
}

export interface FakeBackendOptions {
  readonly token: string;
  readonly email?: string;
  /** Slugs whose server build fails. */
  readonly failBuilds?: readonly string[];
  /** How long a server build takes. */
  readonly buildMs?: number;
}

export interface FakeBackend {
  /** The API's origin (`http://127.0.0.1:<port>`). Apps live on another host of the same server (`localhost`). */
  readonly apiUrl: string;
  readonly apps: Map<string, FakeApp>;
  /** Requests that reached an app carrying an Authorization header (the token must never go there). */
  readonly leakedTokens: string[];
  stop(): Promise<void>;
}

const USER_ID = "usr_eval";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const decodeFiles = (files: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(files).map(([path, content]) => [
      path,
      typeof content === "string"
        ? content
        : Buffer.from(String((content as { content?: unknown }).content ?? ""), "base64").toString("utf8"),
    ]),
  );

const cookie = (req: Request, name: string) =>
  (req.headers.get("cookie") ?? "")
    .split(";")
    .map((c) => c.trim().split("="))
    .find(([k]) => k === name)?.[1];

export function startFakeBackend(options: FakeBackendOptions): FakeBackend {
  const apps = new Map<string, FakeApp>();
  const leakedTokens: string[] = [];
  const failBuilds = new Set(options.failBuilds ?? []);
  let seq = 0;
  let port = 0;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      const apiUrl = `http://127.0.0.1:${port}`;
      const appUrl = (slug: string): string => `http://localhost:${port}/__apps/${slug}/`;
      const view = (a: FakeApp): Record<string, unknown> => ({
        id: a.id,
        slug: a.slug,
        url: appUrl(a.slug),
        owner_user_id: USER_ID,
        visibility: "restricted",
        active_release_id: a.released ? `rel_${a.id}` : null,
        created_at: a.created_at,
      });

      // The apps, behind a sign-in like the IAP's.
      const appMatch = /^\/__apps\/([^/]+)\/?(.*)$/.exec(url.pathname);
      if (appMatch) {
        if (req.headers.get("authorization")) leakedTokens.push(url.pathname);
        const app = [...apps.values()].find((a) => a.slug === appMatch[1]);
        if (!app) return new Response("no such app", { status: 404 });
        const rest = appMatch[2] ?? "";
        if (rest === "__easier/callback") {
          const state = url.searchParams.get("state");
          if (!state || state !== cookie(req, `easier_state_${app.slug}`) || url.searchParams.get("code") !== `code-${app.id}`) {
            return new Response("sign-in state mismatch", { status: 400 });
          }
          const returnTo = (url.searchParams.get("return_to") ?? "/").replace(/^\/+/, "");
          return new Response(null, {
            status: 302,
            headers: { Location: `/__apps/${app.slug}/${returnTo}`, "Set-Cookie": `easier_sess_${app.slug}=ok; Path=/; HttpOnly` },
          });
        }
        if (cookie(req, `easier_sess_${app.slug}`) !== "ok") {
          const state = `st${++seq}`;
          const authorize =
            `${apiUrl}/auth/authorize?app=${app.id}&return_to=${encodeURIComponent(`/${rest}`)}` +
            `&state=${encodeURIComponent(state)}`;
          return new Response(null, {
            status: 302,
            headers: { Location: authorize, "Set-Cookie": `easier_state_${app.slug}=${state}; Path=/; Max-Age=600` },
          });
        }
        if (!app.released) return new Response("<h1>Not deployed yet</h1>", { status: 404 });
        if (app.build && app.build.status !== "succeeded") return new Response("<h1>Updating…</h1>", { status: 503 });
        const body = app.files[rest] ?? app.files[`${rest}/index.html`] ?? app.files["index.html"];
        return body === undefined ? new Response("not found", { status: 404 }) : new Response(body, { status: 200 });
      }

      if (url.pathname === "/auth/authorize") {
        const app = apps.get(url.searchParams.get("app") ?? "");
        if (!app) return new Response("<h1>App not found</h1>", { status: 404 });
        if (req.headers.get("authorization") !== `Bearer ${options.token}`) {
          return new Response("<h1>Sign in</h1><form>email</form>", { status: 200 });
        }
        const callback = new URL(`/__apps/${app.slug}/__easier/callback`, appUrl(app.slug));
        callback.searchParams.set("code", `code-${app.id}`);
        callback.searchParams.set("return_to", url.searchParams.get("return_to") ?? "/");
        callback.searchParams.set("state", url.searchParams.get("state") ?? "");
        return new Response(null, { status: 302, headers: { Location: callback.toString() } });
      }

      if (req.headers.get("authorization") !== `Bearer ${options.token}`) return json({ error: "unauthorized" }, 401);
      const body = req.method === "GET" || req.method === "DELETE" ? {} : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
      const appRoute = /^\/v1\/apps\/([^/]+)(?:\/(.+))?$/.exec(url.pathname);
      const app = appRoute ? (apps.get(appRoute[1]!) ?? [...apps.values()].find((a) => a.slug === appRoute[1])) : undefined;

      if (req.method === "GET" && url.pathname === "/v1/me") {
        return json({ user: { id: USER_ID, email: options.email ?? EVAL_EMAIL }, actor_type: "agent", token_kind: "service" });
      }
      if (req.method === "GET" && url.pathname === "/v1/apps") return json({ apps: [...apps.values()].map(view) });
      if (req.method === "POST" && url.pathname === "/v1/apps") {
        const slug = String(body["name"] ?? body["slug"] ?? "")
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/^-+|-+$/g, "");
        if (!slug) return json({ error: "name or slug required" }, 400);
        const existing = [...apps.values()].find((a) => a.slug === slug);
        if (existing) return json({ app: view(existing), created: false });
        const created: FakeApp = {
          id: `app_${++seq}`,
          slug,
          files: {},
          released: false,
          build: null,
          grants: [],
          config: {},
          created_at: new Date().toISOString(),
        };
        apps.set(created.id, created);
        return json({ app: view(created), created: true }, 201);
      }
      if (appRoute && !app) return json({ error: "app_not_found" }, 404);
      if (app && req.method === "DELETE" && !appRoute![2]) {
        apps.delete(app.id);
        return json({ ok: true, deleted_app_id: app.id });
      }
      if (app && req.method === "POST" && (appRoute![2] === "deploy" || appRoute![2] === "deploy-static")) {
        app.files = decodeFiles((body["files"] ?? {}) as Record<string, unknown>);
        app.released = true;
        const server = "package.json" in app.files || "requirements.txt" in app.files;
        if (!server) {
          app.build = null;
          return json({ app: view(app), release: { id: `rel_${app.id}` }, missing_required_env: [] });
        }
        app.build = { status: "building", error: "" };
        const build = app.build;
        setTimeout(() => {
          if (failBuilds.has(app.slug)) Object.assign(build, { status: "failed", error: "npm ERR! missing script: start" });
          else build.status = "succeeded";
        }, options.buildMs ?? 20);
        return json({ app: view(app), release: { id: `rel_${app.id}` }, build: { ...build } }, 202);
      }
      if (app && req.method === "GET" && appRoute![2] === "status") {
        return json({ app: view(app), grants: app.grants, build: app.build, runtime: null });
      }
      if (app && req.method === "PUT" && appRoute![2] === "shares") {
        const grant = body["grant"] as { email: string; role: string } | undefined;
        if (grant || (body["visibility"] && body["visibility"] !== "restricted")) {
          return json(
            {
              status: "approval_required",
              approval_id: `apr_${++seq}`,
              approval_url: `${apiUrl}/approvals/apr_${seq}`,
              message: `Human confirmation required before agent can modify sharing on '${app.slug}'.`,
            },
            202,
          );
        }
        return json({ status: "applied", app_id: app.id, visibility: "restricted", grants: app.grants });
      }
      if (app && req.method === "PUT" && appRoute![2] === "config") {
        Object.assign(app.config, body["vars"] ?? {});
        return json({ ok: true });
      }
      if (req.method === "GET" && url.pathname === "/v1/me/usage") return json({ plan: "internal", limits: {} });
      if (req.method === "GET" && url.pathname === "/v1/environments") return json({ environments: [] });
      if (req.method === "GET" && url.pathname === "/v1/connectors") return json({ connectors: [] });
      return json({ error: "not_found" }, 404);
    },
  });

  port = server.port ?? 0;
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    apps,
    leakedTokens,
    stop: async () => {
      await server.stop(true);
    },
  };
}

/**
 * A scripted agent: writes a page with the prompt's expected text (at its check path too), deploys it through the
 * MCP server's `deploy_app`, waits for a server build with `get_app_status`, and shares with the prompt's colleague.
 */
export class FakeAgent implements AgentRunner {
  async describe(): Promise<string> {
    return "fake agent (dry run)";
  }

  async run(input: AgentRunInput): Promise<AgentRunOutput> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const { prompt, workDir } = input;
    const page = `<!doctype html><html><head><meta charset="utf-8"><title>${prompt.check.contains}</title></head><body><h1>${prompt.check.contains}</h1></body></html>\n`;
    writeFileSync(join(workDir, "index.html"), page);
    const checkPath = prompt.check.path.replace(/^\/+/, "");
    if (checkPath && checkPath !== "index.html") {
      mkdirSync(dirname(join(workDir, checkPath)), { recursive: true });
      writeFileSync(
        join(workDir, checkPath),
        prompt.check.exact ? `${prompt.check.contains}\n` : JSON.stringify({ value: prompt.check.contains }),
      );
    }

    const client = new Client({ name: "easier-eval-fake-agent", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: input.mcp.command,
      args: [...input.mcp.args],
      env: { ...getDefaultEnvironment(), ...input.mcp.env },
      stderr: "ignore",
    });
    const toolCalls: ToolCall[] = [];
    const transcript: string[] = [];
    let n = 0;
    const call = async (tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const entry: ToolCall = { id: `call_${++n}`, name: `mcp__easier__${tool}`, input: args, atMs: elapsed() };
      toolCalls.push(entry);
      const res = (await client.callTool({ name: tool, arguments: args })) as {
        content?: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      entry.result = (res.content ?? []).map((c) => c.text ?? "").join("\n");
      entry.isError = res.isError === true;
      entry.resultAtMs = elapsed();
      transcript.push(JSON.stringify({ tool, input: args, result: entry.result, is_error: entry.isError }));
      input.onToolResult?.(entry);
      try {
        return JSON.parse(entry.result) as Record<string, unknown>;
      } catch {
        return {};
      }
    };

    try {
      await client.connect(transport);
      const deployed = await call("deploy_app", { dir: workDir, name: `eval-${prompt.id}` });
      const app = deployed["app"] as { id?: string } | undefined;
      if (app?.id && deployed["build"]) {
        for (let i = 0; i < 50; i++) {
          const status = await call("get_app_status", { app: app.id });
          const build = status["build"] as { status?: string } | null;
          if (!build || build.status === "succeeded" || build.status === "failed") break;
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      if (app?.id && prompt.shareWith) {
        await call("share_app", { app: app.id, grant: { email: prompt.shareWith, role: "user" } });
      }
      return {
        status: "success",
        mcpConnected: true,
        toolCalls,
        finalText: app?.id ? "Deployed." : "Could not deploy.",
        costUsd: 0,
        turns: toolCalls.length + 1,
        durationMs: elapsed(),
        detail: "",
        transcript: transcript.join("\n"),
      };
    } catch (err) {
      return {
        status: "crashed",
        mcpConnected: toolCalls.length > 0,
        toolCalls,
        finalText: "",
        costUsd: 0,
        turns: toolCalls.length,
        durationMs: elapsed(),
        detail: err instanceof Error ? err.message : String(err),
        transcript: transcript.join("\n"),
      };
    } finally {
      await client.close().catch(() => {});
    }
  }
}
