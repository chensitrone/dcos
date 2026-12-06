/**
 * DCOS-PROVIDER-RECONCILIATION-1 对账策略:纯函数 / deterministic / 无 IO。
 * - operationId 确定性:SHA-256(ticketId | executionId | provider | policyVersion)
 * - 状态机严格有限;非法迁移 fail closed
 * - ProviderTruth 分类(completed/failed/running/unknown)
 * - 查询超时 → unknown(绝不 failed)(RULE-RECON-001)
 * - 证据 digest:防篡改控制面事实(不含 prompt/secret/raw output)
 */
import { createHash } from "node:crypto"
import {
  PROVIDER_RECONCILIATION_POLICY_VERSION,
  type ProviderOperationRef,
  type ProviderOperationState,
  type ProviderReconciliationEvidence,
  type ProviderTruth,
} from "@/lib/provider-reconciliation/types"

/** 确定性 operationId:同一 ticket+execution+provider 唯一。 */
export function operationIdFor(input: {
  ticketId: string
  executionId: string
  provider: string
  policyVersion?: string
}): string {
  return createHash("sha256")
    .update([input.ticketId, input.executionId, input.provider, input.policyVersion ?? PROVIDER_RECONCILIATION_POLICY_VERSION].join("|"))
    .digest("hex")
}

export const PROVIDER_OPERATION_STATES: ReadonlySet<string> = new Set([
  "requested", "admitted", "started", "provider_unknown",
  "reconciliation_pending", "completed", "failed", "cancelled",
])

export function isProviderOperationState(value: string): value is ProviderOperationState {
  return PROVIDER_OPERATION_STATES.has(value)
}

/** 终态:不可再对账。 */
export const PROVIDER_TERMINAL_STATES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"])

export function isProviderTerminalState(state: string): boolean {
  return PROVIDER_TERMINAL_STATES.has(state)
}

/** 可对账状态:provider_unknown / reconciliation_pending(不确定,等查询)。 */
export function isReconcilableProviderState(state: string): boolean {
  return state === "provider_unknown" || state === "reconciliation_pending"
}

/** 合法状态迁移表。 */
export const PROVIDER_STATE_TRANSITIONS: Record<string, ReadonlySet<string>> = {
  requested: new Set(["admitted", "cancelled"]),
  admitted: new Set(["started", "cancelled"]),
  started: new Set(["provider_unknown", "completed", "failed", "cancelled"]),
  provider_unknown: new Set(["reconciliation_pending", "completed", "failed", "cancelled"]),
  reconciliation_pending: new Set(["provider_unknown", "completed", "failed", "cancelled"]),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
}

/** 状态迁移合法性(fail closed:未声明即非法)。 */
export function canTransitionProviderState(from: string, to: string): boolean {
  const allowed = PROVIDER_STATE_TRANSITIONS[from]
  if (!allowed) return false
  return allowed.has(to)
}

/** ProviderTruth 分类:completed/failed/running/unknown 之外一律拒绝。 */
export const PROVIDER_TRUTH_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "running", "unknown"])

export function isProviderTruth(value: unknown): value is ProviderTruth {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record["status"] === "string" && PROVIDER_TRUTH_STATUSES.has(record["status"])
}

/**
 * 查询超时/失败 → unknown,绝不 failed(RULE-RECON-001)。
 * RULE-RECON-003:provider query before guessing——未知必须保留为未知,禁止 retry-overwrite。
 */
export function unknownTruth(detail: string): ProviderTruth {
  return { status: "unknown", detail }
}

/**
 * 证据 digest:sha256(provider | queriedAt | operationId | providerExecutionRef | truth status | detail | rawEvidenceRef)。
 * 不含 prompt/secret/raw output;只覆盖防篡改对账事实。
 */
export function providerReconciliationDigest(input: {
  provider: string
  queriedAt: string
  operationRef: ProviderOperationRef
  truth: ProviderTruth
  rawEvidenceRef?: string
}): string {
  return createHash("sha256")
    .update([
      input.provider,
      input.queriedAt,
      input.operationRef.operationId,
      input.operationRef.executionId,
      input.operationRef.ticketId,
      input.operationRef.provider,
      input.operationRef.providerExecutionRef ?? "",
      input.truth.status,
      input.truth.detail ?? "",
      input.truth.providerExecutionRef ?? "",
      input.rawEvidenceRef ?? "",
    ].join("|"))
    .digest("hex")
}

/** 构建对账 evidence(operationRef 内嵌完整 operation identity 链)。 */
export function buildProviderEvidence(input: {
  provider: string
  queriedAt: string
  operationRef: ProviderOperationRef
  truth: ProviderTruth
  rawEvidenceRef?: string
}): ProviderReconciliationEvidence {
  return {
    provider: input.provider,
    queriedAt: input.queriedAt,
    operationRef: { ...input.operationRef },
    responseDigest: providerReconciliationDigest(input),
    ...(input.rawEvidenceRef !== undefined ? { rawEvidenceRef: input.rawEvidenceRef } : {}),
  }
}

