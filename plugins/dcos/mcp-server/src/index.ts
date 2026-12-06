import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createDcosApiClient } from "./client.js";
import { createDcosMcpServer } from "./server.js";

const api = createDcosApiClient({
  baseUrl: process.env.DCOS_BASE_URL,
  apiKey: process.env.DCOS_API_KEY,
});
const server = createDcosMcpServer({ api });
const transport = new StdioServerTransport();

try {
  await server.connect(transport);
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown startup failure";
  process.stderr.write(`DCOS MCP server failed to start: ${message}\n`);
  process.exitCode = 1;
}
