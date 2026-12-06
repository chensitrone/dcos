export type CourtBoardItemType = "task" | "result" | "review" | "question" | "escalation";
export type CourtBoardStatus = "open" | "in_progress" | "review_pending" | "done" | "needs_human" | "blocked";
export type CourtBoardProject = "BeanLink" | "DCOS" | "BeanRecruit" | "Career";
export type CourtBoardCommentType = "汇报" | "建议" | "提醒" | "审核";

export type CourtBoardComment = {
  ts: string;
  role: string;
  type: CourtBoardCommentType;
  body: string;
  verdict?: "通过" | "打回" | "升级";
};

export type CourtBoardItem = {
  id: string;
  threadId: string;
  fromOfficialId: string;
  toOfficialId: string;
  type: CourtBoardItemType;
  project?: CourtBoardProject;
  projectId: string;
  status: CourtBoardStatus;
  title: string;
  body: string;
  linkedTaskId?: string;
  nextAction?: string;
  createdAt: string;
  updatedAt: string;
  comments?: CourtBoardComment[];
  decisionApproval?: {
    schemaVersion: 1;
    verdict: "approved" | "rejected";
    authority: "authenticated_operator";
    decidedAt: string;
    sourceUpdatedAt: string;
    proposalDigest: string;
    rationale: string;
    idempotencyKey: string;
  };
};

export type SubmitCommentInput = {
  taskId: string;
  role: string;
  type: "汇报" | "建议" | "提醒";
  body: string;
  dryRun: boolean;
};

export type SubmitCommentResult = {
  dryRun: boolean;
  wroteCourtBoard: boolean;
  comment: CourtBoardComment;
};

export interface DcosApi {
  listBoardItems(): Promise<CourtBoardItem[]>;
  createBoardItem(item: CourtBoardItem): Promise<CourtBoardItem>;
  submitComment(input: SubmitCommentInput): Promise<SubmitCommentResult>;
}

export type DcosErrorCode =
  | "INVALID_ARGUMENT"
  | "INVALID_CONFIGURATION"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PRECONDITION_FAILED"
  | "PERMISSION_DENIED"
  | "APPROVAL_ROUTE_UNAVAILABLE"
  | "UPSTREAM_ERROR"
  | "INTERNAL_ERROR";

export class DcosError extends Error {
  constructor(
    public readonly code: DcosErrorCode,
    message: string,
    public readonly status?: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DcosError";
  }
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "escalated";
export type DecisionStatusFilter = ApprovalStatus | "all";

export type DecisionSummary = {
  id: string;
  projectId: string;
  project?: CourtBoardProject;
  type: "review" | "question" | "escalation";
  status: CourtBoardStatus;
  approvalStatus: ApprovalStatus;
  title: string;
  body: string;
  fromOfficialId: string;
  toOfficialId: string;
  createdAt: string;
  updatedAt: string;
  comments: CourtBoardComment[];
  decisionApproval?: CourtBoardItem["decisionApproval"];
};

export type ProjectSummary = {
  projectId: string;
  project?: CourtBoardProject;
  itemCount: number;
  decisionCount: number;
  openTaskCount: number;
  updatedAt: string;
};

export type AuditEvent = {
  eventId: string;
  itemId: string;
  projectId: string;
  occurredAt: string;
  eventType: "created" | "comment" | "updated" | "decision_approval";
  actor: string;
  summary: string;
  evidenceKind: "system_record";
  commentType?: CourtBoardCommentType;
  verdict?: "通过" | "打回" | "升级";
};

export type CreateDecisionInput = {
  projectId: string;
  title: string;
  body: string;
  fromOfficialId: string;
  toOfficialId: string;
  decisionType: "question" | "escalation";
  idempotencyKey: string;
  confirm: boolean;
};

export type SubmitRoleOpinionInput = {
  decisionId: string;
  role: string;
  stance: "support" | "oppose" | "risk" | "missing_information";
  opinion: string;
  idempotencyKey: string;
  confirm: boolean;
};

export type ApproveDecisionInput = {
  decisionId: string;
  verdict: "approve" | "reject";
  rationale: string;
  confirmer: string;
  idempotencyKey: string;
  confirm: boolean;
};

export type CreateExecutionTaskInput = {
  decisionId: string;
  title: string;
  body: string;
  fromOfficialId: string;
  toOfficialId: string;
  acceptanceCriteria: string[];
  dependencies: string[];
  idempotencyKey: string;
  confirm: boolean;
};
