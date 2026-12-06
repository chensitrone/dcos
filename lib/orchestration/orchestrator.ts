/**
 * Task-level 执行编排核心(DCOS-EXECUTION-ORCHESTRATION-1)。
 * 职责:持久化 Attempt lineage、在一致性边界内创建 Execution B 并合法推进 Task 状态、
 * 崩溃恢复、重复防护。Router 负责选执行者,Fallback Planner 负责是否允许下一 Attempt,
 * Orchestration 负责记录并推进 lineage,Result Policy 负责结果→治理映射,Review/Verdict 负责完成权。
 *
 * 原则:Execution history is immutable;Task orchestration may move forward。
 * Reopen 是受控治理迁移(governed_fallback),不是从 blocked 逃逸的通道。
 */
import { createHash, randomUUID } from "node:crypto"
import { validateTransition } from "@/lib/court-board-state"
import { isEligible } from "@/lib/execution-router/eligibility"
import { isFallbackEligibleFailure } from "@/lib/execution-router/fallback-policy"
import { DEFAULT_FALLBACK_POLICY, type FallbackPlan, type FallbackPolicy } from "@/lib/execution-router/fallback-types"
import type { ExecutionRequirements, ExecutionResult, RuntimeDescriptor } from "@/lib/execution-router/types"
import { OrchestrationStore } from "@/lib/orchestration/store"
import {
  type AttemptOutcome,
  type AttemptStatus,
  type DurableOrchestrationRecord,
  type OrchestrationCrashPoint,
  type OrchestrationDecision,
  type OrchestrationIntent,
  type OrchestrationRejectReason,
  OrchestrationError,
  type TaskExecutionAttempt,
  type TaskExecutionOrchestration,
  type TaskLedgerStatus,
} from "@/lib/orchestration/types"

/**
 * 稳定编排 identity(幂等依据):taskId + parentExecutionId + fallbackPlanId + nextAttemptNumber。
 * 不用随机 UUID 判断重复。
 */
export function orchestrationKey(input: { taskId: string; parentExecutionId: string; fallbackPlanId: string; nextAttemptNumber: number }): string {
  const canonical = [input.taskId, input.parentExecutionId, input.fallbackPlanId, String(input.nextAttemptNumber)].join("|")
  return createHash("sha256").update(canonical).digest("hex")
}

export type EvaluateOrchestrationInput = {
  taskId: string
  taskOrchestration: TaskExecutionOrchestration | null
  attempts: TaskExecutionAttempt[]
  fallbackPlan: FallbackPlan
  failedExecution: ExecutionResult
  runtimes: RuntimeDescriptor[]
  requirements: ExecutionRequirements
  policy?: FallbackPolicy
  orchestrationRecords: DurableOrchestrationRecord[]
  issueExecutionId: (input: { taskId: string; runtimeId: string; attemptNumber: number }) => string
}

/**
 * 纯评估:决定是否/如何编排下一 Attempt。无 IO、deterministic(除 issueExecutionId 产出新身份)。
 * 只有「合法受控 fallback orchestration」才允许 blocked → in_progress。
 */
export function evaluateOrchestration(input: EvaluateOrchestrationInput): OrchestrationDecision {
  const policy = input.policy ?? DEFAULT_FALLBACK_POLICY
  const task = input.taskOrchestration
  const taskStatus = task?.taskStatus

  if (input.fallbackPlan.kind === "fallback_exhausted") {
    return { kind: "no_orchestration", reason: "fallback_exhausted", detail: "exhaustedReason=" + input.fallbackPlan.exhaustedReason }
  }
  const plan = input.fallbackPlan

  // Task 状态门(先于 key 检查):done / review_pending 永不接受旧 fallback
  if (taskStatus === "done") return { kind: "no_orchestration", reason: "task_done" }
  if (taskStatus === "review_pending") return { kind: "no_orchestration", reason: "task_review_pending" }

  const toAttemptNumber = plan.nextAttempt.attemptNumber
  const parentExecutionId = plan.nextAttempt.parentExecutionId
  // orchestration key 幂等(§11/§12/§14):同一 fallback plan 重放,先于 task 状态判定命中
  const key = orchestrationKey({
    taskId: input.taskId,
    parentExecutionId,
    fallbackPlanId: plan.fallbackId,
    nextAttemptNumber: toAttemptNumber,
  })
  const existing = input.orchestrationRecords.find((r) => r.orchestrationKey === key)
  if (existing) {
    if (existing.state === "applied") return { kind: "no_orchestration", reason: "orchestration_already_applied" }
    // prepared:仅当 task 仍 blocked 才 resume,否则 stale(不重复创建)
    if (taskStatus !== "blocked" || !task) {
      return { kind: "no_orchestration", reason: "task_not_blocked", detail: "prepared record 存在但 task 已前进" }
    }
    return { kind: "resume", intent: intentFromRecord(existing) }
  }

  // Task 状态门:非 blocked 一律不接受新编排
  if (taskStatus !== "blocked" || !task) {
    return { kind: "no_orchestration", reason: "task_not_blocked", detail: "taskStatus=" + String(taskStatus) }
  }

  // lineage 一致:fallback plan 必须绑定当前失败执行(§13 orchestration_stale 防呆)
  const lastAttempt = input.attempts[input.attempts.length - 1]
  if (!lastAttempt) return { kind: "no_orchestration", reason: "stale_plan", detail: "无已记录 attempt" }
  if (input.failedExecution.executionId !== lastAttempt.executionId) {
    return { kind: "no_orchestration", reason: "stale_plan", detail: "failedExecution 与当前 attempt 不一致" }
  }
  if (plan.failedExecutionId !== lastAttempt.executionId) {
    return { kind: "no_orchestration", reason: "stale_plan", detail: "failedExecutionId 与当前 attempt 不一致" }
  }
  if (task.currentExecutionId !== undefined && task.currentExecutionId !== lastAttempt.executionId) {
    return { kind: "no_orchestration", reason: "stale_plan", detail: "task currentExecutionId 已前进" }
  }

  // failure class 必须 allowlisted(纵深防御;planFallback 已保证)
  if (!isFallbackEligibleFailure(plan.failureClass, policy)) {
    return { kind: "no_orchestration", reason: "unknown_failure", detail: plan.failureClass }
  }

  // next runtime 硬约束重验证(§24:不换第三个 runtime;失效即拒绝,由调用方重新 plan)
  const runtime = input.runtimes.find((r) => r.id === plan.nextAttempt.runtimeId)
  if (!runtime) return { kind: "no_orchestration", reason: "hard_constraint_not_met", detail: "next runtime 不存在" }
  const eligibility = isEligible(runtime, input.requirements)
  if (!eligibility.eligible) {
    return { kind: "no_orchestration", reason: "hard_constraint_not_met", detail: "reason=" + eligibility.rejection.reason }
  }

  if (toAttemptNumber !== input.attempts.length + 1) {
    return { kind: "no_orchestration", reason: "stale_plan", detail: "attemptNumber 不连续" }
  }
  if (toAttemptNumber > policy.maxAttempts) return { kind: "no_orchestration", reason: "max_attempts_reached" }
  if (input.attempts.some((a) => a.attemptNumber === toAttemptNumber)) return { kind: "no_orchestration", reason: "attempt_exists" }

  // lineage cycle guard(§48):parent 必须在已存在 lineage 中,且 ≠ 自身
  if (!input.attempts.some((a) => a.executionId === parentExecutionId)) {
    return { kind: "no_orchestration", reason: "lineage_cycle", detail: "parent 不在 lineage 中" }
  }

  // 新编排:orchestration 层签发真实 execution identity(§25;plan.nextAttempt.executionId 仅是计划产物)
  const toExecutionId = input.issueExecutionId({
    taskId: input.taskId,
    runtimeId: plan.nextAttempt.runtimeId,
    attemptNumber: toAttemptNumber,
  })
  const intent: OrchestrationIntent = {
    orchestrationKey: key,
    taskId: input.taskId,
    planId: plan.originalPlanId,
    fromExecutionId: plan.failedExecutionId,
    toExecutionId,
    fromAttemptNumber: plan.attemptCount,
    toAttemptNumber,
    runtimeId: plan.nextAttempt.runtimeId,
    parentExecutionId,
    fallbackPlanId: plan.fallbackId,
    requirementsDigest: plan.requirementsDigest,
    reopen: { fromStatus: "blocked", toStatus: "in_progress", reason: "governed_fallback" },
  }
  return { kind: "orchestrate", intent }
}

function intentFromRecord(record: DurableOrchestrationRecord): OrchestrationIntent {
  return {
    orchestrationKey: record.orchestrationKey,
    taskId: record.taskId,
    planId: record.planId,
    fromExecutionId: record.fromExecutionId,
    toExecutionId: record.toExecutionId,
    fromAttemptNumber: record.fromAttemptNumber,
    toAttemptNumber: record.toAttemptNumber,
    runtimeId: record.runtimeId,
    parentExecutionId: record.fromExecutionId,
    fallbackPlanId: record.fallbackPlanId,
    requirementsDigest: record.requirementsDigest,
    reopen: { fromStatus: "blocked", toStatus: "in_progress", reason: "governed_fallback" },
  }
}

export type OrchestrateResult =
  | { kind: "orchestrated" | "resumed"; attempt: TaskExecutionAttempt; orchestration: TaskExecutionOrchestration }
  | {
      kind: "no_orchestration"
      reason: OrchestrationRejectReason
      detail?: string
      orchestration: TaskExecutionOrchestration | null
      exhaustedReason?: string
    }


function defaultIssueExecutionId(input: { taskId: string; runtimeId: string; attemptNumber: number }): string {
  return "exec-" + input.taskId + "-" + input.attemptNumber + "-" + randomUUID()
}

/** 初始化 Task 编排账本(幂等;已存在则不覆盖)。 */
export async function initTaskOrchestration(
  store: OrchestrationStore,
  taskId: string,
  taskStatus: TaskLedgerStatus,
  now?: () => Date,
): Promise<TaskExecutionOrchestration> {
  const existing = await store.loadTaskOrchestration(taskId)
  if (existing) return existing
  const ts = (now ?? (() => new Date()))().toISOString()
  const value: TaskExecutionOrchestration = {
    version: 1,
    taskId,
    taskStatus,
    state: taskStatus === "blocked" ? "blocked" : taskStatus === "review_pending" ? "awaiting_review" : taskStatus === "in_progress" ? "executing" : "idle",
    currentAttemptNumber: 0,
    updatedAt: ts,
  }
  await store.saveTaskOrchestration(value)
  return value
}

/** 记录一次 attempt(幂等;attemptNumber 唯一 / executionId 全局唯一)。 */
export async function recordAttempt(
  store: OrchestrationStore,
  attempt: TaskExecutionAttempt,
): Promise<{ created: true; attempt: TaskExecutionAttempt } | { created: false; reason: "duplicate_attempt" | "execution_in_use" }> {
  const result = await store.createAttempt(attempt)
  if (!result.created) return result
  await store.appendAudit({
    version: 1,
    seq: await store.nextAuditSeq(attempt.taskId),
    taskId: attempt.taskId,
    kind: "attempt_recorded",
    attemptNumber: attempt.attemptNumber,
    executionId: attempt.executionId,
    timestamp: attempt.createdAt,
  })
  return { created: true, attempt }
}

/**
 * 应用 execution outcome 到 attempt + Task 账本(幂等)。
 * failed/canceled → attempt blocked + Task blocked;
 * succeeded → attempt review_pending + Task review_pending;
 * Task 永不 done;Attempt 一旦终态不可改写(immutable history)。
 */
export async function applyExecutionOutcome(input: {
  store: OrchestrationStore
  taskId: string
  executionId: string
  outcome: AttemptOutcome
  now?: () => Date
}): Promise<{
  applied: boolean
  reason?: "attempt_not_found" | "already_finalized" | "immutable_history" | "no_task_transition"
  attempt?: TaskExecutionAttempt
  orchestration?: TaskExecutionOrchestration | null
}> {
  const { store, taskId, executionId, outcome } = input
  const ts = (input.now ?? (() => new Date()))().toISOString()
  const attempts = await store.listAttempts(taskId)
  const attempt = attempts.find((a) => a.executionId === executionId)
  if (!attempt) return { applied: false, reason: "attempt_not_found" }

  // 终态不可变:同一 outcome 重放 no-op;不同 outcome 拒绝改写
  if (attempt.status === "blocked" || attempt.status === "review_pending") {
    if (attempt.outcome === outcome) return { applied: false, reason: "already_finalized", attempt }
    return { applied: false, reason: "immutable_history", attempt }
  }

  const targetStatus = outcome === "succeeded" ? "review_pending" : "blocked"
  const updatedAttempt: TaskExecutionAttempt = { ...attempt, status: targetStatus, outcome, updatedAt: ts }
  await store.saveAttempt(updatedAttempt)
  await store.appendAudit({
    version: 1,
    seq: await store.nextAuditSeq(taskId),
    taskId,
    kind: "attempt_outcome",
    attemptNumber: attempt.attemptNumber,
    executionId,
    reason: outcome,
    timestamp: ts,
  })

  // Task 账本:in_progress → blocked / review_pending(合法迁移;重复 ingestion 不重复 effect)
  const task = await store.loadTaskOrchestration(taskId)
  if (task && task.taskStatus === "in_progress") {
    const target: TaskLedgerStatus = outcome === "succeeded" ? "review_pending" : "blocked"
    const transitionError = validateTransition(task.taskStatus, target, [])
    if (transitionError) {
      return { applied: true, reason: "no_task_transition", attempt: updatedAttempt, orchestration: task }
    }
    const updated: TaskExecutionOrchestration = {
      ...task,
      taskStatus: target,
      state: target === "review_pending" ? "awaiting_review" : "blocked",
      currentAttemptNumber: attempt.attemptNumber,
      currentExecutionId: executionId,
      updatedAt: ts,
    }
    await store.saveTaskOrchestration(updated)
    await store.appendAudit({
      version: 1,
      seq: await store.nextAuditSeq(taskId),
      taskId,
      kind: "task_status",
      fromStatus: "in_progress",
      toStatus: target,
      reason: "execution_outcome",
      executionId,
      timestamp: ts,
    })
    return { applied: true, attempt: updatedAttempt, orchestration: updated }
  }
  return { applied: true, attempt: updatedAttempt, orchestration: task }
}

/**
 * 不确定执行结果(DISPATCH-DURABILITY-1):attempt 置 blocked(outcome 保持 undefined,诚实未知),
 * Task in_progress → blocked(reason=execution_outcome_uncertain,manual_reconciliation_required)。
 * 幂等;绝不 review_pending / done;不自动 reopen。
 */
export async function markExecutionUncertain(input: {
  store: OrchestrationStore
  taskId: string
  executionId: string
  now?: () => Date
}): Promise<{ applied: boolean; reason?: string }> {
  const { store, taskId, executionId } = input
  const ts = (input.now ?? (() => new Date()))().toISOString()
  const attempts = await store.listAttempts(taskId)
  const attempt = attempts.find((a) => a.executionId === executionId)
  if (!attempt) return { applied: false, reason: "attempt_not_found" }
  // attempt:仅当非终态才置 blocked(outcome 未知 → 不写 outcome)
  if (attempt.status !== "blocked" && attempt.status !== "review_pending") {
    await store.saveAttempt({ ...attempt, status: "blocked", updatedAt: ts })
    await store.appendAudit({
      version: 1, seq: await store.nextAuditSeq(taskId), taskId, kind: "attempt_outcome",
      attemptNumber: attempt.attemptNumber, executionId, reason: "execution_outcome_uncertain", timestamp: ts,
    })
  }
  // Task:in_progress → blocked(reason=execution_outcome_uncertain)
  const task = await store.loadTaskOrchestration(taskId)
  if (task && task.taskStatus === "in_progress") {
    const transitionError = validateTransition("in_progress", "blocked", [])
    if (transitionError) return { applied: true, reason: "no_task_transition" }
    await store.saveTaskOrchestration({ ...task, taskStatus: "blocked", state: "blocked", currentAttemptNumber: attempt.attemptNumber, currentExecutionId: executionId, updatedAt: ts })
    await store.appendAudit({
      version: 1, seq: await store.nextAuditSeq(taskId), taskId, kind: "task_status",
      fromStatus: "in_progress", toStatus: "blocked", reason: "execution_outcome_uncertain", executionId, timestamp: ts,
    })
  }
  return { applied: true }
}

/**
 * DCOS-EXECUTION-RECONCILIATION-1:reconciliation 受控 outcome 应用。
 * 前置:attempt 必须处于 uncertain 状态(status=blocked,outcome=undefined)。
 * - succeeded:受控 reopen(Task blocked → in_progress,reason=governed_reconciliation)→ attempt review_pending + Task review_pending
 * - failed:attempt blocked + outcome=failed(failureClass 记入 audit;Task 保持 blocked,未来可 governed fallback)
 * - not_run / unresolved:不产生 Task effect(仅 reconciliation 记录;Task 保持 blocked)
 * 幂等:attempt 已终态或 outcome 已写 → 不重复应用;不改写历史。
 */
export async function applyReconciledExecutionOutcome(input: {
  store: OrchestrationStore
  taskId: string
  executionId: string
  outcome: "succeeded" | "failed" | "not_run" | "unresolved"
  failureClass?: string
  now?: () => Date
}): Promise<{
  applied: boolean
  reason?: "attempt_not_found" | "already_finalized" | "immutable_history" | "no_task_effect" | "no_task_transition"
  attempt?: TaskExecutionAttempt
  orchestration?: TaskExecutionOrchestration | null
}> {
  const { store, taskId, executionId, outcome } = input
  const ts = (input.now ?? (() => new Date()))().toISOString()
  const attempts = await store.listAttempts(taskId)
  const attempt = attempts.find((a) => a.executionId === executionId)
  if (!attempt) return { applied: false, reason: "attempt_not_found" }
  // 仅 uncertain(blocked + outcome undefined)可 reconciliation;已终态不可改
  if (attempt.status !== "blocked" || attempt.outcome !== undefined) {
    return { applied: false, reason: "already_finalized", attempt }
  }
  if (outcome === "not_run" || outcome === "unresolved") {
    return { applied: true, reason: "no_task_effect", attempt, orchestration: await store.loadTaskOrchestration(taskId) }
  }
  // succeeded:attempt review_pending + Task reopen 后 review_pending
  // failed:attempt blocked + outcome=failed(Task 已 blocked,保持)
  const targetStatus: AttemptStatus = outcome === "succeeded" ? "review_pending" : "blocked"
  const updatedAttempt: TaskExecutionAttempt = { ...attempt, status: targetStatus, outcome, updatedAt: ts }
  await store.saveAttempt(updatedAttempt)
  await store.appendAudit({
    version: 1, seq: await store.nextAuditSeq(taskId), taskId, kind: "attempt_outcome",
    attemptNumber: attempt.attemptNumber, executionId, reason: "reconciliation:" + outcome + (input.failureClass ? ":" + input.failureClass : ""), timestamp: ts,
  })
  const task = await store.loadTaskOrchestration(taskId)
  if (outcome === "failed") {
    // Task 保持 blocked(已是 blocked);仅记录已知失败
    if (task && task.taskStatus !== "blocked") {
      const transitionError = validateTransition(task.taskStatus, "blocked", [])
      if (!transitionError) {
        const updated: TaskExecutionOrchestration = { ...task, taskStatus: "blocked", state: "blocked", updatedAt: ts }
        await store.saveTaskOrchestration(updated)
        await store.appendAudit({ version: 1, seq: await store.nextAuditSeq(taskId), taskId, kind: "task_status", fromStatus: task.taskStatus, toStatus: "blocked", reason: "reconciliation:confirmed_failed", executionId, timestamp: ts })
        return { applied: true, attempt: updatedAttempt, orchestration: updated }
      }
    }
    return { applied: true, attempt: updatedAttempt, orchestration: task }
  }
  // succeeded:受控 reopen(blocked → in_progress,reason=governed_reconciliation)
  if (task && task.taskStatus === "blocked") {
    const reopenError = validateTransition("blocked", "in_progress", [])
    if (reopenError) return { applied: false, reason: "no_task_transition", attempt: updatedAttempt, orchestration: task }
    const reopened: TaskExecutionOrchestration = { ...task, taskStatus: "in_progress", state: "executing", currentAttemptNumber: attempt.attemptNumber, currentExecutionId: executionId, updatedAt: ts }
    await store.saveTaskOrchestration(reopened)
    await store.appendAudit({
      version: 1, seq: await store.nextAuditSeq(taskId), taskId, kind: "task_status",
      fromStatus: "blocked", toStatus: "in_progress", reason: "governed_reconciliation", executionId, timestamp: ts,
    })
    // in_progress → review_pending
    const reviewError = validateTransition("in_progress", "review_pending", [])
    if (reviewError) return { applied: true, reason: "no_task_transition", attempt: updatedAttempt, orchestration: reopened }
    const reviewing: TaskExecutionOrchestration = { ...reopened, taskStatus: "review_pending", state: "awaiting_review", updatedAt: ts }
    await store.saveTaskOrchestration(reviewing)
    await store.appendAudit({
      version: 1, seq: await store.nextAuditSeq(taskId), taskId, kind: "task_status",
      fromStatus: "in_progress", toStatus: "review_pending", reason: "reconciliation:confirmed_succeeded", executionId, timestamp: ts,
    })
    return { applied: true, attempt: updatedAttempt, orchestration: reviewing }
  }
  // Task 非 blocked(异常态):attempt 已更新,Task 不动(fail closed 记录)
  return { applied: true, reason: "no_task_effect", attempt: updatedAttempt, orchestration: task }
}
function buildAttemptFromIntent(intent: OrchestrationIntent, ts: string): TaskExecutionAttempt {
  return {
    version: 1,
    attemptId: "attempt-" + intent.taskId + "-" + intent.toAttemptNumber,
    attemptNumber: intent.toAttemptNumber,
    taskId: intent.taskId,
    executionId: intent.toExecutionId,
    runtimeId: intent.runtimeId,
    parentExecutionId: intent.parentExecutionId,
    planId: intent.planId,
    fallbackPlanId: intent.fallbackPlanId,
    status: "pending",
    createdAt: ts,
    updatedAt: ts,
  }
}

function recordFromIntent(intent: OrchestrationIntent, ts: string): DurableOrchestrationRecord {
  return {
    version: 1,
    orchestrationKey: intent.orchestrationKey,
    taskId: intent.taskId,
    planId: intent.planId,
    fromExecutionId: intent.fromExecutionId,
    toExecutionId: intent.toExecutionId,
    fromAttemptNumber: intent.fromAttemptNumber,
    toAttemptNumber: intent.toAttemptNumber,
    fallbackPlanId: intent.fallbackPlanId,
    runtimeId: intent.runtimeId,
    requirementsDigest: intent.requirementsDigest,
    state: "prepared",
    createdAt: ts,
  }
}

/** 受控 reopen:blocked → in_progress(reason=governed_fallback) + current pointer 推进。 */
async function applyTaskReopen(
  store: OrchestrationStore,
  intent: OrchestrationIntent,
  ts: string,
): Promise<TaskExecutionOrchestration> {
  const task = await store.loadTaskOrchestration(intent.taskId)
  if (!task) throw new OrchestrationError("task orchestration 不存在: " + intent.taskId, "orchestration-error")
  if (task.taskStatus !== "blocked") throw new OrchestrationError("reopen 要求 Task 为 blocked", "orchestration-error")
  if (intent.reopen.reason !== "governed_fallback") throw new OrchestrationError("reopen 只允许 governed_fallback", "orchestration-error")
  const transitionError = validateTransition(task.taskStatus, intent.reopen.toStatus, [])
  if (transitionError) throw new OrchestrationError("reopen 非法迁移: " + transitionError, "orchestration-error")
  const updated: TaskExecutionOrchestration = {
    ...task,
    taskStatus: intent.reopen.toStatus,
    state: "executing",
    currentAttemptNumber: intent.toAttemptNumber,
    currentExecutionId: intent.toExecutionId,
    updatedAt: ts,
  }
  await store.saveTaskOrchestration(updated)
  await store.appendAudit({
    version: 1,
    seq: await store.nextAuditSeq(intent.taskId),
    taskId: intent.taskId,
    kind: "task_status",
    fromStatus: "blocked",
    toStatus: "in_progress",
    reason: "governed_fallback",
    orchestrationKey: intent.orchestrationKey,
    fromExecutionId: intent.fromExecutionId,
    toExecutionId: intent.toExecutionId,
    fallbackPlanId: intent.fallbackPlanId,
    timestamp: ts,
  })
  return updated
}

/**
 * 编排入口:评估 → 二阶段 apply(prepare → create Attempt → reopen Task → applied)。
 * 幂等:同一 orchestrationKey 只创建一次 Attempt、只产生一次 reopen logical effect。
 * crashPoint 为测试专用注入(生产路径不设置)。
 */
export async function orchestrateFallback(input: {
  store: OrchestrationStore
  taskId: string
  failedExecution: ExecutionResult
  runtimes: RuntimeDescriptor[]
  requirements: ExecutionRequirements
  fallbackPlan: FallbackPlan
  policy?: FallbackPolicy
  issueExecutionId?: (input: { taskId: string; runtimeId: string; attemptNumber: number }) => string
  crashPoint?: (point: OrchestrationCrashPoint) => void
  now?: () => Date
}): Promise<OrchestrateResult> {
  const { store } = input
  const ts = (input.now ?? (() => new Date()))().toISOString()
  const task = await store.loadTaskOrchestration(input.taskId)
  const attempts = await store.listAttempts(input.taskId)
  const records = await store.listOrchestrationRecords()
  const issueExecutionId = input.issueExecutionId ?? defaultIssueExecutionId

  const decision = evaluateOrchestration({
    taskId: input.taskId,
    taskOrchestration: task,
    attempts,
    fallbackPlan: input.fallbackPlan,
    failedExecution: input.failedExecution,
    runtimes: input.runtimes,
    requirements: input.requirements,
    policy: input.policy,
    orchestrationRecords: records,
    issueExecutionId,
  })

  if (decision.kind === "no_orchestration") {
    // fallback_exhausted:Task 保持 blocked,并持久化 exhaustedReason(§32)
    let updatedTask = task
    if (decision.reason === "fallback_exhausted" && task && task.taskStatus === "blocked") {
      const exhaustedReason = input.fallbackPlan.kind === "fallback_exhausted" ? input.fallbackPlan.exhaustedReason : undefined
      updatedTask = { ...task, state: "fallback_exhausted", exhaustedReason, updatedAt: ts }
      await store.saveTaskOrchestration(updatedTask)
    }
    await store.appendAudit({
      version: 1,
      seq: await store.nextAuditSeq(input.taskId),
      taskId: input.taskId,
      kind: "orchestration_rejected",
      reason: decision.reason,
      fallbackPlanId: input.fallbackPlan.fallbackId,
      timestamp: ts,
    })
    return {
      kind: "no_orchestration",
      reason: decision.reason,
      detail: decision.detail,
      orchestration: updatedTask,
      exhaustedReason: input.fallbackPlan.kind === "fallback_exhausted" ? input.fallbackPlan.exhaustedReason : undefined,
    }
  }

  const intent = decision.intent
  let effectiveIntent = intent
  if (decision.kind === "orchestrate") {
    const record = recordFromIntent(intent, ts)
    const prepared = await store.prepareOrchestration(record)
    if (!prepared.created) {
      // 并发/重复:读取既有 record,按 resume 处理
      const existing = await store.loadOrchestrationRecord(intent.orchestrationKey)
      if (!existing) throw new OrchestrationError("orchestration record 竞态", "orchestration-error")
      if (existing.state === "applied") {
        return { kind: "no_orchestration", reason: "orchestration_already_applied", orchestration: task }
      }
      effectiveIntent = intentFromRecord(existing)
    } else {
      await store.appendAudit({
        version: 1,
        seq: await store.nextAuditSeq(input.taskId),
        taskId: input.taskId,
        kind: "orchestration_prepared",
        orchestrationKey: intent.orchestrationKey,
        fromExecutionId: intent.fromExecutionId,
        toExecutionId: intent.toExecutionId,
        fallbackPlanId: intent.fallbackPlanId,
        attemptNumber: intent.toAttemptNumber,
        timestamp: ts,
      })
    }
  }
  input.crashPoint?.("after_prepare")

  // 创建 Attempt(幂等;已存在则复用)
  input.crashPoint?.("before_attempt")
  let attempt = await store.getAttempt(input.taskId, effectiveIntent.toAttemptNumber)
  if (!attempt) {
    attempt = buildAttemptFromIntent(effectiveIntent, ts)
    const created = await store.createAttempt(attempt)
    if (!created.created) {
      if (created.reason === "execution_in_use") {
        return { kind: "no_orchestration", reason: "execution_in_use", orchestration: task }
      }
      attempt = (await store.getAttempt(input.taskId, effectiveIntent.toAttemptNumber)) ?? attempt
    } else {
      await store.appendAudit({
        version: 1,
        seq: await store.nextAuditSeq(input.taskId),
        taskId: input.taskId,
        kind: "attempt_recorded",
        attemptNumber: effectiveIntent.toAttemptNumber,
        executionId: effectiveIntent.toExecutionId,
        fallbackPlanId: effectiveIntent.fallbackPlanId,
        timestamp: ts,
      })
    }
  }
  input.crashPoint?.("after_attempt")

  // Task reopen + pointer(一致性边界内)
  input.crashPoint?.("before_reopen")
  const reopened = await applyTaskReopen(store, effectiveIntent, ts)
  input.crashPoint?.("after_reopen")

  // finalize
  input.crashPoint?.("before_apply")
  await store.markOrchestrationApplied(effectiveIntent.orchestrationKey, ts)
  await store.appendAudit({
    version: 1,
    seq: await store.nextAuditSeq(input.taskId),
    taskId: input.taskId,
    kind: "orchestration_applied",
    orchestrationKey: effectiveIntent.orchestrationKey,
    fromExecutionId: effectiveIntent.fromExecutionId,
    toExecutionId: effectiveIntent.toExecutionId,
    fallbackPlanId: effectiveIntent.fallbackPlanId,
    timestamp: ts,
  })
  return { kind: decision.kind === "resume" ? "resumed" : "orchestrated", attempt, orchestration: reopened }
}
export type RecoveryReport = {
  scannedRecords: number
  /** prepared → applied 完成的记录数。 */
  recoveredFinalized: number
  /** 从 prepared record 恢复创建的 attempt 数(复用 record 的 toExecutionId,绝不新建不同 id)。 */
  createdAttempts: number
  /** 补齐 reopen/pointer 的记录数。 */
  reapplied: number
  /** 已 applied 的无操作数。 */
  noops: number
  /** 孤儿/异常:applied 但缺 attempt;或 attempt 缺对应 record(仅报告,不静默修复)。 */
  orphaned: Array<{ orchestrationKey: string; detail: string }>
}

/**
 * 崩溃恢复(service restart 语义):扫描全部 orchestration records,按 crash window 补全。
 * - prepared + 无 attempt(Window B)→ 创建指定 B(record.toExecutionId),finish apply
 * - prepared + attempt 存在 + Task 未 reopen(Window C)→ 补 reopen/pointer,finish apply
 * - prepared + 逻辑效果已应用(Window D)→ 只 finalize
 * - applied(Window E)→ no-op
 * - applied + 缺 attempt → orphaned(绝不自动创建不同 executionId 冒充 B)
 */
export async function recoverOrchestrations(input: {
  store: OrchestrationStore
  now?: () => Date
}): Promise<RecoveryReport> {
  const { store } = input
  const ts = (input.now ?? (() => new Date()))().toISOString()
  const records = await store.listOrchestrationRecords()
  const report: RecoveryReport = {
    scannedRecords: records.length,
    recoveredFinalized: 0,
    createdAttempts: 0,
    reapplied: 0,
    noops: 0,
    orphaned: [],
  }

  for (const record of records) {
    const attempt = await store.getAttempt(record.taskId, record.toAttemptNumber)
    const task = await store.loadTaskOrchestration(record.taskId)

    if (record.state === "applied") {
      if (!attempt) {
        report.orphaned.push({
          orchestrationKey: record.orchestrationKey,
          detail: "applied 记录但 attempt " + String(record.toAttemptNumber) + " 不存在(orphaned_orchestration,fail closed)",
        })
        await store.appendAudit({
          version: 1,
          seq: await store.nextAuditSeq(record.taskId),
          taskId: record.taskId,
          kind: "orphan",
          orchestrationKey: record.orchestrationKey,
          reason: "orphaned_orchestration",
          timestamp: ts,
        })
        continue
      }
      report.noops += 1
      continue
    }

    // state === prepared
    const intent = intentFromRecord(record)
    let currentAttempt = attempt
    if (!currentAttempt) {
      // Window B:创建指定 B(同一 toExecutionId)
      currentAttempt = buildAttemptFromIntent(intent, record.createdAt)
      const created = await store.createAttempt(currentAttempt)
      if (!created.created) {
        report.orphaned.push({
          orchestrationKey: record.orchestrationKey,
          detail: "恢复创建 attempt 失败: " + created.reason + "(fail closed)",
        })
        continue
      }
      report.createdAttempts += 1
      await store.appendAudit({
        version: 1,
        seq: await store.nextAuditSeq(record.taskId),
        taskId: record.taskId,
        kind: "recovered",
        orchestrationKey: record.orchestrationKey,
        attemptNumber: record.toAttemptNumber,
        executionId: record.toExecutionId,
        reason: "attempt_created_from_prepared",
        timestamp: ts,
      })
    }

    // reopen 补齐(Window C)或直接 finalize(Window D)
    const alreadyApplied = task && task.taskStatus === "in_progress" && task.currentExecutionId === record.toExecutionId
    if (!alreadyApplied) {
      if (task && task.taskStatus === "blocked") {
        await applyTaskReopen(store, intent, ts)
        report.reapplied += 1
      } else {
        report.orphaned.push({
          orchestrationKey: record.orchestrationKey,
          detail: "Task 状态 " + String(task?.taskStatus ?? "missing") + " 无法补齐 reopen(fail closed)",
        })
        continue
      }
    }
    await store.markOrchestrationApplied(record.orchestrationKey, ts)
    report.recoveredFinalized += 1
    await store.appendAudit({
      version: 1,
      seq: await store.nextAuditSeq(record.taskId),
      taskId: record.taskId,
      kind: "orchestration_applied",
      orchestrationKey: record.orchestrationKey,
      fromExecutionId: record.fromExecutionId,
      toExecutionId: record.toExecutionId,
      fallbackPlanId: record.fallbackPlanId,
      reason: "recovered",
      timestamp: ts,
    })
  }

  // Orphan execution(§45):attempt 有 fallbackPlanId 但无对应 record 指向其 executionId
  const taskIds = await store.listTaskIds()
  for (const taskId of taskIds) {
    const attempts = await store.listAttempts(taskId)
    for (const attempt of attempts) {
      if (attempt.fallbackPlanId && !records.some((r) => r.toExecutionId === attempt.executionId)) {
        report.orphaned.push({
          orchestrationKey: "none",
          detail: "attempt " + attempt.executionId + " 无对应 orchestration record(orphan_execution,仅报告)",
        })
      }
    }
  }
  return report
}

export type TaskExecutionLineage = {
  taskId: string
  currentAttemptNumber: number
  currentExecutionId?: string
  taskStatus: TaskLedgerStatus | null
  state: string | null
  exhaustedReason?: string
  attempts: TaskExecutionAttempt[]
  updatedAt?: string
}

/** 纯读 helper:返回 Task 的完整 attempt lineage(按 attemptNumber 稳定排序)。 */
export async function getTaskExecutionLineage(
  store: OrchestrationStore,
  taskId: string,
): Promise<TaskExecutionLineage | null> {
  const task = await store.loadTaskOrchestration(taskId)
  const attempts = await store.listAttempts(taskId)
  attempts.sort((a, b) => a.attemptNumber - b.attemptNumber)
  return {
    taskId,
    currentAttemptNumber: task?.currentAttemptNumber ?? 0,
    currentExecutionId: task?.currentExecutionId,
    taskStatus: task?.taskStatus ?? null,
    state: task?.state ?? null,
    exhaustedReason: task?.exhaustedReason,
    attempts,
    updatedAt: task?.updatedAt,
  }
}