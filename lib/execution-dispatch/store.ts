/**
 * DispatchStore:严格 allowlist schema + atomic write + 独立 namespace。
 * unknown field / unknown version / corrupt → store-corrupt(fail closed);
 * store 不可用(IO 失败)→ DispatchError(dispatch 不得进行)。
 */
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { DISPATCH_STORE_VERSION, type DispatchAuditEvent, type DurableExecutionResultRef, type ExecutionDispatchRecord } from "@/lib/execution-dispatch/types"

const ALLOWED_RECORD_KEYS = [
  "version", "dispatchId", "executionId", "taskId", "attemptNumber", "runtimeId", "modelPlanId", "modelId", "providerId",
  "operationId", "providerExecutionRef",
  "bindingKind", "grantId", "authorityDigest", "constitutionBindingRef",
  "state", "preparedAt", "startedAt", "resultObservedAt", "completedAt", "resultDigest", "uncertainReason", "policyVersion",
  "cancellationId", "cancelRequestedAt", "cancelledAt",
] as const

const ALLOWED_RESULT_KEYS = [
  "version", "executionId", "dispatchId", "outcome", "failureClass", "resultDigest", "artifactRefs", "observedAt",
] as const

const ALLOWED_AUDIT_KEYS = [
  "version", "seq", "taskId", "dispatchId", "executionId", "attemptNumber", "runtimeId", "modelId",
  "transition", "timestamp", "resultDigest", "uncertainReason",
] as const

const DISPATCH_STATES: ReadonlySet<string> = new Set(["prepared", "started", "result_observed", "completed", "outcome_uncertain", "cancel_requested", "cancellation_pending", "cancelled"])
const OUTCOMES: ReadonlySet<string> = new Set(["succeeded", "failed", "canceled"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("dispatch store schema 校验失败: " + label, "store-corrupt")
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

function requireOptionalString(record: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

function requirePositiveInt(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key]
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) fail(label + "." + key + " 必须是正整数")
  return value
}

export function validateDispatchRecordStrict(value: unknown): ExecutionDispatchRecord {
  if (!isPlainObject(value)) fail("dispatch record 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_RECORD_KEYS, "dispatch record")
  if (record.version !== DISPATCH_STORE_VERSION) fail("dispatch record version 未知: " + String(record.version))
  requireString(record, "dispatchId", "dispatch record")
  requireString(record, "executionId", "dispatch record")
  requireString(record, "taskId", "dispatch record")
  requirePositiveInt(record, "attemptNumber", "dispatch record")
  requireString(record, "runtimeId", "dispatch record")
  requireString(record, "modelPlanId", "dispatch record")
  requireString(record, "modelId", "dispatch record")
  requireOptionalString(record, "providerId", "dispatch record")
  requireOptionalString(record, "operationId", "dispatch record")
  requireOptionalString(record, "providerExecutionRef", "dispatch record")
  // DCOS-AUTHORITY-BOUNDARY-CLOSURE-1:explicit binding classification.
  // New records must carry bindingKind "grant" + both grant fields; old files
  // carry neither (surfaced as legacy_recovery by classifyDispatchBinding).
  // A grant field without an explicit marker, or a marker without its pair,
  // is store-corrupt (never inferred from absence).
  const bindingKind = record["bindingKind"]
  if (bindingKind !== undefined && bindingKind !== "grant" && bindingKind !== "legacy_recovery") {
    fail("dispatch record.bindingKind 非法: " + String(bindingKind))
  }
  const grantId = record["grantId"]
  const authorityDigest = record["authorityDigest"]
  if (bindingKind === "grant" && (typeof grantId !== "string" || grantId.length === 0 || typeof authorityDigest !== "string" || authorityDigest.length === 0)) {
    fail("dispatch record: bindingKind=grant 必须携带 grantId+authorityDigest")
  }
  if (bindingKind === "legacy_recovery" && (grantId !== undefined || authorityDigest !== undefined)) {
    fail("dispatch record: bindingKind=legacy_recovery 不得携带 grantId/authorityDigest")
  }
  if (bindingKind === undefined && (grantId !== undefined || authorityDigest !== undefined)) {
    fail("dispatch record: grantId/authorityDigest 必须显式 bindingKind=grant")
  }
  requireOptionalString(record, "grantId", "dispatch record")
  requireOptionalString(record, "authorityDigest", "dispatch record")
  requireOptionalString(record, "constitutionBindingRef", "dispatch record")
  const state = requireString(record, "state", "dispatch record")
  if (!DISPATCH_STATES.has(state)) fail("dispatch record.state 非法: " + state)
  requireString(record, "preparedAt", "dispatch record")
  requireOptionalString(record, "startedAt", "dispatch record")
  requireOptionalString(record, "resultObservedAt", "dispatch record")
  requireOptionalString(record, "completedAt", "dispatch record")
  requireOptionalString(record, "resultDigest", "dispatch record")
  requireOptionalString(record, "uncertainReason", "dispatch record")
  requireString(record, "policyVersion", "dispatch record")
  return record as unknown as ExecutionDispatchRecord
}

export function validateResultRefStrict(value: unknown): DurableExecutionResultRef {
  if (!isPlainObject(value)) fail("result ref 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_RESULT_KEYS, "result ref")
  if (record.version !== DISPATCH_STORE_VERSION) fail("result ref version 未知")
  requireString(record, "executionId", "result ref")
  requireString(record, "dispatchId", "result ref")
  const outcome = requireString(record, "outcome", "result ref")
  if (!OUTCOMES.has(outcome)) fail("result ref.outcome 非法")
  requireOptionalString(record, "failureClass", "result ref")
  requireString(record, "resultDigest", "result ref")
  const artifactRefs = record["artifactRefs"]
  if (!Array.isArray(artifactRefs) || artifactRefs.some((a) => typeof a !== "string")) fail("result ref.artifactRefs 必须是字符串数组")
  requireString(record, "observedAt", "result ref")
  return record as unknown as DurableExecutionResultRef
}

export function validateDispatchAuditStrict(value: unknown): DispatchAuditEvent {
  if (!isPlainObject(value)) fail("dispatch audit 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_AUDIT_KEYS, "dispatch audit")
  if (record.version !== DISPATCH_STORE_VERSION) fail("dispatch audit version 未知")
  requirePositiveInt(record, "seq", "dispatch audit")
  requireString(record, "taskId", "dispatch audit")
  requireString(record, "dispatchId", "dispatch audit")
  requireString(record, "executionId", "dispatch audit")
  requirePositiveInt(record, "attemptNumber", "dispatch audit")
  requireString(record, "runtimeId", "dispatch audit")
  requireString(record, "modelId", "dispatch audit")
  const transition = record["transition"]
  if (!isPlainObject(transition) || typeof transition.from !== "string" || typeof transition.to !== "string") fail("dispatch audit.transition 非法")
  requireString(record, "timestamp", "dispatch audit")
  requireOptionalString(record, "resultDigest", "dispatch audit")
  requireOptionalString(record, "uncertainReason", "dispatch audit")
  return record as unknown as DispatchAuditEvent
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class DispatchStore {
  constructor(private readonly root: string) {}

  async saveRecord(record: ExecutionDispatchRecord): Promise<void> {
    await atomicWriteJson(safeJoin(this.root, "records", record.dispatchId + ".json"), record)
  }

  async loadRecord(dispatchId: string): Promise<ExecutionDispatchRecord | null> {
    const value = await readJsonFile<unknown>(safeJoin(this.root, "records", dispatchId + ".json"))
    if (value === null) return null
    return validateDispatchRecordStrict(value)
  }

  async listRecords(): Promise<ExecutionDispatchRecord[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "records")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("dispatch records 目录读取失败", "store-io")
    }
    const records: ExecutionDispatchRecord[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const value = await readJsonFile<unknown>(safeJoin(dir, name))
      if (value !== null) records.push(validateDispatchRecordStrict(value))
    }
    return records
  }

  async loadByExecutionId(executionId: string): Promise<ExecutionDispatchRecord | null> {
    const records = await this.listRecords()
    return records.find((r) => r.executionId === executionId) ?? null
  }

  async saveResultRef(ref: DurableExecutionResultRef): Promise<void> {
    await atomicWriteJson(safeJoin(this.root, "results", ref.dispatchId + ".json"), ref)
  }

  async loadResultRef(dispatchId: string): Promise<DurableExecutionResultRef | null> {
    const value = await readJsonFile<unknown>(safeJoin(this.root, "results", dispatchId + ".json"))
    if (value === null) return null
    return validateResultRefStrict(value)
  }

  async nextAuditSeq(taskId: string): Promise<number> {
    return (await this.loadAudit(taskId)).length + 1
  }

  async appendAudit(event: DispatchAuditEvent): Promise<void> {
    const filePath = safeJoin(this.root, "audit", event.taskId + ".json")
    const existing = await readJsonFile<unknown>(filePath)
    const events: DispatchAuditEvent[] = Array.isArray(existing) ? (existing as unknown[]).map((v) => validateDispatchAuditStrict(v)) : []
    events.push(event)
    await atomicWriteJson(filePath, events)
  }

  async loadAudit(taskId: string): Promise<DispatchAuditEvent[]> {
    const value = await readJsonFile<unknown>(safeJoin(this.root, "audit", taskId + ".json"))
    if (value === null) return []
    if (!Array.isArray(value)) throw new DurableStoreError("dispatch audit 文件损坏", "store-corrupt")
    return value.map((v) => validateDispatchAuditStrict(v))
  }
}