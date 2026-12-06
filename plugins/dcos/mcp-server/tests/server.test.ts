import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDcosMcpServer } from "../src/server.js";
import { approvedDecision, FakeDcosApi, pendingDecision } from "./fixtures.js";

describe("DCOS MCP server", () => {
  let server: McpServer;
  let client: Client;

  beforeEach(async () => {
    [server, client] = await connectTestClient(new FakeDcosApi());
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it("initializes and lists exactly the nine scoped tools", async () => {
    const result = await client.listTools();
    const names = result.tools.map((tool) => tool.name).sort();

    expect(names).toEqual([
      "approve_decision",
      "create_decision",
      "create_execution_task",
      "get_audit_timeline",
      "get_decision",
      "get_project",
      "list_decisions",
      "list_projects",
      "submit_role_opinion",
    ]);
    for (const tool of result.tools.filter((candidate) => candidate.name.startsWith("get_") || candidate.name.startsWith("list_"))) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
    for (const tool of result.tools.filter((candidate) => !candidate.name.startsWith("get_") && !candidate.name.startsWith("list_"))) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it.each([
    ["list_projects", {}, "digital-court-os"],
    ["get_project", { projectId: "digital-court-os" }, "digital-court-os"],
    ["list_decisions", { projectId: "digital-court-os" }, pendingDecision.id],
    ["get_decision", { decisionId: approvedDecision.id }, approvedDecision.id],
    ["get_audit_timeline", { decisionId: pendingDecision.id }, `${pendingDecision.id}:created`],
  ])("serves valid %s input", async (name, args, expectedText) => {
    const result = await client.callTool({ name, arguments: args });

    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.structuredContent)).toContain(expectedText);
  });

  it.each([
    ["list_projects", { unexpected: true }],
    ["get_project", { projectId: "missing-project" }],
    ["list_decisions", { status: "invalid" }],
    ["get_decision", { decisionId: "missing-decision" }],
    ["get_audit_timeline", {}],
  ])("returns a structured error for invalid %s input", async (name, args) => {
    const result = await client.callTool({ name, arguments: args });

    expect(result.isError).toBe(true);
    expect(Array.isArray(result.content)).toBe(true);
    expect((result.content as Array<{ type: string }>)[0]).toMatchObject({ type: "text" });
  });

  it.each(["create_decision", "submit_role_opinion", "approve_decision", "create_execution_task"])(
    "validates required parameters for %s",
    async (name) => {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError).toBe(true);
    },
  );
});

async function connectTestClient(api: FakeDcosApi): Promise<[McpServer, Client]> {
  const server = createDcosMcpServer({ api, now: () => new Date("2026-08-05T08:00:00.000Z") });
  const client = new Client({ name: "dcos-test-client", version: "0.1.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return [server, client];
}
