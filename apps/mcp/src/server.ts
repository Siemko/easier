import { scanTextForSecrets } from "@easier/varlock-bridge";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { collectDeployableFiles, type DeployFileContent, type EasierMcpClient } from "./client.ts";

export const MCP_VERSION: string = pkg.version;

export interface McpToolSpec {
  readonly name: string;
  readonly description: string;
  readonly requiresHumanApprovalWhen?: string;
}

export const EASIER_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: "list_environments",
    description: "List available Hosted/BYOC Environments, policies, and allowed Connectors.",
  },
  {
    name: "list_connectors",
    description: "List available Managed Connectors and their usage docs (zero credentials).",
  },
  {
    name: "read_env_schema",
    description: "Read Varlock .env.schema declarations and key presence flags (never secret values).",
  },
  {
    name: "deploy_app",
    description:
      "Run varlock scan, build, and deploy a directory or inline files as a Private Small Software app. Static apps " +
      "are live when this returns. Server apps return build.status 'building': the release is NOT live yet (the " +
      "previous one keeps serving), so poll get_app_status until build.status is 'succeeded' or 'failed' (see " +
      "build.error), every ~5 seconds; builds take a few minutes.",
  },
  {
    name: "get_app_logs",
    description: "Fetch redacted runtime, deploy, and audit logs for debugging.",
  },
  {
    name: "get_app_status",
    description:
      "Return app state, URL, visibility, releases, grants, env schema status, and `build` (the latest server " +
      "release's build: queued, building, deploying, succeeded or failed). Apps using SQLite (persistent storage) " +
      "also return `runtime`: state (running, updating, restarting, failed, asleep or waking) and last_error, and " +
      "`app.always_on` (1: the owner keeps it awake, it never sleeps). Agents can't change always on; the owner can, " +
      "in the dashboard or with `easier always-on <app> on|off`.",
  },
  {
    name: "set_app_config",
    description: "Set non-sensitive (@sensitive=false) config variables; refuses secret values.",
  },
  {
    name: "share_app",
    description:
      "Grant user/editor access or request human confirmation when widening visibility to org/public. A pull request's preview app (is_preview true; preview_of names the parent when you can see it) follows its parent's sharing: share the parent instead (409 preview_follows_parent).",
    requiresHumanApprovalWhen: "visibility widened to 'org' or 'public'",
  },
  {
    name: "rollback_app",
    description:
      "Atomically roll back an app to a previous release. For apps using SQLite (persistent storage) it answers " +
      "rollback.status 'pending': the release goes live once its task is running (poll get_app_status).",
  },
  {
    name: "get_usage",
    description:
      "Return the account's plan and, for each limit (active apps, deploys in the last 24 hours, build minutes this " +
      "month, storage, public apps, database apps awake at once, open pull request previews), how much is used and the " +
      "maximum. A tool refused for a limit answers error 'quota_exceeded' with limit, used, max, plan and a message to " +
      "relay to the user (with upgrade_url, where they can ask for a higher limit); don't retry until something was " +
      "freed (or, for deploys_per_day, until retry_after_s passed).",
  },
  {
    name: "list_templates",
    description:
      "List starter templates (a prototype page, a dashboard from a CSV, a form saving to SQLite, a webhook logger): " +
      "id, name, summary, runtime (static: live in seconds; server/sqlite: built first, a few minutes), files, and " +
      "whether this account can deploy it here (available, unavailable_reason). Pass `template` to get its files' " +
      "contents, to customize them and deploy with deploy_app.",
  },
  {
    name: "deploy_template",
    description:
      "Create a new private app from a starter template and deploy it in one step (it never redeploys an existing " +
      "app). Returns the app (url), the release, next_steps for the user, and `build` for server templates: then the " +
      "app is NOT live yet; poll get_app_status until build.status is 'succeeded' or 'failed'. To show it to someone " +
      "else, share it with share_app.",
  },
] as const;

function toolDescription(name: string): string {
  const spec = EASIER_MCP_TOOLS.find((t) => t.name === name);
  if (!spec) throw new Error(`unknown tool ${name}`);
  return spec.description;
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
  const server = new McpServer({
    name: "easier-mcp",
    version: MCP_VERSION,
  });

  server.registerTool(
    "list_environments",
    {
      description: EASIER_MCP_TOOLS[0]!.description,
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
      description: EASIER_MCP_TOOLS[1]!.description,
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
      description: EASIER_MCP_TOOLS[2]!.description,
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
      description: EASIER_MCP_TOOLS[3]!.description,
      inputSchema: {
        name: z.string().optional().describe("App slug/name (inferred from dir if omitted)"),
        dir: z.string().optional().describe("Local directory or single .html file path to deploy"),
        files: z
          .record(
            z.string(),
            z.union([z.string(), z.object({ encoding: z.literal("base64"), content: z.string() })]),
          )
          .optional()
          .describe(
            "Inline map of relative file paths to UTF-8 text contents, or { encoding: 'base64', content } for binary files (e.g. { 'index.html': '<h1>Hi</h1>' })",
          ),
      },
    },
    async ({ name, dir, files: inlineFiles }) => {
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

      const depRes = await client.request(
        "POST",
        `/v1/apps/${encodeURIComponent(createRes.data.app.id)}/deploy-static`,
        { files },
      );
      return jsonResult(depRes.data, !depRes.ok);
    },
  );

  server.registerTool(
    "get_app_logs",
    {
      description: EASIER_MCP_TOOLS[4]!.description,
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
      description: EASIER_MCP_TOOLS[5]!.description,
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
      description: EASIER_MCP_TOOLS[6]!.description,
      inputSchema: {
        app: z.string().min(1).describe("App slug or ID"),
        vars: z.record(z.string(), z.string()).describe("Map of @sensitive=false config key/value pairs"),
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
      description: EASIER_MCP_TOOLS[7]!.description,
      inputSchema: {
        app: z.string().min(1).describe("App slug or ID"),
        visibility: z
          .enum(["restricted", "org", "public"])
          .optional()
          .describe("General access level (widening to org/public requires human approval)"),
        grant: z
          .object({
            email: z.string().email(),
            role: z.enum(["user", "editor"]).default("user"),
          })
          .optional()
          .describe("Individual colleague grant"),
        remove_email: z.string().email().optional().describe("Email to revoke immediately"),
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
      description: EASIER_MCP_TOOLS[8]!.description,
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
      description: EASIER_MCP_TOOLS[9]!.description,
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
      description: toolDescription("list_templates"),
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
      description: toolDescription("deploy_template"),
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
