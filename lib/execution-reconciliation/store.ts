/**
 * ReconciliationStore:严格 allowlist schema + 原子写 + 独立 namespace。
 * unknown field / unknown version / corrupt → store-corrupt(fail closed);
 * 不存 prompt/reasoning/raw stdout/stderr/secret/session/continuation。
 */
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { RECONCILIATION_STORE_VERSION, type ReconciliationAuditEvent, type StoredReconciliationRecord } from "@/lib/execution-reconciliation/types"

const ALLOWED_CASE_KEYS = [
  "version", "reconciliationId", "taskId", "executionId", "attemptNumber", "runtimeId", "providerId", "modelId", "dispatchId",
  "openedAt", "state", "verdict", "failureClass", "evidenceRefs", "evidenceDigest", "resultDigest", "resolvedAt", "policyVersion", "actorRef",
  "effectState", "appliedAt",
] as const

const ALLOWED_AUDIT_KEYS = [
  "version", "seq", "reconciliationId", "taskId", "executionId", "dispatchId", "runtimeId", "providerId",
  "verdict", "evidenceRefs", "evidenceDigest", "resultDigest", "actorRef", "state", "effectState", "timestamp",
] as const

const VERDICTS: ReadonlySet<string> = new Set(["confirmed_not_run", "confirmed_succeeded", "confirmed_failed", "unresolved"])
const STATES: ReadonlySet<string> = new Set(["open", "resolved"])
const EFFECT_STATES: ReadonlySet<string> = new Set(["pending", "applied"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("reconciliation store schema 校验失败: " + label, "store-corrupt")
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

export function validateReconciliationRecordStrict(value: unknown): StoredReconciliationRecord {
  if (!isPlainObject(value)) fail("record 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_CASE_KEYS, "record")
  if (record.version !== RECONCILIATION_STORE_VERSION) fail("record version 未知: " + String(record.version))
  requireString(record, "reconciliationId", "record")
  requireString(record, "taskId", "record")
  requireString(record, "executionId", "record")
  requirePositiveInt(record, "attemptNumber", "record")
  requireString(record, "runtimeId", "record")
  requireString(record, "providerId", "record")
  requireString(record, "modelId", "record")
  requireString(record, "dispatchId", "record")
  requireString(record, "openedAt", "record")
  const state = requireString(record, "state", "record")
  if (!STATES.has(state)) fail("record.state 非法: " + state)
  const verdict = requireOptionalString(record, "verdict", "record")
  if (verdict !== undefined && !VERDICTS.has(verdict)) fail("record.verdict 非法: " + verdict)
  const failureClass = requireOptionalString(record, "failureClass", "record")
  if (failureClass !== undefined && !failureClass.trim()) fail("record.failureClass 非法")
  const refs = record["evidenceRefs"]
  if (!Array.isArray(refs) || refs.some((r) => typeof r !== "string")) fail("record.evidenceRefs 必须是字符串数组")
  requireOptionalString(record, "evidenceDigest", "record")
  requireOptionalString(record, "resultDigest", "record")
  requireOptionalString(record, "resolvedAt", "record")
  if (record.policyVersion !== "v1") fail("record.policyVersion 未知")
  requireOptionalString(record, "actorRef", "record")
  const effectState = requireString(record, "effectState", "record")
  if (!EFFECT_STATES.has(effectState)) fail("record.effectState 非法: " + effectState)
  requireOptionalString(record, "appliedAt", "record")
  return record as unknown as StoredReconciliationRecord
}

export function validateReconciliationAuditStrict(value: unknown): ReconciliationAuditEvent {
  if (!isPlainObject(value)) fail("audit 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_AUDIT_KEYS, "audit")
  if (record.version !== RECONCILIATION_STORE_VERSION) fail("audit version 未知")
  requirePositiveInt(record, "seq", "audit")
  requireString(record, "reconciliationId", "audit")
  requireString(record, "taskId", "audit")
  requireString(record, "executionId", "audit")
  requireString(record, "dispatchId", "audit")
  requireString(record, "runtimeId", "audit")
  requireString(record, "providerId", "audit")
  const verdict = requireOptionalString(record, "verdict", "audit")
  if (verdict !== undefined && !VERDICTS.has(verdict)) fail("audit.verdict 非法")
  const refs = record["evidenceRefs"]
  if (!Array.isArray(refs) || refs.some((r) => typeof r !== "string")) fail("audit.evidenceRefs 必须是字符串数组")
  requireOptionalString(record, "evidenceDigest", "audit")
  requireOptionalString(record, "actorRef", "audit")
  const state = requireString(record, "state", "audit")
  if (!STATES.has(state)) fail("audit.state 非法")
  const effectState = requireOptionalString(record, "effectState", "audit")
  if (effectState !== undefined && !EFFECT_STATES.has(effectState)) fail("audit.effectState 非法")
  requireString(record, "timestamp", "audit")
  return record as unknown as ReconciliationAuditEvent
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class ReconciliationStore {
  constructor(private readonly root: string) {}

  private pathFor(reconciliationId: string): string {
    return safeJoin(this.root, "cases", reconciliationId + ".json")
  }

  async saveRecord(record: StoredReconciliationRecord): Promise<void> {
    await atomicWriteJson(this.pathFor(record.reconciliationId), record)
  }

  async loadRecord(reconciliationId: string): Promise<StoredReconciliationRecord | null> {
    const value = await readJsonFile<unknown>(this.pathFor(reconciliationId))
    if (value === null) return null
    return validateReconciliationRecordStrict(value)
  }

  async listRecords(): Promise<StoredReconciliationRecord[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "cases")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("reconciliation cases 目录读取失败", "store-io")
    }
    const records: StoredReconciliationRecord[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const value = await readJsonFile<unknown>(safeJoin(dir, name))
      if (value !== null) records.push(validateReconciliationRecordStrict(value))
    }
    return records
  }

  async loadByExecutionId(executionId: string): Promise<StoredReconciliationRecord | null> {
    const records = await this.listRecords()
    return records.find((r) => r.executionId === executionId) ?? null
  }

  async nextAuditSeq(taskId: string): Promise<number> {
    return (await this.loadAudit(taskId)).length + 1
  }

  async appendAudit(event: ReconciliationAuditEvent): Promise<void> {
    const filePath = safeJoin(this.root, "audit", event.taskId + ".json")
    const existing = await readJsonFile<unknown>(filePath)
    const events: ReconciliationAuditEvent[] = Array.isArray(existing) ? (existing as unknown[]).map((v) => validateReconciliationAuditStrict(v)) : []
    events.push(event)
    await atomicWriteJson(filePath, events)
  }

  async loadAudit(taskId: string): Promise<ReconciliationAuditEvent[]> {
    const value = await readJsonFile<unknown>(safeJoin(this.root, "audit", taskId + ".json"))
    if (value === null) return []
    if (!Array.isArray(value)) throw new DurableStoreError("reconciliation audit 文件损坏", "store-corrupt")
    return value.map((v) => validateReconciliationAuditStrict(v))
  }
}
