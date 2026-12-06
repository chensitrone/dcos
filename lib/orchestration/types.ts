/**
 * DCOS-EXECUTION-ORCHESTRATION-1 Task-level 编排类型。
 * Task truth ≠ Attempt truth ≠ Execution outcome;Execution history is immutable,
 * Task orchestration may move forward through governed transitions。
 */

export const ORCHESTRATION_STORE_VERSION = 1
export const ORCHESTRATION_POLICY_VERSION = "v1"

export type AttemptStatus = "pending" | "in_progress" | "blocked" | "review_pending"
export type AttemptOutcome = "succeeded" | "failed" | "canceled"

/**
 * 一次 Task 级执行 attempt 的不可变历史(Attempt 一旦结束,禁止改写)。
 * Attempt 自身没有 done authority / verdict / approval。
 */
export type TaskExecutionAttempt = {
  version: 1
  attemptId: string
  attemptNumber: number
  taskId: string
  executionId: string
  runtimeId: string
  /** 仅血缘(lineage):Attempt N>1 指向上一 attempt 的 executionId。 */
  parentExecutionId?: string
  planId: string
  fallbackPlanId?: string
  status: AttemptStatus
  outcome?: AttemptOutcome
  createdAt: string
  updatedAt: string
}

export type TaskOrchestrationState =
  | "idle"
  | "executing"
  | "blocked"
  | "awaiting_review"
  | "fallback_exhausted"

/**
 * Task 级状态账本(与 court_board 状态机同构子集,但独立持久化——Board 治理登记 DEFERRED)。
 * 迁移合法性复用 lib/court-board-state 的 validateTransition。
 */
export type TaskLedgerStatus = "open" | "in_progress" | "blocked" | "review_pending" | "done"

export type TaskExecutionOrchestration = {
  version: 1
  taskId: string
  taskStatus: TaskLedgerStatus
  state: TaskOrchestrationState
  currentAttemptNumber: number
  currentExecutionId?: string
  /** fallback_exhausted 的明确理由(max_attempts_reached / no_eligible_runtime / ineligible_failure_class / fallback_disabled)。 */
  exhaustedReason?: string
  updatedAt: string
}

/** 二阶段 durable orchestration 记录(prepared → applied),与 callback durable 记录独立 namespace。 */
export type DurableOrchestrationRecord = {
  version: 1
  orchestrationKey: string
  taskId: string
  planId: string
  fromExecutionId: string
  toExecutionId: string
  fromAttemptNumber: number
  toAttemptNumber: number
  fallbackPlanId: string
  runtimeId: string
  requirementsDigest: string
  state: "prepared" | "applied"
  createdAt: string
  appliedAt?: string
}

export type OrchestrationAuditKind =
  | "attempt_recorded"
  | "attempt_outcome"
  | "task_status"
  | "orchestration_prepared"
  | "orchestration_applied"
  | "orchestration_rejected"
  | "recovered"
  | "orphan"

/** Task 状态与编排审计:只记录控制面事实,不记录 prompt/reasoning/hidden state。 */
export type OrchestrationAuditEvent = {
  version: 1
  seq: number
  taskId: string
  kind: OrchestrationAuditKind
  fromStatus?: TaskLedgerStatus
  toStatus?: TaskLedgerStatus
  reason?: string
  orchestrationKey?: string
  fromExecutionId?: string
  toExecutionId?: string
  fallbackPlanId?: string
  attemptNumber?: number
  executionId?: string
  timestamp: string
}

/** 编排意图:一次受控 reopen + Attempt 创建的一致性边界内容。 */
export type OrchestrationIntent = {
  orchestrationKey: string
  taskId: string
  planId: string
  fromExecutionId: string
  toExecutionId: string
  fromAttemptNumber: number
  toAttemptNumber: number
  runtimeId: string
  parentExecutionId: string
  fallbackPlanId: string
  requirementsDigest: string
  reopen: { fromStatus: "blocked"; toStatus: "in_progress"; reason: "governed_fallback" }
}

export type OrchestrationRejectReason =
  | "task_not_blocked"
  | "task_review_pending"
  | "task_done"
  | "stale_plan"
  | "unknown_failure"
  | "no_eligible_runtime"
  | "max_attempts_reached"
  | "fallback_disabled"
  | "fallback_exhausted"
  | "orchestration_already_applied"
  | "attempt_exists"
  | "execution_in_use"
  | "lineage_cycle"
  | "hard_constraint_not_met"

export type OrchestrationDecision =
  | { kind: "orchestrate"; intent: OrchestrationIntent }
  | { kind: "resume"; intent: OrchestrationIntent }
  | { kind: "no_orchestration"; reason: OrchestrationRejectReason; detail?: string }

/** 崩溃注入点(仅测试;生产路径不注入)。 */
export type OrchestrationCrashPoint =
  | "after_prepare"
  | "before_attempt"
  | "after_attempt"
  | "before_reopen"
  | "after_reopen"
  | "before_apply"

export class OrchestrationError extends Error {
  constructor(message: string, readonly code = "orchestration-error") {
    super(message)
    this.name = "OrchestrationError"
  }
}

/** 测试注入崩溃信号:抛出让 orchestrateFallback 停在指定窗口。 */
export class OrchestrationCrashError extends Error {
  constructor(readonly point: OrchestrationCrashPoint) {
    super("injected orchestration crash at " + point)
    this.name = "OrchestrationCrashError"
  }
}
