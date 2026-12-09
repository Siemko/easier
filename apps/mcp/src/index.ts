#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { EasierMcpClient } from "./client.ts";
import { createEasierMcpServer } from "./server.ts";

export { EasierMcpClient, collectDeployableFiles } from "./client.ts";
export { EASIER_MCP_TOOLS, createEasierMcpServer } from "./server.ts";

if (import.meta.main) {
  const client = new EasierMcpClient({
    apiUrl: process.env["EASIER_API_URL"] ?? "http://localhost:4000",
    agentEmail: process.env["EASIER_AGENT_EMAIL"] ?? "alice@acme.com",
    agentToken: process.env["EASIER_AGENT_TOKEN"],
  });

  const server = createEasierMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
