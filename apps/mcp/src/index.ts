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
    description: "Run varlock scan, build, and deploy a directory as a Private Small Software app.",
  },
  {
    name: "get_app_logs",
    description: "Fetch redacted runtime and HTTP logs for debugging.",
  },
  {
    name: "get_app_status",
    description: "Return app wake state, release history, cron status, and MTD spend.",
  },
  {
    name: "set_app_config",
    description: "Set non-sensitive (@sensitive=false) config variables; refuses secret values.",
  },
  {
    name: "share_app",
    description: "Grant user/editor access or request human confirmation when widening visibility.",
    requiresHumanApprovalWhen: "visibility widened to 'org' or 'public'",
  },
  {
    name: "rollback_app",
    description: "Atomically roll back an app to a previous release.",
  },
] as const;
