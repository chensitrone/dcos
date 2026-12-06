/**
 * DCOS-PROVIDER-RECONCILIATION-1 reconcile 服务:受控、幂等、可审计、append-only。
 *
 * 流程:
 *   operationId → operation record(必须 provider_unknown / reconciliation_pending)
 *   → ProviderOperationRef(operationId/executionId/ticketId/provider/providerExecutionRef)
 *   → provider adapter queryStatus(带超时)→ ProviderTruth
 *   → 追加 reconciliation record(previousState/reconciliationResult/evidence/reconciledAt)
 *   → 按 truth 迁移状态(completed/failed 终态;running/unknown/timeout → provider_unknown;query error → reconciliation_pending)
 *
 * 不变式:
 *   - 只有 provider_unknown / reconciliation_pending 可对账;终态幂等 no-op
 *   - 查询超时 → unknown,绝不 failed(RULE-RECON-001)
 *   - actor assertion 永远不能成为 provider result(本服务只接受 provider query 输出)
 *   - append-only:历史绝不改写;operation 当前状态单独演进
 *   - 无 adapter → UNSUPPORTED_PROVIDER_RECONCILIATION(不伪造)
 */
import { PROVIDER_RECONCILIATION_POLICY_VERSION, UNSUPPORTED_PROVIDER_RECONCILIATION, type ProviderOperationRecord, type ProviderOperationRef, type ProviderReconciliationRecord, type ProviderReconciliationResult, type ProviderReconciler, type ProviderTruth } from "@/lib/provider-reconciliation/types"
import { buildProviderEvidence, canTransitionProviderState, operationIdFor, providerReconciliationDigest, unknownTruth } from "@/lib/provider-reconciliation/policy"
import { ProviderOperationStore, ProviderReconciliationStore } from "@/lib/provider-reconciliation/store"
import { UnsupportedProviderReconciler, createProviderReconciler } from "@/lib/provider-reconciliation/adapters"

export type ProviderReconcileDeps = {
  operations: ProviderOperationStore
  reconciliation: ProviderReconciliationStore
  /** adapter 解析(测试可注入;默认注册表)。 */
  resolveReconciler?: (providerId: string) => ProviderReconciler
  now?: () => Date
  /** provider 查询超时(默认 15s)。 */
  queryTimeoutMs?: number
}

export type RegisterOperationInput = {
  executionId: string
  ticketId: string
  provider: string
  providerExecutionRef?: string
  /** 初始状态:默认 requested;admission 通过后 → admitted。 */
  state?: "requested" | "admitted"
  now?: () => Date
}

export type ReconcileProviderInput = {
  operationId: string
  now?: () => Date
}

export function createProviderReconciliationService(deps: ProviderReconcileDeps) {
  const resolveReconciler = deps.resolveReconciler ?? createProviderReconciler
  const queryTimeoutMs = deps.queryTimeoutMs ?? 15_000

  /** operationId 确定性派生(与 operationIdFor 一致)。 */
  function operationIdForInput(input: RegisterOperationInput): string {
    return operationIdFor({ ticketId: input.ticketId, executionId: input.executionId, provider: input.provider })
  }

  /** 注册 operation(requested;admission 通过后 admitOperation)。幂等:已存在 → 返回既有。 */
  async function registerOperation(input: RegisterOperationInput): Promise<ProviderOperationRecord> {
    const now = input.now ?? deps.now ?? (() => new Date())
    const ts = now().toISOString()
    const operationId = operationIdForInput(input)
    const existing = await deps.operations.loadRecord(operationId)
    if (existing) return existing
    const record: ProviderOperationRecord = {
      version: 1,
      operationId,
      executionId: input.executionId,
      ticketId: input.ticketId,
      provider: input.provider,
      ...(input.providerExecutionRef !== undefined ? { providerExecutionRef: input.providerExecutionRef } : {}),
      state: input.state ?? "requested",
      createdAt: ts,
      updatedAt: ts,
      policyVersion: PROVIDER_RECONCILIATION_POLICY_VERSION,
    }
    await deps.operations.saveRecord(record)
    return record
  }

  /** 状态迁移(校验合法性;终态不可再迁移)。 */
  async function transitionOperation(operationId: string, to: string, now?: () => Date): Promise<ProviderOperationRecord> {
    const clock = now ?? deps.now ?? (() => new Date())
    const existing = await deps.operations.loadRecord(operationId)
    if (!existing) throw new Error("operation 不存在: " + operationId)
    if (!canTransitionProviderState(existing.state, to)) {
      throw new Error("非法 operation 状态迁移: " + existing.state + " → " + to)
    }
    const updated: ProviderOperationRecord = {
      ...existing,
      state: to as ProviderOperationRecord["state"],
      updatedAt: clock().toISOString(),
    }
    await deps.operations.saveRecord(updated)
    return updated
  }

  /** admission 通过后:requested → admitted。 */
  async function admitOperation(operationId: string, now?: () => Date): Promise<ProviderOperationRecord> {
    return transitionOperation(operationId, "admitted", now)
  }

  /** dispatch started(provider 调用前)。 */
  async function startOperation(operationId: string, now?: () => Date): Promise<ProviderOperationRecord> {
    return transitionOperation(operationId, "started", now)
  }

  /**
   * 核心:provider reconciliation。
   * started + 无结果 → provider_unknown → query → completed/failed/running/unknown。
   * 追加 append-only 记录;绝不改写历史;绝不 timeout→failed;绝不 actor-assertion→provider_result。
   */
  async function reconcileProviderOperation(input: ReconcileProviderInput): Promise<ProviderReconciliationResult> {
    const now = input.now ?? deps.now ?? (() => new Date())
    const ts = now().toISOString()
    let operation: ProviderOperationRecord | null
    try {
      operation = await deps.operations.loadRecord(input.operationId)
    } catch (error) {
      return { kind: "store_unavailable", detail: "provider operation store 读取失败: " + String((error as Error).message) }
    }
    if (!operation) return { kind: "operation_not_found", detail: "operation 不存在: " + input.operationId }

    // 终态幂等 no-op
    if (["completed", "failed", "cancelled"].includes(operation.state)) {
      return { kind: "already_terminal", operation, detail: "operation 已处于终态 " + operation.state + ",幂等跳过。" }
    }
    // 只允许不确定状态对账
    if (operation.state !== "provider_unknown" && operation.state !== "reconciliation_pending") {
      return { kind: "not_reconcilable", operation, detail: "operation.state=" + operation.state + ";只有 provider_unknown/reconciliation_pending 可对账(先 started + 无结果 → provider_unknown)。" }
    }

    // adapter:无 adapter → unsupported(不伪造)
    let reconciler: ProviderReconciler
    try {
      reconciler = resolveReconciler(operation.provider)
    } catch (error) {
      return { kind: "store_unavailable", detail: "provider reconciler 解析失败: " + String((error as Error).message) }
    }
    if (reconciler instanceof UnsupportedProviderReconciler) {
      return {
        kind: "unsupported_provider",
        code: UNSUPPORTED_PROVIDER_RECONCILIATION,
        detail: "provider " + operation.provider + " 无 reconciliation adapter;拒绝伪造查询。",
        operation,
      }
    }

    // ProviderOperationRef(operation identity 链)
    const operationRef: ProviderOperationRef = {
      operationId: operation.operationId,
      executionId: operation.executionId,
      ticketId: operation.ticketId,
      provider: operation.provider,
      ...(operation.providerExecutionRef !== undefined ? { providerExecutionRef: operation.providerExecutionRef } : {}),
    }

    // provider query(带超时);timeout → unknown(绝不 failed)
    let truth: ProviderTruth
    let nextState: "completed" | "failed" | "provider_unknown" | "reconciliation_pending"
    try {
      truth = await withTimeout(reconciler.queryStatus(operationRef), queryTimeoutMs)
    } catch (error) {
      const isTimeout = error instanceof QueryTimeoutError
      truth = unknownTruth(isTimeout ? "provider query 超时(" + queryTimeoutMs + "ms)" : "provider query 失败: " + String((error as Error).message))
      nextState = isTimeout ? "provider_unknown" : "reconciliation_pending"
      // 追加失败查询记录(evidence digest 覆盖 unknown truth;不伪装成功)
      let failedRecord: ProviderReconciliationRecord
      let failedOp: ProviderOperationRecord
      try {
        failedRecord = await appendRecord(operation, truth, ts, operationRef)
        if (nextState !== operation.state) await transitionOperation(operation.operationId, nextState, now)
        failedOp = (await deps.operations.loadRecord(operation.operationId)) ?? operation
      } catch (error) {
        return { kind: "store_unavailable", detail: "provider reconciliation 持久化失败: " + String((error as Error).message) }
      }
      return { kind: "query_failed", detail: truth.detail ?? "query failed", operation: failedOp, nextState }
    }
    if (truth.status === "completed") nextState = "completed"
    else if (truth.status === "failed") nextState = "failed"
    else if (truth.status === "running") nextState = "provider_unknown"
    else nextState = "provider_unknown" // unknown

    let record: ProviderReconciliationRecord
    let updated: ProviderOperationRecord
    try {
      record = await appendRecord(operation, truth, ts, operationRef)
      // 状态未变化(如 running/unknown → 仍是 provider_unknown)不触发非法自迁移
      updated = nextState === operation.state ? operation : await transitionOperation(operation.operationId, nextState, now)
    } catch (error) {
      return { kind: "store_unavailable", detail: "provider reconciliation 持久化失败: " + String((error as Error).message) }
    }
    return { kind: "reconciled", operation: updated, record, truth }
  }

  /** append-only:追加对账记录(previousState = 本次对账发起时的 operation 状态)。 */
  async function appendRecord(
    operation: ProviderOperationRecord,
    truth: ProviderTruth,
    ts: string,
    operationRef: ProviderOperationRef,
  ): Promise<ProviderReconciliationRecord> {
    const queriedAt = ts
    const evidence = buildProviderEvidence({
      provider: operation.provider,
      queriedAt,
      operationRef,
      truth,
      ...(truth.providerExecutionRef !== undefined ? { rawEvidenceRef: truth.providerExecutionRef } : {}),
    })
    const existing = await deps.reconciliation.loadRecords(operation.operationId)
    const record: ProviderReconciliationRecord = {
      version: 1,
      operationId: operation.operationId,
      seq: existing.length + 1,
      previousState: operation.state,
      reconciliationResult: truth,
      evidence,
      reconciledAt: ts,
      policyVersion: PROVIDER_RECONCILIATION_POLICY_VERSION,
    }
    await deps.reconciliation.appendRecord(record)
    return record
  }

  /** 查询 operation 全链(ticket → execution → operation → providerExecutionRef → evidence)。 */
  async function getOperationChain(operationId: string): Promise<{
    operation: ProviderOperationRecord
    records: ProviderReconciliationRecord[]
  } | null> {
    const operation = await deps.operations.loadRecord(operationId)
    if (!operation) return null
    const records = await deps.reconciliation.loadRecords(operationId)
    return { operation, records }
  }

  return {
    registerOperation,
    transitionOperation,
    admitOperation,
    startOperation,
    reconcileProviderOperation,
    getOperationChain,
    operationIdForInput,
  }
}

class QueryTimeoutError extends Error {
  constructor() {
    super("provider query timeout")
    this.name = "QueryTimeoutError"
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new QueryTimeoutError()), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

export { providerReconciliationDigest }