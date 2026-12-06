import { createHash } from "node:crypto";
import {
  DcosError,
  type ApprovalStatus,
  type ApproveDecisionInput,
  type AuditEvent,
  type CourtBoardItem,
  type CreateDecisionInput,
  type CreateExecutionTaskInput,
  type DcosApi,
  type DecisionStatusFilter,
  type DecisionSummary,
  type ProjectSummary,
  type SubmitRoleOpinionInput,
} from "./types.js";

const DECISION_TYPES = new Set<CourtBoardItem["type"]>(["question", "review", "escalation"]);
const APPROVAL_STATUSES = new Set<DecisionStatusFilter>(["all", "pending", "approved", "rejected", "escalated"]);
const OPINION_MARKER_PREFIX = "[DCOS-MCP-OPINION:";

export class DcosService {
  constructor(
    private readonly api: DcosApi,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async listProjects(): Promise<ProjectSummary[]> {
    const items = await this.api.listBoardItems();
    const groups = new Map<string, CourtBoardItem[]>();
    for (const item of items) groups.set(item.projectId, [...(groups.get(item.projectId) ?? []), item]);

    return [...groups.entries()]
      .map(([projectId, projectItems]) => ({
        projectId,
        project: projectItems.find((item) => item.project)?.project,
        itemCount: projectItems.length,
        decisionCount: projectItems.filter(isDecision).length,
        openTaskCount: projectItems.filter((item) => item.type === "task" && item.status !== "done").length,
        updatedAt: latestTimestamp(projectItems.map((item) => item.updatedAt)),
      }))
      .sort((left, right) => compareText(left.projectId, right.projectId));
  }

  async getProject(projectId: string) {
    const items = (await this.api.listBoardItems()).filter((item) => item.projectId === projectId);
    if (items.length === 0) throw new DcosError("NOT_FOUND", `Project not found: ${projectId}`);
    const decisions = items.filter(isDecision).map(toDecisionSummary).sort(compareDecisions);
    const tasks = items
      .filter((item) => item.type === "task")
      .map(toItemSummary)
      .sort(compareItems);
    return {
      projectId,
      project: items.find((item) => item.project)?.project,
      itemCount: items.length,
      decisionIds: decisions.map((decision) => decision.id),
      decisions,
      tasks,
      updatedAt: latestTimestamp(items.map((item) => item.updatedAt)),
    };
  }

  async listDecisions(filters: { projectId?: string; status?: DecisionStatusFilter } = {}): Promise<DecisionSummary[]> {
    const status = filters.status ?? "all";
    if (!APPROVAL_STATUSES.has(status)) {
      throw new DcosError("INVALID_ARGUMENT", `Unsupported decision status: ${String(status)}`);
    }
    let items = (await this.api.listBoardItems()).filter(isDecision);
    if (filters.projectId) items = items.filter((item) => item.projectId === filters.projectId);
    const decisions = items.map(toDecisionSummary);
    return decisions
      .filter((decision) => status === "all" || decision.approvalStatus === status)
      .sort(compareDecisions);
  }

  async getDecision(decisionId: string): Promise<DecisionSummary> {
    const item = (await this.api.listBoardItems()).find((candidate) => candidate.id === decisionId);
    if (!item || !isDecision(item)) throw new DcosError("NOT_FOUND", `Decision not found: ${decisionId}`);
    return toDecisionSummary(item);
  }

  async getAuditTimeline(scope: { projectId?: string; decisionId?: string }): Promise<AuditEvent[]> {
    if (Boolean(scope.projectId) === Boolean(scope.decisionId)) {
      throw new DcosError("INVALID_ARGUMENT", "Provide exactly one of projectId or decisionId");
    }
    const allItems = await this.api.listBoardItems();
    const items = scope.projectId
      ? allItems.filter((item) => item.projectId === scope.projectId)
      : allItems.filter((item) => item.id === scope.decisionId && isDecision(item));
    if (items.length === 0) {
      throw new DcosError("NOT_FOUND", scope.projectId
        ? `Project not found: ${scope.projectId}`
        : `Decision not found: ${scope.decisionId}`);
    }

    return items
      .flatMap(toAuditEvents)
      .sort((left, right) => {
        const byTime = timestampValue(left.event.occurredAt) - timestampValue(right.event.occurredAt);
        if (byTime !== 0) return byTime;
        const byItem = compareText(left.event.itemId, right.event.itemId);
        return byItem !== 0 ? byItem : left.sequence - right.sequence;
      })
      .map(({ event }) => event);
  }

  async createDecision(input: CreateDecisionInput) {
    const items = await this.api.listBoardItems();
    const projectItem = items.find((item) => item.projectId === input.projectId);
    if (!projectItem) throw new DcosError("NOT_FOUND", `Project not found: ${input.projectId}`);
    const decisionId = `DECISION-${input.idempotencyKey}`;
    const timestamp = this.now().toISOString();
    const candidate: CourtBoardItem = {
      id: decisionId,
      threadId: `THREAD-${decisionId}`,
      fromOfficialId: input.fromOfficialId,
      toOfficialId: input.toOfficialId,
      type: input.decisionType,
      project: projectItem.project,
      projectId: input.projectId,
      status: "open",
      title: input.title,
      body: input.body,
      createdAt: timestamp,
      updatedAt: timestamp,
      comments: [],
    };
    const existing = items.find((item) => item.id === decisionId);
    if (existing) {
      if (!isDecision(existing) || !sameItemIdentity(existing, candidate)) {
        throw new DcosError("CONFLICT", `Idempotency key is already used by a different record: ${input.idempotencyKey}`);
      }
      return { preview: false, created: false, idempotent: true, decisionId, item: existing };
    }
    if (!input.confirm) {
      return { preview: true, created: false, idempotent: false, decisionId, proposedItem: candidate };
    }
    const created = await this.api.createBoardItem(candidate);
    return { preview: false, created: true, idempotent: false, decisionId, item: created };
  }

  async submitRoleOpinion(input: SubmitRoleOpinionInput) {
    const items = await this.api.listBoardItems();
    const decision = items.find((item) => item.id === input.decisionId && isDecision(item));
    if (!decision) throw new DcosError("NOT_FOUND", `Decision not found: ${input.decisionId}`);
    if (["approved", "rejected"].includes(getApprovalStatus(decision))) {
      throw new DcosError("PRECONDITION_FAILED", "Role opinions cannot be added after a final decision verdict");
    }
    const marker = `${OPINION_MARKER_PREFIX}${input.idempotencyKey}]`;
    const body = `${marker} [${input.stance}] ${input.opinion}`;
    const duplicate = (decision.comments ?? []).find((comment) => comment.body.includes(marker));
    if (duplicate) {
      if (duplicate.body !== body || duplicate.role !== input.role) {
        throw new DcosError("CONFLICT", `Opinion idempotency key is already used: ${input.idempotencyKey}`);
      }
      return { preview: false, submitted: false, persisted: true, idempotent: true, comment: duplicate };
    }
    const commentType = input.stance === "support" ? "建议" as const : "提醒" as const;
    if (!input.confirm) {
      return {
        preview: true,
        submitted: false,
        persisted: false,
        idempotent: false,
        proposedComment: { role: input.role, type: commentType, body },
      };
    }
    const result = await this.api.submitComment({
      taskId: decision.id,
      role: input.role,
      type: commentType,
      body,
      dryRun: false,
    });
    return {
      preview: false,
      submitted: result.wroteCourtBoard,
      persisted: result.wroteCourtBoard,
      serverDryRun: result.dryRun,
      idempotent: false,
      comment: result.comment,
    };
  }

  async approveDecision(input: ApproveDecisionInput) {
    const decision = await this.findDecision(input.decisionId);
    const approvalStatus = getApprovalStatus(decision);
    const requestedStatus: ApprovalStatus = input.verdict === "approve" ? "approved" : "rejected";
    if (approvalStatus === requestedStatus) {
      return { preview: false, executable: false, changed: false, idempotent: true, approvalStatus };
    }
    if (approvalStatus === "approved" || approvalStatus === "rejected") {
      throw new DcosError(
        "CONFLICT",
        `Decision already has final verdict ${approvalStatus}; requested ${requestedStatus}`,
      );
    }
    const plan = {
      decisionId: decision.id,
      requestedStatus,
      rationale: input.rationale,
      confirmer: input.confirmer,
      idempotencyKey: input.idempotencyKey,
    };
    if (!input.confirm) {
      return {
        preview: true,
        executable: false,
        changed: false,
        idempotent: false,
        reason: "Human decision approval uses the operator-only court-board decision-approval endpoint; this MCP API-key client has no approval authority.",
        plan,
      };
    }
    throw new DcosError(
      "APPROVAL_ROUTE_UNAVAILABLE",
        "MCP API-key clients cannot write human approval; use the operator-only decision-approval endpoint. Approval was not written.",
      undefined,
      plan,
    );
  }

  async createExecutionTask(input: CreateExecutionTaskInput) {
    const items = await this.api.listBoardItems();
    const decision = items.find((item) => item.id === input.decisionId && isDecision(item));
    if (!decision) throw new DcosError("NOT_FOUND", `Decision not found: ${input.decisionId}`);
    if (getApprovalStatus(decision) !== "approved") {
      throw new DcosError(
        "PRECONDITION_FAILED",
        "Execution tasks require a current approved decision with operator evidence or existing structured review evidence",
      );
    }
    const taskId = `TASK-${input.idempotencyKey}`;
    const timestamp = this.now().toISOString();
    const body = formatExecutionTaskBody(input);
    const candidate: CourtBoardItem = {
      id: taskId,
      threadId: `THREAD-${taskId}`,
      fromOfficialId: input.fromOfficialId,
      toOfficialId: input.toOfficialId,
      type: "task",
      project: decision.project,
      projectId: decision.projectId,
      status: "open",
      title: input.title,
      body,
      linkedTaskId: decision.id,
      nextAction: "等待受控派工与执行",
      createdAt: timestamp,
      updatedAt: timestamp,
      comments: [],
    };
    const existing = items.find((item) => item.id === taskId);
    if (existing) {
      if (existing.type !== "task" || !sameItemIdentity(existing, candidate) || existing.linkedTaskId !== decision.id) {
        throw new DcosError("CONFLICT", `Idempotency key is already used by a different record: ${input.idempotencyKey}`);
      }
      return { preview: false, created: false, idempotent: true, taskId, item: existing };
    }
    if (!input.confirm) {
      return { preview: true, created: false, idempotent: false, taskId, proposedItem: candidate };
    }
    const created = await this.api.createBoardItem(candidate);
    return { preview: false, created: true, idempotent: false, taskId, item: created };
  }

  private async findDecision(decisionId: string) {
    const decision = (await this.api.listBoardItems()).find((item) => item.id === decisionId && isDecision(item));
    if (!decision) throw new DcosError("NOT_FOUND", `Decision not found: ${decisionId}`);
    return decision;
  }
}

function isDecision(item: CourtBoardItem): item is CourtBoardItem & { type: "review" | "question" | "escalation" } {
  return DECISION_TYPES.has(item.type);
}

function getApprovalStatus(item: CourtBoardItem): ApprovalStatus {
  if (item.decisionApproval !== undefined) {
    const record = item.decisionApproval;
    const content = JSON.stringify([
      "dcos.decision.proposal.v1", item.id, item.threadId, item.projectId, item.project ?? null,
      item.type, item.title, item.body, item.fromOfficialId, item.toOfficialId,
    ]);
    const digest = createHash("sha256").update(content, "utf8").digest("hex");
    if (!record || (item.type !== "question" && item.type !== "escalation") || item.status !== "done" ||
        record.schemaVersion !== 1 || record.authority !== "authenticated_operator" ||
        typeof record.rationale !== "string" || !record.rationale.trim() ||
        typeof record.idempotencyKey !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(record.idempotencyKey) ||
        !Number.isFinite(Date.parse(record.sourceUpdatedAt)) || !Number.isFinite(Date.parse(record.decidedAt)) ||
        record.decidedAt !== item.updatedAt || record.proposalDigest !== digest ||
        (record.verdict !== "approved" && record.verdict !== "rejected")) return "pending";
    return record.verdict;
  }
  const verdict = [...(item.comments ?? [])].reverse().find((comment) => comment.type === "审核")?.verdict;
  if (verdict === "通过" && item.status === "done") return "approved";
  if (verdict === "打回") return "rejected";
  if (verdict === "升级") return "escalated";
  return "pending";
}

function toDecisionSummary(item: CourtBoardItem & { type: "review" | "question" | "escalation" }): DecisionSummary {
  return {
    id: item.id,
    projectId: item.projectId,
    project: item.project,
    type: item.type,
    status: item.status,
    approvalStatus: getApprovalStatus(item),
    title: item.title,
    body: item.body,
    fromOfficialId: item.fromOfficialId,
    toOfficialId: item.toOfficialId,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    comments: item.comments ?? [],
    ...(item.decisionApproval ? { decisionApproval: item.decisionApproval } : {}),
  };
}

function toItemSummary(item: CourtBoardItem) {
  return {
    id: item.id,
    type: item.type,
    status: item.status,
    title: item.title,
    fromOfficialId: item.fromOfficialId,
    toOfficialId: item.toOfficialId,
    linkedTaskId: item.linkedTaskId,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function toAuditEvents(item: CourtBoardItem): Array<{ event: AuditEvent; sequence: number }> {
  const events: Array<{ event: AuditEvent; sequence: number }> = [
    {
      sequence: 0,
      event: {
        eventId: `${item.id}:created`,
        itemId: item.id,
        projectId: item.projectId,
        occurredAt: item.createdAt,
        eventType: "created",
        actor: item.fromOfficialId,
        summary: `Created ${item.type}: ${item.title}`,
        evidenceKind: "system_record",
      },
    },
  ];
  for (const [index, comment] of (item.comments ?? []).entries()) {
    events.push({
      sequence: index + 1,
      event: {
        eventId: `${item.id}:comment:${index}`,
        itemId: item.id,
        projectId: item.projectId,
        occurredAt: comment.ts,
        eventType: "comment",
        actor: comment.role,
        summary: comment.body,
        evidenceKind: "system_record",
        commentType: comment.type,
        verdict: comment.verdict,
      },
    });
  }
  events.push({
    sequence: (item.comments?.length ?? 0) + 1,
    event: {
      eventId: `${item.id}:updated`,
      itemId: item.id,
      projectId: item.projectId,
      occurredAt: item.updatedAt,
      eventType: "updated",
      actor: "DCOS",
      summary: `Record status: ${item.status}`,
      evidenceKind: "system_record",
    },
  });
  if (item.decisionApproval) {
    events.push({
      sequence: (item.comments?.length ?? 0) + 2,
      event: {
        eventId: `${item.id}:decision-approval`, itemId: item.id, projectId: item.projectId,
        occurredAt: item.decisionApproval.decidedAt, eventType: "decision_approval",
        actor: "authenticated_operator", summary: `${item.decisionApproval.verdict}: ${item.decisionApproval.rationale}`,
        evidenceKind: "system_record",
      },
    });
  }
  return events;
}

function formatExecutionTaskBody(input: CreateExecutionTaskInput) {
  const criteria = input.acceptanceCriteria.map((value) => `- ${value}`).join("\n");
  const dependencies = input.dependencies.length > 0
    ? input.dependencies.map((value) => `- ${value}`).join("\n")
    : "- none";
  return [
    input.body,
    "",
    `Approved decision: ${input.decisionId}`,
    "Acceptance criteria:",
    criteria,
    "Dependencies:",
    dependencies,
    `Idempotency key: ${input.idempotencyKey}`,
  ].join("\n");
}

function sameItemIdentity(left: CourtBoardItem, right: CourtBoardItem) {
  return left.projectId === right.projectId &&
    left.type === right.type &&
    left.title === right.title &&
    left.body === right.body &&
    left.fromOfficialId === right.fromOfficialId &&
    left.toOfficialId === right.toOfficialId;
}

function compareDecisions(left: DecisionSummary, right: DecisionSummary) {
  const byTime = timestampValue(right.updatedAt) - timestampValue(left.updatedAt);
  return byTime !== 0 ? byTime : compareText(left.id, right.id);
}

function compareItems(left: ReturnType<typeof toItemSummary>, right: ReturnType<typeof toItemSummary>) {
  const byTime = timestampValue(right.updatedAt) - timestampValue(left.updatedAt);
  return byTime !== 0 ? byTime : compareText(left.id, right.id);
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function timestampValue(value: string) {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed;
}

function latestTimestamp(values: string[]) {
  return [...values].sort((left, right) => timestampValue(right) - timestampValue(left))[0] ?? "";
}
