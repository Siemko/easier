#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { EasierMcpClient, mcpClientOptionsFromEnv } from "./client.ts";
import { createEasierMcpServer } from "./server.ts";

export {
  DEFAULT_API_URL,
  EasierMcpClient,
  collectDeployableFiles,
  encodeFileContent,
  isLocalApiUrl,
  mcpClientOptionsFromEnv,
  type DeployFileContent,
} from "./client.ts";
export { EASIER_MCP_INSTRUCTIONS, EASIER_MCP_TOOLS, createEasierMcpServer } from "./server.ts";

if (import.meta.main) {
  let client: EasierMcpClient;
  try {
    client = new EasierMcpClient(mcpClientOptionsFromEnv());
  } catch (err) {
    console.error(`easier-mcp: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const server = createEasierMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
