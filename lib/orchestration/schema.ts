/**
 * Orchestration Durable State Firewall:严格 allowlist schema(独立 namespace)。
 * 原则:允许什么,而不是枚举禁止什么;任何不在 allowlist 的字段(哪怕叫 reasoning /
 * hiddenState / opaqueState / session / prompt)一律 fail-closed——拒绝读取,绝不静默忽略。
 * 未知 version / corrupt record → store-corrupt(fail closed)。
 */
import { DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { ORCHESTRATION_STORE_VERSION, type AttemptOutcome, type AttemptStatus, type DurableOrchestrationRecord, type OrchestrationAuditEvent, type TaskExecutionAttempt, type TaskExecutionOrchestration, type TaskLedgerStatus, type TaskOrchestrationState } from "@/lib/orchestration/types"

export const ALLOWED_ATTEMPT_KEYS = [
  "version", "attemptId", "attemptNumber", "taskId", "executionId", "runtimeId",
  "parentExecutionId", "planId", "fallbackPlanId", "status", "outcome", "createdAt", "updatedAt",
] as const

export const ALLOWED_ORCHESTRATION_RECORD_KEYS = [
  "version", "orchestrationKey", "taskId", "planId", "fromExecutionId", "toExecutionId",
  "fromAttemptNumber", "toAttemptNumber", "fallbackPlanId", "runtimeId", "requirementsDigest",
  "state", "createdAt", "appliedAt",
] as const

export const ALLOWED_TASK_ORCHESTRATION_KEYS = [
  "version", "taskId", "taskStatus", "state", "currentAttemptNumber", "currentExecutionId",
  "exhaustedReason", "updatedAt",
] as const

export const ALLOWED_AUDIT_EVENT_KEYS = [
  "version", "seq", "taskId", "kind", "fromStatus", "toStatus", "reason", "orchestrationKey",
  "fromExecutionId", "toExecutionId", "fallbackPlanId", "attemptNumber", "executionId", "timestamp",
] as const

const ATTEMPT_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "blocked", "review_pending"])
const ATTEMPT_OUTCOMES: ReadonlySet<string> = new Set(["succeeded", "failed", "canceled"])
const RECORD_STATES: ReadonlySet<string> = new Set(["prepared", "applied"])
const TASK_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "blocked", "review_pending", "done"])
const ORCH_STATES: ReadonlySet<string> = new Set(["idle", "executing", "blocked", "awaiting_review", "fallback_exhausted"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("orchestration store schema 校验失败: " + label, "store-corrupt")
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!(allowed as readonly string[]).includes(key)) fail(label + " 含未授权字段: " + key)
  }
}

function requireString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

function requirePositiveInt(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key]
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) fail(label + "." + key + " 必须是正整数")
  return value
}

function requireNonNegativeInt(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key]
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) fail(label + "." + key + " 必须是非负整数")
  return value
}

function requireDigest(record: Record<string, unknown>, key: string, label: string): string {
  const value = requireString(record, key, label)
  if (!/^[0-9a-f]{64}$/.test(value)) fail(label + "." + key + " 必须是 64 位 hex digest")
  return value
}

function requireOptionalString(record: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

/** TaskExecutionAttempt 严格校验:未知字段/缺字段/非法枚举/未知 version 均 fail-closed。 */
export function validateAttemptStrict(value: unknown): TaskExecutionAttempt {
  if (!isPlainObject(value)) fail("attempt 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_ATTEMPT_KEYS, "attempt")
  if (record.version !== ORCHESTRATION_STORE_VERSION) fail("attempt version 未知: " + String(record.version))
  requireString(record, "attemptId", "attempt")
  requirePositiveInt(record, "attemptNumber", "attempt")
  requireString(record, "taskId", "attempt")
  requireString(record, "executionId", "attempt")
  requireString(record, "runtimeId", "attempt")
  requireOptionalString(record, "parentExecutionId", "attempt")
  requireString(record, "planId", "attempt")
  requireOptionalString(record, "fallbackPlanId", "attempt")
  const status = requireString(record, "status", "attempt")
  if (!ATTEMPT_STATUSES.has(status)) fail("attempt.status 非法: " + status)
  const outcome = record.outcome
  if (outcome !== undefined) {
    if (typeof outcome !== "string" || !ATTEMPT_OUTCOMES.has(outcome)) fail("attempt.outcome 非法")
  }
  requireString(record, "createdAt", "attempt")
  requireString(record, "updatedAt", "attempt")
  return record as unknown as TaskExecutionAttempt
}

/** DurableOrchestrationRecord 严格校验。 */
export function validateOrchestrationRecordStrict(value: unknown): DurableOrchestrationRecord {
  if (!isPlainObject(value)) fail("orchestration record 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_ORCHESTRATION_RECORD_KEYS, "orchestration record")
  if (record.version !== ORCHESTRATION_STORE_VERSION) fail("orchestration record version 未知: " + String(record.version))
  requireString(record, "orchestrationKey", "orchestration record")
  requireString(record, "taskId", "orchestration record")
  requireString(record, "planId", "orchestration record")
  requireString(record, "fromExecutionId", "orchestration record")
  requireString(record, "toExecutionId", "orchestration record")
  requirePositiveInt(record, "fromAttemptNumber", "orchestration record")
  requirePositiveInt(record, "toAttemptNumber", "orchestration record")
  requireString(record, "fallbackPlanId", "orchestration record")
  requireString(record, "runtimeId", "orchestration record")
  requireDigest(record, "requirementsDigest", "orchestration record")
  const state = requireString(record, "state", "orchestration record")
  if (!RECORD_STATES.has(state)) fail("orchestration record.state 非法")
  requireString(record, "createdAt", "orchestration record")
  requireOptionalString(record, "appliedAt", "orchestration record")
  return record as unknown as DurableOrchestrationRecord
}

/** TaskExecutionOrchestration 严格校验。 */
export function validateTaskOrchestrationStrict(value: unknown): TaskExecutionOrchestration {
  if (!isPlainObject(value)) fail("task orchestration 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_TASK_ORCHESTRATION_KEYS, "task orchestration")
  if (record.version !== ORCHESTRATION_STORE_VERSION) fail("task orchestration version 未知: " + String(record.version))
  requireString(record, "taskId", "task orchestration")
  const taskStatus = requireString(record, "taskStatus", "task orchestration")
  if (!TASK_STATUSES.has(taskStatus)) fail("task orchestration.taskStatus 非法: " + taskStatus)
  const state = requireString(record, "state", "task orchestration")
  if (!ORCH_STATES.has(state)) fail("task orchestration.state 非法: " + state)
  requireNonNegativeInt(record, "currentAttemptNumber", "task orchestration")
  requireOptionalString(record, "currentExecutionId", "task orchestration")
  requireOptionalString(record, "exhaustedReason", "task orchestration")
  requireString(record, "updatedAt", "task orchestration")
  return record as unknown as TaskExecutionOrchestration
}

/** OrchestrationAuditEvent 严格校验。 */
export function validateAuditEventStrict(value: unknown): OrchestrationAuditEvent {
  if (!isPlainObject(value)) fail("audit event 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_AUDIT_EVENT_KEYS, "audit event")
  if (record.version !== ORCHESTRATION_STORE_VERSION) fail("audit event version 未知")
  requirePositiveInt(record, "seq", "audit event")
  requireString(record, "taskId", "audit event")
  const kind = requireString(record, "kind", "audit event")
  const kinds: ReadonlySet<string> = new Set(["attempt_recorded", "attempt_outcome", "task_status", "orchestration_prepared", "orchestration_applied", "orchestration_rejected", "recovered", "orphan"])
  if (!kinds.has(kind)) fail("audit event.kind 非法: " + kind)
  for (const key of ["fromStatus", "toStatus", "reason", "orchestrationKey", "fromExecutionId", "toExecutionId", "fallbackPlanId", "executionId", "timestamp"] as const) {
    const v = record[key]
    if (v === undefined) continue
    if (typeof v !== "string" || !v) fail("audit event." + key + " 必须是非空字符串")
  }
  const attemptNumber = record["attemptNumber"]
  if (attemptNumber !== undefined) {
    if (typeof attemptNumber !== "number" || !Number.isInteger(attemptNumber) || attemptNumber < 1) fail("audit event.attemptNumber 必须是正整数")
  }
  requireString(record, "timestamp", "audit event")
  return record as unknown as OrchestrationAuditEvent
}

/** 把 TaskLedgerStatus 字符串收窄为联合类型(内部校验后使用)。 */
export function asTaskLedgerStatus(value: string): TaskLedgerStatus {
  return value as TaskLedgerStatus
}

/** 把 AttemptStatus 字符串收窄为联合类型。 */
export function asAttemptStatus(value: string): AttemptStatus {
  return value as AttemptStatus
}

/** 把 AttemptOutcome 字符串收窄为联合类型。 */
export function asAttemptOutcome(value: string): AttemptOutcome {
  return value as AttemptOutcome
}

/** 把 TaskOrchestrationState 字符串收窄为联合类型。 */
export function asTaskOrchestrationState(value: string): TaskOrchestrationState {
  return value as TaskOrchestrationState
}
