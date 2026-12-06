import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const transport = new StdioClientTransport({
  command: "node",
  args: ["scripts/run-verified.mjs"],
  cwd: serverRoot,
  env: {
    DCOS_BASE_URL: process.env.DCOS_BASE_URL ?? "http://127.0.0.1:3000",
    ...(process.env.DCOS_API_KEY ? { DCOS_API_KEY: process.env.DCOS_API_KEY } : {}),
  },
});
const client = new Client({ name: "dcos-local-smoke", version: "0.1.0" }, { capabilities: {} });

try {
  await client.connect(transport);
  const tools = await client.listTools();
  const projects = await client.callTool({ name: "list_projects", arguments: {} });
  const decisions = await client.callTool({ name: "list_decisions", arguments: {} });

  if (projects.isError || decisions.isError) throw new Error("A DCOS read tool returned an error");
  const projectData = Array.isArray(projects.structuredContent?.data) ? projects.structuredContent.data : [];
  const decisionData = Array.isArray(decisions.structuredContent?.data) ? decisions.structuredContent.data : [];
  process.stdout.write(`${JSON.stringify({
    toolCount: tools.tools.length,
    tools: tools.tools.map((tool) => tool.name).sort(),
    projectCount: projectData.length,
    firstProjectId: projectData[0]?.projectId ?? null,
    decisionCount: decisionData.length,
    firstDecisionId: decisionData[0]?.id ?? null,
  }, null, 2)}\n`);
} finally {
  await client.close();
}
