import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { DcosService } from "./service.js";
import { DcosError, type DcosApi } from "./types.js";

type ServerOptions = {
  api: DcosApi;
  now?: () => Date;
};

const outputSchema = z.object({
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
});

const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const idSchema = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const idempotencyKeySchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const shortTextSchema = z.string().trim().min(1).max(200);
const bodySchema = z.string().trim().min(1).max(10_000).refine(
  (value) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/.test(value),
  "Text contains forbidden control characters",
);

const listProjectsInput = z.object({}).strict();
const getProjectInput = z.object({ projectId: idSchema }).strict();
const listDecisionsInput = z.object({
  projectId: idSchema.optional(),
  status: z.enum(["all", "pending", "approved", "rejected", "escalated"]).optional(),
}).strict();
const getDecisionInput = z.object({ decisionId: idSchema }).strict();
const getAuditTimelineInput = z.object({
  projectId: idSchema.optional(),
  decisionId: idSchema.optional(),
}).strict().refine(
  (value) => Boolean(value.projectId) !== Boolean(value.decisionId),
  "Provide exactly one of projectId or decisionId",
);

const createDecisionInput = z.object({
  projectId: idSchema,
  title: shortTextSchema,
  body: bodySchema,
  fromOfficialId: idSchema,
  toOfficialId: idSchema.or(z.literal("all")),
  decisionType: z.enum(["question", "escalation"]),
  idempotencyKey: idempotencyKeySchema,
  confirm: z.boolean(),
}).strict();

const submitRoleOpinionInput = z.object({
  decisionId: idSchema,
  role: shortTextSchema.max(50),
  stance: z.enum(["support", "oppose", "risk", "missing_information"]),
  opinion: bodySchema,
  idempotencyKey: idempotencyKeySchema,
  confirm: z.boolean(),
}).strict();

const approveDecisionInput = z.object({
  decisionId: idSchema,
  verdict: z.enum(["approve", "reject"]),
  rationale: bodySchema,
  confirmer: shortTextSchema.max(50),
  idempotencyKey: idempotencyKeySchema,
  confirm: z.boolean(),
}).strict();

const createExecutionTaskInput = z.object({
  decisionId: idSchema,
  title: shortTextSchema,
  body: bodySchema,
  fromOfficialId: idSchema,
  toOfficialId: idSchema,
  acceptanceCriteria: z.array(shortTextSchema.max(500)).min(1).max(20),
  dependencies: z.array(idSchema).max(20),
  idempotencyKey: idempotencyKeySchema,
  confirm: z.boolean(),
}).strict();

export function createDcosMcpServer(options: ServerOptions) {
  const service = new DcosService(options.api, options.now);
  const server = new McpServer(
    { name: "dcos", version: "0.1.0" },
    { capabilities: { tools: { listChanged: false } } },
  );

  server.registerTool(
    "list_projects",
    {
      title: "List DCOS projects",
      description: "List projects derived from the existing DCOS court board without modifying state.",
      inputSchema: listProjectsInput,
      outputSchema,
      annotations: readAnnotations,
    },
    () => handle(() => service.listProjects()),
  );

  server.registerTool(
    "get_project",
    {
      title: "Get a DCOS project",
      description: "Read one project with its existing decisions and tasks.",
      inputSchema: getProjectInput,
      outputSchema,
      annotations: readAnnotations,
    },
    (input) => handle(() => service.getProject(input.projectId)),
  );

  server.registerTool(
    "list_decisions",
    {
      title: "List DCOS decisions",
      description: "List question, review, and escalation records using server evidence for approval state.",
      inputSchema: listDecisionsInput,
      outputSchema,
      annotations: readAnnotations,
    },
    (input) => handle(() => service.listDecisions(input)),
  );

  server.registerTool(
    "get_decision",
    {
      title: "Get a DCOS decision",
      description: "Read one decision and its role comments and structured review evidence.",
      inputSchema: getDecisionInput,
      outputSchema,
      annotations: readAnnotations,
    },
    (input) => handle(() => service.getDecision(input.decisionId)),
  );

  server.registerTool(
    "get_audit_timeline",
    {
      title: "Get a deterministic DCOS audit timeline",
      description: "Build a stable read-only timeline from existing project or decision records.",
      inputSchema: getAuditTimelineInput,
      outputSchema,
      annotations: readAnnotations,
    },
    (input) => handle(() => service.getAuditTimeline(input)),
  );

  server.registerTool(
    "create_decision",
    {
      title: "Create a DCOS decision",
      description: "Preview by default through confirm=false; a confirmed create uses the existing authenticated DCOS API.",
      inputSchema: createDecisionInput,
      outputSchema,
      annotations: writeAnnotations,
    },
    (input) => handle(() => service.createDecision(input)),
  );

  server.registerTool(
    "submit_role_opinion",
    {
      title: "Submit a role opinion",
      description: "Preview or append one idempotency-marked role opinion through the controlled comment API.",
      inputSchema: submitRoleOpinionInput,
      outputSchema,
      annotations: writeAnnotations,
    },
    (input) => handle(() => service.submitRoleOpinion(input)),
  );

  server.registerTool(
    "approve_decision",
    {
      title: "Approve or reject a decision",
      description: "Preview decision approval; MCP API-key clients have no authority to write the operator-only human verdict.",
      inputSchema: approveDecisionInput,
      outputSchema,
      annotations: writeAnnotations,
    },
    (input) => handle(() => service.approveDecision(input)),
  );

  server.registerTool(
    "create_execution_task",
    {
      title: "Create an execution task",
      description: "Create a task only for a decision with done status and structured 审核/通过 evidence; supports preview first.",
      inputSchema: createExecutionTaskInput,
      outputSchema,
      annotations: writeAnnotations,
    },
    (input) => handle(() => service.createExecutionTask(input)),
  );

  return server;
}

async function handle(action: () => Promise<unknown>) {
  try {
    const payload = { ok: true as const, data: await action() };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  } catch (error) {
    const normalized = error instanceof DcosError
      ? error
      : new DcosError("INTERNAL_ERROR", "Unexpected DCOS MCP error");
    const payload = {
      ok: false as const,
      error: {
        code: normalized.code,
        message: normalized.message,
        ...(normalized.details ? { details: normalized.details } : {}),
      },
    };
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }
}
