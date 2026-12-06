/**
 * DCOS-EXECUTION-RECONCILIATION-1:不确定执行结果的受控对账与恢复。
 *
 * 原则:
 *   Reconciliation resolves uncertainty. It does not rewrite history.
 *   Reconciliation is not retry / fallback / verdict approval.
 *   Reconciliation does not grant Task completion authority.
 *
 * 只有 dispatch.state = outcome_uncertain 的 Execution 可 reconciliation;
 * verdict 严格有限(confirmed_not_run / confirmed_succeeded / confirmed_failed / unresolved);
 * 原 DispatchRecord 历史保持 uncertain,reconciliation 作为独立新增事实记录。
 */

export const RECONCILIATION_POLICY_VERSION = "v1" as const
export const RECONCILIATION_STORE_VERSION = 1

export type ReconciliationVerdict =
  | "confirmed_not_run"
  | "confirmed_succeeded"
  | "confirmed_failed"
  | "unresolved"

export type ReconciliationCaseState = "open" | "resolved"

/** 持久化效果二阶段(崩溃恢复:verdict 持久化 → Task effect 应用 → finalize)。 */
export type ReconciliationEffectState = "pending" | "applied"

/**
 * Evidence 严格白名单(第一版)。
 * trustLevel:verified(独立验证)/ operator-attested(操作员断言)/ observed(观察记录)。
 * 所有 evidence 必须绑定 taskId/executionId/dispatchId/runtimeId/providerId。
 */
export type ReconciliationEvidence =
  | {
      type: "verified_dispatch_receipt"
      evidenceId: string
      taskId: string
      executionId: string
      dispatchId: string
      runtimeId: string
      providerId: string
      trustLevel: "verified"
      receiptDigest: string
      observedAt: string
    }
  | {
      type: "verified_process_exit"
      evidenceId: string
      taskId: string
      executionId: string
      dispatchId: string
      runtimeId: string
      providerId: string
      trustLevel: "verified" | "operator-attested"
      exitCode: number
      observedAt: string
    }
  | {
      type: "verified_artifact_contract"
      evidenceId: string
      taskId: string
      executionId: string
      dispatchId: string
      runtimeId: string
      providerId: string
      trustLevel: "verified"
      artifactRef: string
      expectedSha256: string
      observedAt: string
    }
  | {
      type: "operator_attestation"
      evidenceId: string
      taskId: string
      executionId: string
      dispatchId: string
      runtimeId: string
      providerId: string
      trustLevel: "operator-attested"
      actorRef: string
      assertion: string
      observedAt: string
    }

export type ReconciliationEvidenceTrust = "verified" | "operator-attested" | "observed"

/**
 * 逻辑 reconciliation case(对账事实;与 DispatchRecord 历史分离)。
 * reconciliationId = SHA-256(executionId | dispatchId | policyVersion),稳定。
 */
export type ExecutionReconciliationCase = {
  version: 1
  reconciliationId: string
  taskId: string
  executionId: string
  attemptNumber: number
  runtimeId: string
  providerId: string
  modelId: string
  dispatchId: string
  openedAt: string
  state: ReconciliationCaseState
  verdict?: ReconciliationVerdict
  failureClass?: string
  evidenceRefs: string[]
  evidenceDigest?: string
  /** DCOS-EXECUTION-EVIDENCE-DIGEST-LINKAGE-IMPLEMENTATION-1 additive:linked execution result truth。 */
  resultDigest?: string
  resolvedAt?: string
  policyVersion: "v1"
  actorRef?: string
}

/** 持久化记录:逻辑 case + 效果二阶段状态(同文件原子写)。 */
export type StoredReconciliationRecord = ExecutionReconciliationCase & {
  effectState: ReconciliationEffectState
  appliedAt?: string
}

export type ReconciliationApplyResult =
  | { kind: "resolved"; record: ExecutionReconciliationCase; taskEffect: "none" | "review_pending" | "blocked_known_failure" }
  | { kind: "reconciliation_not_applicable"; detail: string }
  | { kind: "reconciliation_conflict"; detail: string; existing: ExecutionReconciliationCase }
  | { kind: "already_resolved"; record: ExecutionReconciliationCase }
  | { kind: "insufficient_evidence"; detail: string; record: ExecutionReconciliationCase }
  | { kind: "evidence_scope_conflict"; detail: string }
  | { kind: "binding_conflict"; detail: string }
  | { kind: "store_unavailable"; detail: string }
  | { kind: "task_effect_error"; detail: string }
  | { kind: "unresolved"; detail: string; record: ExecutionReconciliationCase }

export type ReconciliationAuditEvent = {
  version: 1
  seq: number
  reconciliationId: string
  taskId: string
  executionId: string
  dispatchId: string
  runtimeId: string
  providerId: string
  verdict?: ReconciliationVerdict
  evidenceRefs: string[]
  evidenceDigest?: string
  actorRef?: string
  state: ReconciliationCaseState
  effectState?: ReconciliationEffectState
  timestamp: string
}
