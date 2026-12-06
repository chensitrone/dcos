import type { CourtBoardStatus, TaskStatus } from "@/lib/types"

export const DASHI_TASK_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "canceled",
] as const

export type DashiTaskStatus = (typeof DASHI_TASK_STATUSES)[number]

export type DashiInboundStatusPlan = Readonly<{
  accepted: boolean
  requestedTaskStatus: TaskStatus | null
  requestedCourtBoardStatus: CourtBoardStatus | null
  reason: string
}>

const INBOUND_STATUS_PLANS: Record<DashiTaskStatus, DashiInboundStatusPlan> = {
  backlog: {
    accepted: true,
    requestedTaskStatus: "待分配",
    requestedCourtBoardStatus: null,
    reason: "积压事项只进入任务入口，不创建执行工单。",
  },
  todo: {
    accepted: true,
    requestedTaskStatus: "待执行",
    requestedCourtBoardStatus: "open",
    reason: "已成熟的待办可以请求进入 DCOS 待执行队列。",
  },
  in_progress: {
    accepted: true,
    requestedTaskStatus: "执行中",
    requestedCourtBoardStatus: "in_progress",
    reason: "执行请求仍须经过 DCOS 现有状态机校验。",
  },
  in_review: {
    accepted: true,
    requestedTaskStatus: "待审核",
    requestedCourtBoardStatus: "review_pending",
    reason: "交付请求只能进入待审核，不能直接完成。",
  },
  blocked: {
    accepted: true,
    requestedTaskStatus: null,
    requestedCourtBoardStatus: "blocked",
    reason: "Task 暂无阻塞态，由议事厅记录阻塞与恢复路径。",
  },
  done: {
    accepted: false,
    requestedTaskStatus: null,
    requestedCourtBoardStatus: null,
    reason: "外部 done 无完成权；只能由 DCOS 审核通过后向 dashi 镜像。",
  },
  canceled: {
    accepted: false,
    requestedTaskStatus: null,
    requestedCourtBoardStatus: null,
    reason: "取消与 DCOS 驳回/归档语义不同，需要人工裁决。",
  },
}

const TASK_STATUS_TO_DASHI: Record<TaskStatus, DashiTaskStatus | null> = {
  待分配: "backlog",
  待执行: "todo",
  执行中: "in_progress",
  待审核: "in_review",
  已完成: "done",
  已驳回: null,
  已归档: null,
}

const COURT_BOARD_STATUS_TO_DASHI: Record<CourtBoardStatus, DashiTaskStatus> = {
  open: "todo",
  in_progress: "in_progress",
  review_pending: "in_review",
  blocked: "blocked",
  needs_human: "in_review",
  done: "done",
}

export function isDashiTaskStatus(value: unknown): value is DashiTaskStatus {
  return typeof value === "string" && DASHI_TASK_STATUSES.includes(value as DashiTaskStatus)
}

export function planDashiInboundStatus(status: DashiTaskStatus): DashiInboundStatusPlan {
  return INBOUND_STATUS_PLANS[status]
}

/**
 * DCOS 是唯一权威。存在议事厅状态时优先镜像议事厅；否则退回任务状态。
 * 无精确语义映射时返回 null，调用方应保留外部状态并追加说明，而不是猜测。
 */
export function mirrorDcosStatusToDashi(
  taskStatus: TaskStatus,
  courtBoardStatus?: CourtBoardStatus,
): DashiTaskStatus | null {
  return courtBoardStatus
    ? COURT_BOARD_STATUS_TO_DASHI[courtBoardStatus]
    : TASK_STATUS_TO_DASHI[taskStatus]
}
