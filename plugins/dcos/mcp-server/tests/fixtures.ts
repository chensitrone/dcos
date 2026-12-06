import type {
  CourtBoardComment,
  CourtBoardItem,
  DcosApi,
  SubmitCommentInput,
  SubmitCommentResult,
} from "../src/types.js";

export const approvedDecision: CourtBoardItem = {
  id: "DECISION-APPROVED-1",
  threadId: "THREAD-DECISION-APPROVED-1",
  fromOfficialId: "secretariat",
  toOfficialId: "all",
  type: "question",
  project: "DCOS",
  projectId: "digital-court-os",
  status: "done",
  title: "批准的演示决策",
  body: "已有结构化审核通过记录。",
  createdAt: "2026-08-01T09:00:00+08:00",
  updatedAt: "2026-08-01T10:00:00+08:00",
  comments: [
    {
      ts: "2026-08-01T09:30:00+08:00",
      role: "御史台",
      type: "审核",
      body: "审核通过。",
      verdict: "通过",
    },
  ],
};

export const pendingDecision: CourtBoardItem = {
  id: "DECISION-PENDING-1",
  threadId: "THREAD-DECISION-PENDING-1",
  fromOfficialId: "secretariat",
  toOfficialId: "all",
  type: "escalation",
  project: "DCOS",
  projectId: "digital-court-os",
  status: "review_pending",
  title: "待审批的演示决策",
  body: "尚无结构化审核结论。",
  createdAt: "2026-08-02T09:00:00+08:00",
  updatedAt: "2026-08-02T09:20:00+08:00",
  comments: [
    {
      ts: "2026-08-02T09:10:00+08:00",
      role: "御史台",
      type: "提醒",
      body: "需要补充回滚条件。",
    },
  ],
};

export const existingTask: CourtBoardItem = {
  id: "TASK-EXISTING-1",
  threadId: "THREAD-TASK-EXISTING-1",
  fromOfficialId: "secretariat",
  toOfficialId: "works",
  type: "task",
  project: "DCOS",
  projectId: "digital-court-os",
  status: "in_progress",
  title: "已有任务",
  body: "用于项目聚合测试。",
  createdAt: "2026-08-01T08:00:00+08:00",
  updatedAt: "2026-08-03T08:00:00+08:00",
  comments: [],
};

export class FakeDcosApi implements DcosApi {
  readonly createdItems: CourtBoardItem[] = [];
  readonly submittedComments: SubmitCommentInput[] = [];

  constructor(public items: CourtBoardItem[] = [approvedDecision, pendingDecision, existingTask]) {}

  async listBoardItems(): Promise<CourtBoardItem[]> {
    return structuredClone(this.items);
  }

  async createBoardItem(item: CourtBoardItem): Promise<CourtBoardItem> {
    this.createdItems.push(structuredClone(item));
    this.items = [...this.items, structuredClone(item)];
    return structuredClone(item);
  }

  async submitComment(input: SubmitCommentInput): Promise<SubmitCommentResult> {
    this.submittedComments.push(structuredClone(input));
    const item = this.items.find((candidate) => candidate.id === input.taskId);
    if (!item) throw new Error("fixture item missing");

    const comment: CourtBoardComment = {
      ts: "2026-08-04T08:00:00+08:00",
      role: input.role,
      type: input.type,
      body: input.body,
    };
    if (!input.dryRun) item.comments = [...(item.comments ?? []), comment];
    return { dryRun: input.dryRun, wroteCourtBoard: !input.dryRun, comment };
  }
}
