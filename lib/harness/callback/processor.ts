import { callbackSemanticDigest } from "@/lib/harness/callback/canonicalize"
import { verifyCallbackSignature } from "@/lib/harness/callback/sign"
import {
  HARNESS_CALLBACK_FORBIDDEN_FIELDS,
  HARNESS_CALLBACK_RESULT_STATUSES,
  type HarnessCallbackEnvelopeV1,
  type HarnessCallbackIngestOutcome,
  type HarnessCallbackProcessorDeps,
  type HarnessCallbackRejectCode,
} from "@/lib/harness/callback/types"
import type { HarnessEvidence } from "@/lib/harness/types"

const DEFAULT_REPLAY_WINDOW_MS = 5 * 60 * 1000
const MAX_STRING_LENGTH = 4_096
const MAX_EVIDENCE_ITEMS = 64

function reject(code: HarnessCallbackRejectCode, reason: string): HarnessCallbackIngestOutcome {
  return { status: "rejected", code, reason }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function boundedString(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null
  if (value.length > MAX_STRING_LENGTH) return null
  return value
}

/** 严格 schema 校验并返回 V1 envelope;失败返回 reject 分类。 */
function parseEnvelope(input: unknown): HarnessCallbackEnvelopeV1 | { reject: HarnessCallbackIngestOutcome } {
  if (!isPlainObject(input)) return { reject: reject("malformed", "callback body 必须是 JSON object。") }
  const body = input

  // 安全关键字段一律拒绝(不进入 evidence pipeline)
  for (const field of HARNESS_CALLBACK_FORBIDDEN_FIELDS) {
    if (field in body) return { reject: reject("forbidden_field", "callback 携带安全关键字段: " + field) }
  }

  // 严格 allowlist:顶层只接受协议字段;reasoning/hiddenState/opaqueState 等一律拒绝
  const ALLOWED_ENVELOPE_KEYS = ["version", "callbackId", "executionId", "runtime", "result", "evidence", "sentAt", "idempotencyKey", "integrity"]
  for (const key of Object.keys(body)) {
    if (!ALLOWED_ENVELOPE_KEYS.includes(key)) {
      return { reject: reject("malformed", "callback 含未知字段: " + key) }
    }
  }
  const ALLOWED_RUNTIME_KEYS = ["provider", "version"]
  const ALLOWED_RESULT_KEYS = ["status", "exitCode", "summary"]
  const ALLOWED_INTEGRITY_KEYS = ["algorithm", "signature"]
  for (const key of Object.keys((body.runtime as Record<string, unknown>) ?? {})) {
    if (!ALLOWED_RUNTIME_KEYS.includes(key)) return { reject: reject("malformed", "runtime 含未知字段: " + key) }
  }
  for (const key of Object.keys((body.result as Record<string, unknown>) ?? {})) {
    if (!ALLOWED_RESULT_KEYS.includes(key)) return { reject: reject("malformed", "result 含未知字段: " + key) }
  }
  for (const key of Object.keys((body.integrity as Record<string, unknown>) ?? {})) {
    if (!ALLOWED_INTEGRITY_KEYS.includes(key)) return { reject: reject("malformed", "integrity 含未知字段: " + key) }
  }

  if (body.version !== 1) return { reject: reject("unsupported_callback_version", "仅支持 version=1。") }

  const callbackId = boundedString(body.callbackId)
  const executionId = boundedString(body.executionId)
  const sentAt = boundedString(body.sentAt)
  const idempotencyKey = boundedString(body.idempotencyKey)
  if (!callbackId || !executionId || !sentAt || !idempotencyKey) {
    return { reject: reject("malformed", "缺少必填字符串字段。") }
  }

  if (!isPlainObject(body.runtime)) return { reject: reject("malformed", "runtime 必须是对象。") }
  const provider = boundedString((body.runtime as Record<string, unknown>).provider)
  if (!provider) return { reject: reject("malformed", "缺少 runtime.provider。") }
  const runtimeVersion = typeof (body.runtime as Record<string, unknown>).version === "string"
    ? (body.runtime as Record<string, unknown>).version as string
    : undefined

  if (!isPlainObject(body.result)) return { reject: reject("malformed", "result 必须是对象。") }
  const resultRecord = body.result as Record<string, unknown>
  const status = resultRecord.status
  if (typeof status !== "string" || !(HARNESS_CALLBACK_RESULT_STATUSES as readonly string[]).includes(status)) {
    return { reject: reject("malformed", "未知 result.status。") }
  }
  const exitCode = resultRecord.exitCode === undefined || resultRecord.exitCode === null
    ? undefined
    : typeof resultRecord.exitCode === "number" && Number.isInteger(resultRecord.exitCode)
      ? resultRecord.exitCode
      : (() => { throw new Error("exitCode-invalid") })()
  if (exitCode === undefined && resultRecord.exitCode !== undefined && resultRecord.exitCode !== null) {
    return { reject: reject("malformed", "exitCode 必须是非负整数。") }
  }
  const summary = typeof resultRecord.summary === "string" ? (boundedString(resultRecord.summary) ?? undefined) : undefined
  if (resultRecord.summary !== undefined && summary === null) {
    return { reject: reject("malformed", "result.summary 超长或非法。") }
  }

  const evidence = parseEvidence(body.evidence)
  if (evidence === null) return { reject: reject("invalid_evidence", "evidence 结构非法。") }

  if (!isPlainObject(body.integrity)) return { reject: reject("malformed", "integrity 必须是对象。") }
  const integrity = body.integrity as Record<string, unknown>
  if (integrity.algorithm !== "hmac-sha256") return { reject: reject("malformed", "仅支持 hmac-sha256。") }
  const signature = boundedString(integrity.signature)
  if (!signature) return { reject: reject("malformed", "缺少 integrity.signature。") }

  const envelope: HarnessCallbackEnvelopeV1 = {
    version: 1,
    callbackId,
    executionId,
    runtime: { provider: provider as "deepseek-harness", version: runtimeVersion },
    result: { status: status as "succeeded" | "failed" | "canceled", exitCode, summary },
    evidence,
    sentAt,
    idempotencyKey,
    integrity: { algorithm: "hmac-sha256", signature },
  }
  return envelope
}

function parseEvidence(input: unknown): HarnessEvidence[] | null {
  if (input === undefined) return []
  if (!Array.isArray(input)) return null
  if (input.length > MAX_EVIDENCE_ITEMS) return null
  const out: HarnessEvidence[] = []
  for (const item of input) {
    if (!isPlainObject(item)) return null
    const type = boundedString(item.type)
    const summary = boundedString(item.summary)
    if (!type || !summary) return null
    out.push({
      type: type as HarnessEvidence["type"],
      summary,
      trustLevel: typeof item.trustLevel === "string" ? item.trustLevel as HarnessEvidence["trustLevel"] : undefined,
      uri: typeof item.uri === "string" && item.uri.length <= 2048 ? item.uri : undefined,
      metadata: isPlainObject(item.metadata) ? item.metadata : undefined,
    })
  }
  return out
}

/**
 * Callback 处理主流程(严格顺序)。未认证 payload 不会先产生任何副作用。
 */
export async function processHarnessCallback(
  input: unknown,
  deps: HarnessCallbackProcessorDeps,
): Promise<HarnessCallbackIngestOutcome> {
  const now = (deps.now ?? (() => new Date()))()
  const windowMs = deps.replayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS

  const parsed = parseEnvelope(input)
  if ("reject" in parsed) return parsed.reject
  const envelope = parsed

  const record = await deps.lookupExecution(envelope.executionId)
  if (!record) return reject("unknown_execution", "executionId 不存在;callback 无反向建单权。")

  const sentAtMs = Date.parse(envelope.sentAt)
  if (Number.isNaN(sentAtMs)) return reject("invalid_timestamp", "sentAt 无法解析。")
  const skew = sentAtMs - now.getTime()
  if (skew > windowMs) return reject("future_callback", "callback 时间戳超出未来窗口。")
  if (skew < -windowMs) return reject("expired_callback", "callback 超出 replay 窗口。")

  if (envelope.runtime.provider !== record.runtimeProvider) {
    return reject("runtime_mismatch", "callback runtime.provider 与 execution 绑定不一致。")
  }

  if (!verifyCallbackSignature(envelope, record.secret)) {
    return reject("invalid_signature", "callback 签名验证失败。")
  }

  const digest = callbackSemanticDigest(envelope)
  const existing = await deps.idempotency.get(envelope.executionId, envelope.idempotencyKey)
  if (existing !== null) {
    if (existing === digest) {
      return { status: "duplicate", reason: "相同 executionId+idempotencyKey+digest 已处理;no-op。", executionId: envelope.executionId, processed: false }
    }
    return reject("idempotency_conflict", "相同 idempotencyKey 但 payload 不同;拒绝。")
  }

  const evidence = (envelope.evidence ?? []).map((item) => ({
    ...item,
    trustLevel: item.trustLevel ?? "observed",
  }))

  // 13. 原子记录(二阶段):先 durable claim,再 effect,再 finalize
  //      crash 窗口:after_claim / before_effect / after_effect / before_finalize
  const claimed = await deps.idempotency.claim(envelope.executionId, envelope.idempotencyKey, digest)
  if (!claimed) {
    return { status: "duplicate", reason: "并发重复投递;no-op。", executionId: envelope.executionId, processed: false }
  }
  deps.injectCrash?.("after_claim")
  deps.injectCrash?.("before_effect")

  // effect 在 durable claim 之后才发生(claim 是序列化点)
  const plan = await deps.planGovernance({
    executionId: envelope.executionId,
    dcosTaskId: record.dcosTaskId,
    projectId: record.projectId,
    status: envelope.result.status,
    evidence,
    outputSummary: envelope.result.summary,
  })

  if (!plan.accepted) {
    return { status: "rejected", code: "malformed", reason: "governance 拒绝: " + plan.reason, executionId: envelope.executionId }
  }

  deps.injectCrash?.("after_effect")
  deps.injectCrash?.("before_finalize")
  if (deps.finalizeCallback) {
    await deps.finalizeCallback({
      executionId: envelope.executionId,
      idempotencyKey: envelope.idempotencyKey,
      callbackId: envelope.callbackId,
      resultStatus: envelope.result.status,
      governanceEffect: plan.governanceEffect,
      acceptedAt: now.toISOString(),
    })
  }

  return {
    status: "accepted",
    executionId: envelope.executionId,
    processed: true,
    governanceEffect: plan.governanceEffect,
    auditSummary: {
      callbackId: envelope.callbackId,
      executionId: envelope.executionId,
      runtime: envelope.runtime.provider,
      receivedAt: now.toISOString(),
      authentication: "verified",
      idempotency: "first",
      resultStatus: envelope.result.status,
      governanceEffect: plan.governanceEffect,
    },
  }
}