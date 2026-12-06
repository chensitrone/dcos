import type { HarnessEvidence, HarnessExecutionStatus } from "@/lib/harness/types"
import type { DurableCrashPoint } from "@/lib/harness/callback/durable/types"

/** Callback 协议版本（首版固定为 1；未知版本必须 fail-closed）。 */
export const HARNESS_CALLBACK_PROTOCOL_VERSION = 1

export const HARNESS_CALLBACK_RESULT_STATUSES = ["succeeded", "failed", "canceled"] as const
export type HarnessCallbackResultStatus = (typeof HARNESS_CALLBACK_RESULT_STATUSES)[number]

/** 安全关键字段：callback 一律不允许携带治理/终审语义。 */
export const HARNESS_CALLBACK_FORBIDDEN_FIELDS = [
  "verdict",
  "approved",
  "done",
  "reviewApproved",
  "permissionGranted",
  "nextStatus",
] as const

/**
 * 最小版本化 callback envelope（V1）。
 * integrity.signature 是对 canonical bytes 的 HMAC-SHA256（execution-scoped secret）。
 */
export type HarnessCallbackEnvelopeV1 = {
  version: 1

  callbackId: string
  executionId: string

  runtime: {
    provider: "deepseek-harness"
    version?: string
  }

  result: {
    status: HarnessCallbackResultStatus
    exitCode?: number | null
    summary?: string
  }

  evidence?: HarnessEvidence[]

  sentAt: string

  idempotencyKey: string

  integrity: {
    algorithm: "hmac-sha256"
    signature: string
  }
}

/** Execution-scoped 验证上下文；secret 只用于 HMAC，绝不进入日志/body/evidence。 */
export type HarnessCallbackVerificationContext = {
  executionId: string
  secret: string
  runtimeProvider: string
  /** 由授权方预置的 DCOS execution mapping 来源。 */
  dcosTaskId: string
  projectId: string
  createdAt: string
}

/** Callback ingest 结果分类（transport/ingest 状态，不是业务治理状态）。 */
export type HarnessCallbackIngestStatus =
  | "accepted"
  | "duplicate"
  | "conflict"
  | "rejected"

export type HarnessCallbackRejectCode =
  | "malformed"
  | "unsupported_callback_version"
  | "body_too_large"
  | "unknown_execution"
  | "invalid_timestamp"
  | "expired_callback"
  | "future_callback"
  | "runtime_mismatch"
  | "invalid_signature"
  | "idempotency_conflict"
  | "forbidden_field"
  | "invalid_evidence"

export type HarnessCallbackIngestOutcome = {
  status: HarnessCallbackIngestStatus
  code?: HarnessCallbackRejectCode
  reason?: string
  executionId?: string
  /** 首次 accepted 时为 true；duplicate 为 false。 */
  processed?: boolean
  governanceEffect?: string
  auditSummary?: {
    callbackId: string
    executionId: string
    runtime: string
    receivedAt: string
    authentication: "verified"
    idempotency: "first" | "duplicate"
    resultStatus: HarnessCallbackResultStatus
    governanceEffect: string
  }
}

/** Execution 记录（DCOS 侧权威映射来源）；callback 只能引用，不能创建/改写。 */
export type HarnessCallbackExecutionRecord = {
  executionId: string
  dcosTaskId: string
  projectId: string
  runtimeProvider: string
  secret: string
  createdAt: string
  state: "active" | "retired"
}

/** execution-scoped secret store（Pilot：ephemeral in-memory）。 */
export interface HarnessCallbackSecretStore {
  issue(executionId: string, options?: { dcosTaskId?: string; projectId?: string; runtimeProvider?: string }): Promise<HarnessCallbackExecutionRecord>
  getVerificationContext(executionId: string): Promise<HarnessCallbackVerificationContext | null>
  retire(executionId: string): Promise<void>
}

/** 幂等存储（Pilot：in-memory；key = executionId|idempotencyKey）。 */
export interface HarnessCallbackIdempotencyStore {
  /** 返回已记录的证据 digest；无记录返回 null。 */
  get(executionId: string, idempotencyKey: string): Promise<string | null>
  /** 原子 claim；返回 true=首次写入，false=已存在。 */
  claim(executionId: string, idempotencyKey: string, evidenceDigest: string): Promise<boolean>
}

/** Callback 处理器依赖注入。 */
export type HarnessCallbackProcessorDeps = {
  lookupExecution: (executionId: string) => Promise<HarnessCallbackExecutionRecord | null>
  idempotency: HarnessCallbackIdempotencyStore
  /** 复用既有 result-policy 的适配函数；由上层提供真实 planHarnessResultIngestion。 */
  planGovernance: (input: {
    executionId: string
    dcosTaskId: string
    projectId: string
    status: HarnessExecutionStatus
    evidence: HarnessEvidence[]
    outputSummary?: string
  }) => Promise<HarnessCallbackGovernancePlan>
  now?: () => Date
  replayWindowMs?: number
  /** 二阶段 finalize(持久化 applied 状态);缺失时降级为纯内存语义。 */
  finalizeCallback?: (input: {
    executionId: string
    idempotencyKey: string
    callbackId: string
    resultStatus: HarnessCallbackResultStatus
    governanceEffect: string
    acceptedAt: string
  }) => Promise<void>
  /** crash 注入点(仅测试)。 */
  injectCrash?: (point: DurableCrashPoint) => void
}

export type HarnessCallbackGovernancePlan = {
  requestedCourtBoardStatus: string
  accepted: boolean
  reason: string
  governanceEffect: string
}
