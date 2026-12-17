import { scanTextForSecrets } from "@easier/varlock-bridge";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { collectDeployableFiles, type DeployFileContent, type EasierMcpClient } from "./client.ts";
import { MANIFEST_REFERENCE } from "./manifest-reference.ts";

export const MCP_VERSION: string = pkg.version;

export interface McpToolSpec {
  readonly name: string;
  /** Short display name, shown by clients that list tools. */
  readonly title: string;
  readonly description: string;
  /** The tool only reads (MCP `readOnlyHint`). */
  readonly readOnly?: boolean;
  /** MCP `destructiveHint` for a tool that writes; omitted means the MCP default (true). */
  readonly destructive?: false;
  readonly requiresHumanApprovalWhen?: string;
}

/**
 * What the server tells the agent when it connects (MCP `instructions`). Agents decide from this and the tool
 * descriptions whether Easier is the tool for a request, so both name the words users actually say: deploy, host,
 * publish, put online, share with, send a link to.
 */
export const EASIER_MCP_INSTRUCTIONS =
  "Easier deploys and shares web apps (static sites, single HTML files, Node/Bun/Python server apps, SQLite apps) " +
  "on AWS and returns an HTTPS URL. Use these tools whenever the user asks to deploy, host, publish, ship, put online, " +
  "go live or get a link for an app, or to share it with, or send a link to, a colleague, a team, a client or the " +
  "public. No AWS account, Dockerfile or hosting config is needed.\n\n" +
  "Typical flow: build the app if it has a build step; call deploy_app with its folder (a static site's build " +
  "output, e.g. ./dist, or the project folder of a server app); for a server app, poll get_app_status until the " +
  "build succeeded; then call share_app with the person's email. A newly created app starts private; deploying to " +
  "an existing app keeps its sharing, so tell the user the visibility deploy_app returns (app.visibility). Sharing " +
  "asked for by an agent needs the user's confirmation: share_app returns an approval_url, which the user opens; " +
  "then send the app's URL to the people it's shared with (they sign in with that email; the app needs no login " +
  "code). Revoke access (remove_email) in a share_app call of its own. To start from scratch, list_templates and " +
  "deploy_template create a new private app from a starter (a page, a CSV dashboard, a SQLite form, a webhook " +
  "logger). Scheduled jobs (crons), webhooks open to callers that don't sign in, a static site's build and more " +
  "memory go in an optional easier.toml; get_manifest_reference has its format. Never put secrets " +
  "in deployed files: declare them in .env.schema and ask the user to set the values in the dashboard " +
  "(www.easier.sh) or with `easier env set`.";

export const EASIER_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: "list_environments",
    title: "List environments",
    description: "List available Hosted/BYOC Environments, policies, and allowed Connectors.",
    readOnly: true,
  },
  {
    name: "list_connectors",
    title: "List connectors",
    description:
      "List available Managed Connectors and their usage docs (zero credentials). Where connectors are coming soon (the hosted cloud, for now) it returns `available: false` and none: don't plan an app around one there.",
    readOnly: true,
  },
  {
    name: "read_env_schema",
    title: "Read env schema",
    description: "Read Varlock .env.schema declarations and key presence flags (never secret values).",
    readOnly: true,
  },
  {
    name: "deploy_app",
    title: "Deploy, host or publish an app",
    description:
      "Deploy, host or publish a web app and get its HTTPS URL: a static site or build output (e.g. ./dist), a " +
      "single .html file, inline files, or a server app (server.ts, index.js, app.py, a Node package.json with no build script " +
      "whose start script is `node <file>` or that lists a server framework such as express or hono and has a start " +
      "script or main file, Next.js in server mode, a Python file importing flask, fastapi or streamlit; built in the cloud, and a " +
      "build script is never run there except for Next.js). Use it " +
      "whenever the user asks to deploy, host, publish, ship, put online, go live or get a link for something you " +
      "built; no AWS account, Dockerfile or hosting config is needed. Deploying again with the same name ships a new " +
      "release of that app and keeps its sharing as it is. A newly created app starts private (only its owner can " +
      "open it); report the visibility this returns (app.visibility) rather than assuming it. To give someone " +
      "access, call share_app next. Files are scanned for hardcoded secrets before upload. Static apps are live " +
      "when this returns. Files are published as they are: a static site's package.json build script is NOT run " +
      "unless you pass build: true (or its easier.toml has build = true), so deploy the build output (e.g. ./dist) " +
      "or pass build: true with the project's source folder. Server apps, and static sites deployed with build: " +
      "true, return build.status 'building' (HTTP 202): the release is NOT live yet (the previous one keeps " +
      "serving), so poll get_app_status until build.status is 'succeeded' or 'failed' (see build.error), every ~5 " +
      "seconds; builds take a few minutes. A build doesn't see the app's environment variables (no VITE_* values). " +
      "Config the app reads (env vars) is declared in a .env.schema file in the deployed files; see set_app_config. " +
      "Streamlit and Gradio apps run on containers (WebSockets) and may be refused where those aren't enabled. " +
      "If the response has a `warning`, the release was published as static files; if this is meant to run as a server, " +
      "do what it says and deploy again, and if it is a static site, ignore it. " +
      "Scheduled jobs, webhooks, a build and memory are set in an optional easier.toml at the folder's root (call " +
      "get_manifest_reference for its format), e.g. a job every day at 07:00 Warsaw time: [[crons]] name = " +
      '"digest", schedule = "0 7 * * *", timezone = "Europe/Warsaw", path = "/cron/digest" (Easier POSTs to that ' +
      "path). An invalid easier.toml is refused (invalid_manifest) with `problems`, one line per field; keys Easier " +
      "doesn't know are ignored and listed in `manifest_warnings`.",
    // A deploy adds a release; the previous one stays and rollback_app restores it.
    destructive: false,
  },
  {
    name: "get_manifest_reference",
    title: "easier.toml reference",
    description:
      "Return the easier.toml format: scheduled jobs ([[crons]]: name, schedule, optional timezone, path), webhooks " +
      "open to callers that don't sign in ([[webhooks]] with optional signature checks), a static site's build " +
      "(build, [static] output) and memory ([resources]). Call it before writing an easier.toml. Answers locally; " +
      "nothing is deployed.",
    readOnly: true,
  },
  {
    name: "get_app_logs",
    title: "Get app logs",
    description: "Fetch redacted runtime, deploy, and audit logs for debugging.",
    readOnly: true,
  },
  {
    name: "get_app_status",
    title: "Get app URL and status",
    description:
      "Return the app's URL, state, visibility, releases, grants, env schema status, and `build` (the latest server " +
      "release's build: queued, building, deploying, succeeded or failed). Container apps (SQLite, Streamlit, Gradio) " +
      "also return `runtime`: state (running, updating, restarting, failed, asleep or waking) and last_error, and " +
      "`app.always_on` (1: the owner keeps it awake, it never sleeps). Agents can't change always on; the owner can, " +
      "in the dashboard or with `easier always-on <app> on|off`. `crons` lists the app's [[crons]] with `last_run` and " +
      "`recent_runs` (status succeeded, failed or missed: nothing ran, with `detail` saying why) and, where crons run " +
      "on their schedules (`cron_scheduling` 'enabled'), `scheduling.state` (active, pending, error or not_scheduled " +
      "with a reason; `over_plan` true when the owner's plan keeps it off the schedule: it runs too often, or the " +
      "owner has more crons than the plan schedules).",
    readOnly: true,
  },
  {
    name: "set_app_config",
    title: "Set app config",
    description:
      "Set non-sensitive config variables (they become env vars); refuses secrets. A key counts as a secret unless " +
      "the app's .env.schema declares it `# @sensitive=false` on the line above `KEY=`, so for a new variable add " +
      "that to .env.schema, deploy_app the whole app again (dir; a deploy replaces every file), wait for the build to " +
      "succeed, then call this. A refusal lists the exact " +
      "lines to add (schema_snippet), except for names that look like secrets (KEY, TOKEN, PASSWORD, DATABASE_URL…): " +
      "a human sets those with `easier env set` or in the Dashboard (secrets_url). For a server app the new " +
      ".env.schema applies only once the build succeeded (get_app_status).",
  },
  {
    name: "share_app",
    title: "Share an app or send a link",
    description:
      "Share an app with a colleague, teammate or client by email, or change who can open it: 'restricted' (only " +
      "people it's shared with), 'org' (everyone at the owner's organization) or 'public' (anyone with the link). Use " +
      "it when the user asks to share with someone, send someone a link, give or invite someone access, let a team " +
      "see the app, make it public, or revoke someone's access (remove_email applies at once). Revoke in a call of " +
      "its own: when a call also grants access or widens visibility it needs approval, and its remove_email is " +
      "dropped. 'restricted' turns off org and public access but keeps the people it's shared with; to make the " +
      "app owner-only, also remove each of them (get_app_status lists the grants). Granting access or " +
      "widening visibility from an agent needs the user's confirmation: the call answers status " +
      "'approval_required' with an approval_url. That isn't an error and shouldn't be retried: give the link to the " +
      "user to open, then send the app's URL (get_app_status) to the people it's shared with; they sign in with that " +
      "email. A pull request's preview app (is_preview true; preview_of names the parent when you can see it) " +
      "follows its parent's sharing: share the parent instead (409 preview_follows_parent).",
    requiresHumanApprovalWhen: "a person is granted access, or visibility is widened to 'org' or 'public'",
  },
  {
    name: "rollback_app",
    title: "Roll back an app",
    description:
      "Atomically roll back an app to a previous release. For container apps (a database, Streamlit or Gradio) it " +
      "answers rollback.status 'pending': the release goes live once its task is running (poll get_app_status).",
  },
  {
    name: "get_usage",
    title: "Get plan usage",
    description:
      "Return the account's plan (Free or Pro), its subscription when billing is on (billing.status: active, past_due " +
      "with grace_until, ended; period_end, cancel_at_period_end) and, for each limit (active apps, deploys in the last " +
      "24 hours, build minutes this month, storage, public apps, database apps awake at once, open pull request " +
      "previews, always-on apps, scheduled crons), how much is used and the maximum. A tool refused for a limit answers error " +
      "'quota_exceeded' with limit, used, max, plan and a message to relay to the user, with upgrade_url: with " +
      "upgrade_plan 'pro', the dashboard page where the user (not the agent) can upgrade; otherwise where they can ask " +
      "for a higher limit. Don't retry until something was freed (or, for deploys_per_day, until retry_after_s passed).",
    readOnly: true,
  },
  {
    name: "list_templates",
    title: "List starter templates",
    description:
      "List starter templates (a prototype page, a dashboard from a CSV, a form saving to SQLite, a webhook logger): " +
      "id, name, summary, runtime (static: live in seconds; server/sqlite: built first, a few minutes), files, and " +
      "whether this account can deploy it here (available, unavailable_reason). Pass `template` to get its files' " +
      "contents, to customize them and deploy with deploy_app.",
    readOnly: true,
  },
  {
    name: "deploy_template",
    title: "Deploy a starter template",
    description:
      "Create a new private app from a starter template and deploy it in one step (it never redeploys an existing " +
      "app). Returns the app (url), the release, next_steps for the user, and `build` for server templates: then the " +
      "app is NOT live yet; poll get_app_status until build.status is 'succeeded' or 'failed'. To show it to someone " +
      "else, share it with share_app.",
    // It only creates a new private app; it never touches an existing one.
    destructive: false,
  },
] as const;

/** The registration fields (title, description, annotations) a tool takes from its spec. */
function toolMeta(name: string) {
  const spec = EASIER_MCP_TOOLS.find((t) => t.name === name);
  if (!spec) throw new Error(`No spec for MCP tool ${name}`);
  return {
    title: spec.title,
    description: spec.description,
    annotations: {
      title: spec.title,
      readOnlyHint: spec.readOnly ?? false,
      ...(spec.destructive === false ? { destructiveHint: false } : {}),
    },
  };
}

function jsonResult(payload: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function createEasierMcpServer(client: EasierMcpClient): McpServer {
  const server = new McpServer(
    {
      name: "easier-mcp",
      title: "Easier",
      version: MCP_VERSION,
      websiteUrl: "https://www.easier.sh",
    },
    { instructions: EASIER_MCP_INSTRUCTIONS },
  );

  server.registerTool(
    "list_environments",
    {
      ...toolMeta("list_environments"),
      inputSchema: {},
    },
    async () => {
      const res = await client.request("GET", "/v1/environments");
      return jsonResult(res.data, !res.ok);
    },
  );

  server.registerTool(
    "list_connectors",
    {
      ...toolMeta("list_connectors"),
      inputSchema: {
        env: z.string().optional().describe("Optional Environment slug"),
      },
    },
    async () => {
      const res = await client.request("GET", "/v1/connectors");
      return jsonResult(res.data, !res.ok);
    },
  );

  server.registerTool(
    "read_env_schema",
    {
      ...toolMeta("read_env_schema"),
      inputSchema: {
        app: z.string().min(1).describe("App slug or ID"),
      },
    },
    async ({ app }) => {
      const res = await client.request("GET", `/v1/apps/${encodeURIComponent(app)}/env-schema`);
      return jsonResult(res.data, !res.ok);
    },
  );

  server.registerTool(
    "deploy_app",
    {
      ...toolMeta("deploy_app"),
      inputSchema: {
        name: z
          .string()
          .optional()
          .describe(
            "App slug/name; an existing app's name ships a new release of it (inferred from dir if omitted)",
          ),
        dir: z
          .string()
          .optional()
          .describe(
            "Local directory (e.g. ./dist, or a server app's project folder) or single .html file path to deploy",
          ),
        files: z
          .record(
            z.string(),
            z.union([z.string(), z.object({ encoding: z.literal("base64"), content: z.string() })]),
          )
          .optional()
          .describe(
            "Inline map of relative file paths to UTF-8 text contents, or { encoding: 'base64', content } for binary files (e.g. { 'index.html': '<h1>Hi</h1>' })",
          ),
        build: z
          .boolean()
          .optional()
          .describe(
            "true: run the static site's package.json build script on Easier and publish its output (dist, build, out, " +
              ".output/public or public); the release is built first (build.status 'building', not live yet). Omit to " +
              "publish the files as they are.",
          ),
      },
    },
    async ({ name, dir, files: inlineFiles, build }) => {
      let files: Record<string, DeployFileContent> = {};
      let resolvedName = name;

      try {
        if (inlineFiles && Object.keys(inlineFiles).length > 0) {
          files = inlineFiles;
          resolvedName = resolvedName ?? "agent-app";
        } else if (dir) {
          const collected = collectDeployableFiles(dir);
          files = collected.files;
          resolvedName = resolvedName ?? collected.defaultName;
        } else {
          return jsonResult({ error: "Provide either `dir` or `files` to deploy." }, true);
        }
      } catch (err) {
        return jsonResult({ error: err instanceof Error ? err.message : "Failed to collect files" }, true);
      }

      // Local Varlock secret leak scan before bytes leave the agent host (RFC-003 §3)
      const findings: Array<{ file: string; pattern: string; line: number }> = [];
      for (const [relPath, content] of Object.entries(files)) {
        if (typeof content !== "string") continue;
        for (const f of scanTextForSecrets(content)) {
          findings.push({ file: relPath, pattern: f.pattern, line: f.line });
        }
      }
      if (findings.length > 0) {
        return jsonResult(
          {
            error: "secret_leak_detected",
            message: "Blocked by Varlock scan: remove hardcoded secrets and declare them in .env.schema instead.",
            findings,
          },
          true,
        );
      }

      const createRes = await client.request<{ app?: { id: string; slug: string } }>("POST", "/v1/apps", {
        name: resolvedName,
      });
      if (!createRes.ok || !createRes.data.app) {
        return jsonResult(createRes.data, true);
      }

      // /deploy decides what to build: `build: true` asks for it, else the server reads the manifest (`build = true` in
      // easier.toml asks too) and publishes the files as they are when it doesn't.
      const depRes = await client.request(
        "POST",
        `/v1/apps/${encodeURIComponent(createRes.data.app.id)}/deploy`,
        build ? { files, build: true } : { files },
      );
      return jsonResult(depRes.data, !depRes.ok);
    },
  );

  server.registerTool(
    "get_manifest_reference",
    {
      ...toolMeta("get_manifest_reference"),
      inputSchema: {},
    },
    async () => ({ content: [{ type: "text" as const, text: MANIFEST_REFERENCE }] }),
  );

  server.registerTool(
    "get_app_logs",
    {
      ...toolMeta("get_app_logs"),
      inputSchema: {
        app: z.string().min(1).describe("App slug or ID"),
        limit: z.number().int().min(1).max(200).optional().describe("Max number of log entries (default 50)"),
      },
    },
    async ({ app, limit }) => {
      const qs = limit ? `?limit=${limit}` : "";
      const res = await client.request("GET", `/v1/apps/${encodeURIComponent(app)}/logs${qs}`);
      return jsonResult(res.data, !res.ok);
    },
  );

  server.registerTool(
    "get_app_status",
    {
      ...toolMeta("get_app_status"),
      inputSchema: {
        app: z.string().min(1).describe("App slug or ID"),
      },
    },
    async ({ app }) => {
      const res = await client.request("GET", `/v1/apps/${encodeURIComponent(app)}/status`);
      return jsonResult(res.data, !res.ok);
    },
  );

  server.registerTool(
    "set_app_config",
    {
      ...toolMeta("set_app_config"),
      inputSchema: {
        app: z.string().min(1).describe("App slug or ID"),
        vars: z
          .record(z.string(), z.string())
          .describe("Map of config key/value pairs; each key must be declared @sensitive=false in .env.schema"),
      },
    },
    async ({ app, vars }) => {
      const res = await client.request("PUT", `/v1/apps/${encodeURIComponent(app)}/config`, { vars });
      return jsonResult(res.data, !res.ok);
    },
  );

  server.registerTool(
    "share_app",
    {
      ...toolMeta("share_app"),
      inputSchema: {
        app: z.string().min(1).describe("App slug or ID"),
        visibility: z
          .enum(["restricted", "org", "public"])
          .optional()
          .describe(
            "Who can open the app: restricted (only people it's shared with; keeps their grants), org or public " +
              "(widening to org/public needs the user's approval)",
          ),
        grant: z
          .object({
            email: z.string().email(),
            role: z.enum(["user", "editor"]).default("user"),
          })
          .optional()
          .describe("Share with one person by email (needs the user's approval); role 'user' opens the app, 'editor' can edit it"),
        remove_email: z
          .string()
          .email()
          .optional()
          .describe("Email to revoke immediately; send it in a call without grant or a widening visibility"),
      },
    },
    async ({ app, visibility, grant, remove_email }) => {
      const res = await client.request("PUT", `/v1/apps/${encodeURIComponent(app)}/shares`, {
        visibility,
        grant,
        remove_email,
      });
      // Both 200 (applied) and 202 (approval_required) are valid structured outcomes
      const isErr = res.status >= 400;
      return jsonResult(res.data, isErr);
    },
  );

  server.registerTool(
    "rollback_app",
    {
      ...toolMeta("rollback_app"),
      inputSchema: {
        app: z.string().min(1).describe("App slug or ID"),
        release_id: z.string().optional().describe("Optional target release ID; defaults to previous release"),
      },
    },
    async ({ app, release_id }) => {
      const res = await client.request("POST", `/v1/apps/${encodeURIComponent(app)}/rollback`, { release_id });
      return jsonResult(res.data, !res.ok);
    },
  );

  server.registerTool(
    "get_usage",
    {
      ...toolMeta("get_usage"),
      inputSchema: {},
    },
    async () => {
      const res = await client.request("GET", "/v1/me/usage");
      return jsonResult(res.data, !res.ok);
    },
  );

  server.registerTool(
    "list_templates",
    {
      ...toolMeta("list_templates"),
      inputSchema: {
        template: z.string().optional().describe("A template id: returns its files' contents"),
      },
    },
    async ({ template }) => {
      const res = template
        ? await client.request("GET", `/v1/templates/${encodeURIComponent(template)}`)
        : await client.request("GET", "/v1/templates");
      return jsonResult(res.data, !res.ok);
    },
  );

  server.registerTool(
    "deploy_template",
    {
      ...toolMeta("deploy_template"),
      inputSchema: {
        template: z.string().min(1).describe("Template id from list_templates (e.g. 'prototype')"),
        name: z
          .string()
          .optional()
          .describe("App name (slug); omit for a fresh '<template>-xxxx' name. A taken name is refused (409)."),
      },
    },
    async ({ template, name }) => {
      const res = await client.request<Record<string, unknown> & { template?: { next_steps?: readonly string[] } }>(
        "POST",
        `/v1/templates/${encodeURIComponent(template)}/deploy`,
        name ? { name } : {},
      );
      if (!res.ok) return jsonResult(res.data, true);
      return jsonResult({ ...res.data, next_steps: res.data.template?.next_steps ?? [] });
    },
  );

  return server;
}
