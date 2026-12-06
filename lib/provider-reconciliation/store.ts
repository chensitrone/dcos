/**
 * ProviderReconciliationStores:严格 allowlist schema + 原子写 + 独立 namespace。
 * - ProviderOperationStore:operation 当前状态(identity 权威)。
 * - ProviderReconciliationStore:append-only 对账日志(每个 operationId 一个文件,只追加,绝不改写既有记录)。
 * unknown field / unknown version / corrupt → store-corrupt(fail closed)。
 */
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import {
  PROVIDER_OPERATION_STORE_VERSION,
  PROVIDER_RECONCILIATION_STORE_VERSION,
  type ProviderOperationRecord,
  type ProviderOperationState,
  type ProviderOperationRef,
  type ProviderReconciliationEvidence,
  type ProviderReconciliationRecord,
  type ProviderTruth,
} from "@/lib/provider-reconciliation/types"
import { isProviderOperationState, isProviderTruth } from "@/lib/provider-reconciliation/policy"

const ALLOWED_OPERATION_KEYS = [
  "version", "operationId", "executionId", "ticketId", "provider", "providerExecutionRef",
  "state", "createdAt", "updatedAt", "policyVersion",
] as const

const ALLOWED_RECORD_KEYS = [
  "version", "operationId", "seq", "previousState", "reconciliationResult", "evidence", "reconciledAt", "policyVersion",
] as const

const ALLOWED_EVIDENCE_KEYS = ["provider", "queriedAt", "operationRef", "responseDigest", "rawEvidenceRef"] as const
const ALLOWED_OPERATION_REF_KEYS = ["operationId", "executionId", "ticketId", "provider", "providerExecutionRef"] as const
const ALLOWED_TRUTH_KEYS = ["status", "detail", "providerExecutionRef"] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("provider-reconciliation store schema 校验失败: " + label, "store-corrupt")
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

function parseOperationRef(value: unknown, label: string): ProviderOperationRef {
  if (!isPlainObject(value)) fail(label + ".operationRef 必须是对象")
  rejectUnknownKeys(value, ALLOWED_OPERATION_REF_KEYS, label + ".operationRef")
  const ref = value
  const parsed: ProviderOperationRef = {
    operationId: requireString(ref, "operationId", label + ".operationRef"),
    executionId: requireString(ref, "executionId", label + ".operationRef"),
    ticketId: requireString(ref, "ticketId", label + ".operationRef"),
    provider: requireString(ref, "provider", label + ".operationRef"),
  }
  const providerExecutionRef = requireOptionalString(ref, "providerExecutionRef", label + ".operationRef")
  if (providerExecutionRef !== undefined) parsed.providerExecutionRef = providerExecutionRef
  return parsed
}

function parseTruth(value: unknown, label: string): ProviderTruth {
  if (!isPlainObject(value)) fail(label + ".reconciliationResult 必须是对象")
  rejectUnknownKeys(value, ALLOWED_TRUTH_KEYS, label + ".reconciliationResult")
  if (!isProviderTruth(value)) fail(label + ".reconciliationResult.status 非法")
  const record = value as Record<string, unknown>
  const parsed: ProviderTruth = { status: record["status"] as ProviderTruth["status"] }
  const detail = requireOptionalString(record, "detail", label + ".reconciliationResult")
  if (detail !== undefined) parsed.detail = detail
  const providerExecutionRef = requireOptionalString(record, "providerExecutionRef", label + ".reconciliationResult")
  if (providerExecutionRef !== undefined) parsed.providerExecutionRef = providerExecutionRef
  return parsed
}

function parseEvidence(value: unknown, label: string): ProviderReconciliationEvidence {
  if (!isPlainObject(value)) fail(label + ".evidence 必须是对象")
  rejectUnknownKeys(value, ALLOWED_EVIDENCE_KEYS, label + ".evidence")
  const record = value
  const evidence: ProviderReconciliationEvidence = {
    provider: requireString(record, "provider", label + ".evidence"),
    queriedAt: requireString(record, "queriedAt", label + ".evidence"),
    operationRef: parseOperationRef(record["operationRef"], label + ".evidence"),
    responseDigest: requireString(record, "responseDigest", label + ".evidence"),
  }
  const rawEvidenceRef = requireOptionalString(record, "rawEvidenceRef", label + ".evidence")
  if (rawEvidenceRef !== undefined) evidence.rawEvidenceRef = rawEvidenceRef
  return evidence
}

export function validateProviderOperationStrict(value: unknown): ProviderOperationRecord {
  if (!isPlainObject(value)) fail("operation 必须是对象")
  rejectUnknownKeys(value, ALLOWED_OPERATION_KEYS, "operation")
  if (value.version !== PROVIDER_OPERATION_STORE_VERSION) fail("operation version 未知: " + String(value.version))
  const record = value
  const parsed: ProviderOperationRecord = {
    version: PROVIDER_OPERATION_STORE_VERSION,
    operationId: requireString(record, "operationId", "operation"),
    executionId: requireString(record, "executionId", "operation"),
    ticketId: requireString(record, "ticketId", "operation"),
    provider: requireString(record, "provider", "operation"),
    state: "requested" as ProviderOperationState,
    createdAt: requireString(record, "createdAt", "operation"),
    updatedAt: requireString(record, "updatedAt", "operation"),
    policyVersion: "v1",
  }
  const providerExecutionRef = requireOptionalString(record, "providerExecutionRef", "operation")
  if (providerExecutionRef !== undefined) parsed.providerExecutionRef = providerExecutionRef
  const state = requireString(record, "state", "operation")
  if (!isProviderOperationState(state)) fail("operation.state 非法: " + state)
  parsed.state = state
  if (record.policyVersion !== "v1") fail("operation.policyVersion 未知")
  return parsed
}

export function validateProviderReconciliationRecordStrict(value: unknown): ProviderReconciliationRecord {
  if (!isPlainObject(value)) fail("reconciliation record 必须是对象")
  rejectUnknownKeys(value, ALLOWED_RECORD_KEYS, "reconciliation record")
  if (value.version !== PROVIDER_RECONCILIATION_STORE_VERSION) fail("reconciliation record version 未知")
  const record = value
  const previousState = requireString(record, "previousState", "reconciliation record")
  if (!isProviderOperationState(previousState)) fail("reconciliation record.previousState 非法: " + previousState)
  if (record.policyVersion !== "v1") fail("reconciliation record.policyVersion 未知")
  return {
    version: PROVIDER_RECONCILIATION_STORE_VERSION,
    operationId: requireString(record, "operationId", "reconciliation record"),
    seq: requirePositiveInt(record, "seq", "reconciliation record"),
    previousState: previousState as ProviderOperationState,
    reconciliationResult: parseTruth(record["reconciliationResult"], "reconciliation record"),
    evidence: parseEvidence(record["evidence"], "reconciliation record"),
    reconciledAt: requireString(record, "reconciledAt", "reconciliation record"),
    policyVersion: "v1",
  }
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

/** Operation 当前状态(identity 权威;每 operationId 一个文件)。 */
export class ProviderOperationStore {
  constructor(private readonly root: string) {}

  private pathFor(operationId: string): string {
    return safeJoin(this.root, "operations", operationId + ".json")
  }

  async saveRecord(record: ProviderOperationRecord): Promise<void> {
    await atomicWriteJson(this.pathFor(record.operationId), record)
  }

  async loadRecord(operationId: string): Promise<ProviderOperationRecord | null> {
    const value = await readJsonFile<unknown>(this.pathFor(operationId))
    if (value === null) return null
    return validateProviderOperationStrict(value)
  }

  async listRecords(): Promise<ProviderOperationRecord[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "operations")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("provider operations 目录读取失败", "store-io")
    }
    const records: ProviderOperationRecord[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const value = await readJsonFile<unknown>(safeJoin(dir, name))
      if (value !== null) records.push(validateProviderOperationStrict(value))
    }
    return records
  }
}

/**
 * Append-only 对账日志:每 operationId 一个数组文件,只追加新记录。
 * 绝不改写/删除既有记录(append-only 是结构保证,不是约定)。
 */
export class ProviderReconciliationStore {
  constructor(private readonly root: string) {}

  private pathFor(operationId: string): string {
    return safeJoin(this.root, "reconciliations", operationId + ".json")
  }

  async appendRecord(record: ProviderReconciliationRecord): Promise<void> {
    const filePath = this.pathFor(record.operationId)
    const existing = await readJsonFile<unknown>(filePath)
    const records: ProviderReconciliationRecord[] = Array.isArray(existing)
      ? (existing as unknown[]).map((v) => validateProviderReconciliationRecordStrict(v))
      : []
    records.push(validateProviderReconciliationRecordStrict(record))
    await atomicWriteJson(filePath, records)
  }

  /** 读取某 operation 的全部对账记录(seq 升序)。 */
  async loadRecords(operationId: string): Promise<ProviderReconciliationRecord[]> {
    const value = await readJsonFile<unknown>(this.pathFor(operationId))
    if (value === null) return []
    if (!Array.isArray(value)) throw new DurableStoreError("provider reconciliation 日志损坏", "store-corrupt")
    return value.map((v) => validateProviderReconciliationRecordStrict(v))
  }
}