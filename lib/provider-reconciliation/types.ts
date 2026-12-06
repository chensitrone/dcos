/**
 * DCOS-PROVIDER-RECONCILIATION-1:让 uncertainty 有真实来源可查询。
 *
 * 核心链路:Execution Intent → Operation ID → Provider Reference → Provider Query → Reconciliation Decision。
 * 目的:当 dispatch 停在 started + 无结果(outcome_uncertain)时,DCOS 不能编故事;
 * 只能通过 operationId → provider adapter 向真实 provider 查询真相,并以 append-only 记录对账事实。
 *
 * 不变式(RULE-RECON-001..004):
 *   - RULE-RECON-001 Timeout≠Failure:查询超时只产出 provider_unknown,永不产出 failed。
 *   - RULE-RECON-002 actor assertion ≠ provider truth:操作员断言永远不能变成 provider 查询结果。
 *   - RULE-RECON-003 provider query before guessing:必须先 operationId → adapter → query,禁止 retry-overwrite。
 *   - RULE-RECON-004 append-only:reconciliation 记录只追加(previousState/reconciliationResult/reconciledAt),
 *     绝不改写历史;Operation 当前状态记录单独演进。
 *
 * V1 明确不做:auto-retry、compensating transactions、多 provider 全局一致、exactly-once 声明、
 * 修改 provider 内部状态、删除 uncertainty 状态。
 */

export const PROVIDER_RECONCILIATION_POLICY_VERSION = "v1"
export const PROVIDER_RECONCILIATION_STORE_VERSION = 1
export const PROVIDER_OPERATION_STORE_VERSION = 1

/** 错误码:该 provider 无 reconciliation adapter(不伪造查询)。 */
export const UNSUPPORTED_PROVIDER_RECONCILIATION = "UNSUPPORTED_PROVIDER_RECONCILIATION"

/** Operation 状态机(工单规范指定)。 */
export type ProviderOperationState =
  | "requested"
  | "admitted"
  | "started"
  | "provider_unknown"
  | "reconciliation_pending"
  | "completed"
  | "failed"
  | "cancelled"

/** Operation Identity:操作身份。 */
export type ProviderOperationRef = {
  operationId: string
  executionId: string
  ticketId: string
  provider: string
  /** provider 侧真实执行引用(Rakazo runId 等;无则不存)。 */
  providerExecutionRef?: string
}

/** ProviderTruth:provider 查询返回的事实(不是 actor 断言)。 */
export type ProviderTruth = {
  status: "completed" | "failed" | "running" | "unknown"
  detail?: string
  /** provider 返回的原始执行引用(与 operation 的 providerExecutionRef 可能不同步更新)。 */
  providerExecutionRef?: string
}

/** Provider Reconciler 接口:queryStatus 是唯一 provider 事实通道。 */
export interface ProviderReconciler {
  readonly providerId: string
  queryStatus(operation: ProviderOperationRef): Promise<ProviderTruth>
}

/** 对账 evidence(工单规范字段):provider/queriedAt/operationRef/responseDigest/rawEvidenceRef。 */
export type ProviderReconciliationEvidence = {
  provider: string
  queriedAt: string
  operationRef: ProviderOperationRef
  /** 对账事实 digest(sha256,防篡改的控制面事实)。 */
  responseDigest: string
  /** provider 原始响应锚点(有 provider 原生执行引用则存)。 */
  rawEvidenceRef?: string
}

/** 追加式对账记录(append-only;绝不改写既有记录)。 */
export type ProviderReconciliationRecord = {
  version: 1
  operationId: string
  seq: number
  /** 对账发起时的 operation 状态(事实前提)。 */
  previousState: ProviderOperationState
  /** provider 查询返回的事实。 */
  reconciliationResult: ProviderTruth
  evidence: ProviderReconciliationEvidence
  reconciledAt: string
  policyVersion: "v1"
}

/** Operation 当前状态记录(identity + 当前状态;历史在对账记录里 append-only)。 */
export type ProviderOperationRecord = {
  version: 1
  operationId: string
  executionId: string
  ticketId: string
  provider: string
  providerExecutionRef?: string
  state: ProviderOperationState
  createdAt: string
  updatedAt: string
  policyVersion: "v1"
}

export type ProviderReconciliationResult =
  | { kind: "reconciled"; operation: ProviderOperationRecord; record: ProviderReconciliationRecord; truth: ProviderTruth }
  | { kind: "already_terminal"; operation: ProviderOperationRecord; detail: string }
  | { kind: "unsupported_provider"; code: "UNSUPPORTED_PROVIDER_RECONCILIATION"; detail: string; operation: ProviderOperationRecord }
  | { kind: "query_failed"; detail: string; operation: ProviderOperationRecord; nextState: ProviderOperationState }
  | { kind: "operation_not_found"; detail: string }
  | { kind: "not_reconcilable"; detail: string; operation: ProviderOperationRecord }
  | { kind: "store_unavailable"; detail: string }

