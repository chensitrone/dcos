import { DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { HARNESS_CALLBACK_DURABLE_STORE_VERSION, type DurableCallbackExecutionContext, type DurableCallbackRecord, type DurableCallbackStoreManifest } from "@/lib/harness/callback/durable/types"

/**
 * Durable State Firewall:严格 allowlist schema。
 * 原则:允许什么,而不是枚举禁止什么。
 * 任何不在 allowlist 的字段(哪怕叫 reasoning / hiddenState / opaqueState / encryptedBlock)
 * 一律 fail-closed——拒绝读取/拒绝启动,绝不静默保存或忽略。
 */

export const ALLOWED_EXECUTION_CONTEXT_KEYS = [
  "version", "executionId", "dcosTaskId", "projectId", "runtimeProvider",
  "callbackSecret", "issuedAt", "expiresAt", "state",
] as const

export const ALLOWED_CALLBACK_RECORD_KEYS = [
  "version", "executionId", "idempotencyKey", "callbackId", "semanticDigest",
  "resultStatus", "governanceEffect", "state", "acceptedAt", "finalizedAt",
] as const

export const ALLOWED_MANIFEST_KEYS = ["storeVersion", "instanceType", "createdAt"] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("durable state schema 校验失败: " + label, "store-corrupt")
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!(allowed as readonly string[]).includes(key)) {
      fail(label + " 含未授权字段: " + key)
    }
  }
}

function requireString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value as string
}

/** execution context 严格校验:未知字段、缺字段、非法枚举均 fail-closed。 */
export function validateExecutionContextStrict(value: unknown): DurableCallbackExecutionContext {
  if (!isPlainObject(value)) fail("execution context 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_EXECUTION_CONTEXT_KEYS, "execution context")
  if (record.version !== HARNESS_CALLBACK_DURABLE_STORE_VERSION) fail("execution context version 未知")
  requireString(record, "executionId", "execution context")
  requireString(record, "dcosTaskId", "execution context")
  requireString(record, "projectId", "execution context")
  requireString(record, "runtimeProvider", "execution context")
  requireString(record, "callbackSecret", "execution context")
  requireString(record, "issuedAt", "execution context")
  if (record.state !== "active" && record.state !== "retired") fail("execution context.state 非法")
  if (record.expiresAt !== undefined && typeof record.expiresAt !== "string") fail("execution context.expiresAt 非法")
  return record as unknown as DurableCallbackExecutionContext
}

/** callback record 严格校验。 */
export function validateCallbackRecordStrict(value: unknown): DurableCallbackRecord {
  if (!isPlainObject(value)) fail("callback record 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_CALLBACK_RECORD_KEYS, "callback record")
  if (record.version !== HARNESS_CALLBACK_DURABLE_STORE_VERSION) fail("callback record version 未知")
  requireString(record, "executionId", "callback record")
  requireString(record, "idempotencyKey", "callback record")
  requireString(record, "callbackId", "callback record")
  const digest = requireString(record, "semanticDigest", "callback record")
  if (!/^[0-9a-f]{64}$/.test(digest)) fail("callback record.semanticDigest 非法")
  if (record.resultStatus !== "succeeded" && record.resultStatus !== "failed" && record.resultStatus !== "canceled") fail("callback record.resultStatus 非法")
  if (record.governanceEffect !== "review_pending" && record.governanceEffect !== "blocked") fail("callback record.governanceEffect 非法")
  if (record.state !== "claimed" && record.state !== "applied") fail("callback record.state 非法")
  requireString(record, "acceptedAt", "callback record")
  if (record.finalizedAt !== undefined && typeof record.finalizedAt !== "string") fail("callback record.finalizedAt 非法")
  return record as unknown as DurableCallbackRecord
}

/** manifest 严格校验。 */
export function validateManifestStrict(value: unknown): DurableCallbackStoreManifest {
  if (!isPlainObject(value)) fail("manifest 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_MANIFEST_KEYS, "manifest")
  if (record.storeVersion !== HARNESS_CALLBACK_DURABLE_STORE_VERSION) {
    throw new DurableStoreError("durable store 版本未知: " + String(record.storeVersion), "store-version")
  }
  requireString(record, "instanceType", "manifest")
  requireString(record, "createdAt", "manifest")
  return record as unknown as DurableCallbackStoreManifest
}