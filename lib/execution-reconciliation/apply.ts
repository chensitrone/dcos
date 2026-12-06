/**
 * DCOS-EXECUTION-RECONCILIATION-1 reconcile 服务:受控、幂等、可审计。
 *
 * 流程:
 *   executionId → dispatch record(必须 outcome_uncertain)→ binding(provider 保留)
 *   → reconciliation case(确定性 id)→ evidence 校验 → verdict 规则 → 持久化 → Task effect → audit
 *
 * 不变式:
 *   - 只有 uncertain 可 reconcile;completed/known failed/review_pending/done → reconciliation_not_applicable
 *   - confirmed_* 需要 verified evidence;不足 → unresolved(一等结果,可审计)
 *   - resolved 后 verdict 不可原地改(conflict / already_resolved)
 *   - 不改 DispatchRecord 历史;不改 runtime/provider/model identity;不自动 Promotion/fallback/retry
 */
import { RECONCILIATION_POLICY_VERSION, type ExecutionReconciliationCase, type ReconciliationApplyResult, type ReconciliationEvidence, type ReconciliationVerdict, type StoredReconciliationRecord } from "@/lib/execution-reconciliation/types"
import { ReconciliationStore } from "@/lib/execution-reconciliation/store"
import { checkEvidenceBinding, evidenceDigestFor, hasVerifiedEvidence, isKnownFailureClass, isReconcilableDispatchState, isReconciliationVerdict, reconciliationIdFor, verdictRequiresVerifiedEvidence, type ReconciliationBindingIdentity } from "@/lib/execution-reconciliation/policy"
import { applyReconciledExecutionOutcome } from "@/lib/orchestration/orchestrator"
import type { OrchestrationStore } from "@/lib/orchestration/store"
import type { DispatchStore } from "@/lib/execution-dispatch/store"
import type { ModelBindingStore } from "@/lib/model-router/binding"
import { DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { enforceReconciliationConstitution } from "@/lib/constitution/enforcement-wiring"

export type ReconcileExecutionInput = {
  /** 只传 executionId;taskId/dispatchId/runtime/provider/model 全部由 DCOS 从持久化 Execution 解析,不接受调用方指定。 */
  executionId: string
  verdict: ReconciliationVerdict
  /** confirmed_failed 的可验证 failureClass(非 unknown)。 */
  failureClass?: string
  evidence: ReconciliationEvidence[]
  /** 幂等键:同一 case + 同一 verdict + 同一 evidenceDigest 重放 → no-op。 */
  idempotencyKey?: string
  /** DCOS-EXECUTION-EVIDENCE-DIGEST-LINKAGE-IMPLEMENTATION-1 additive:optional caller-linked result digest。 */
  resultDigest?: string
  actorRef?: string
  now?: () => Date
}

export type ReconcileExecutionDeps = {
  reconciliation: ReconciliationStore
  orchestration: OrchestrationStore
  dispatch: DispatchStore
  bindings: ModelBindingStore
  /** DCOS-CONSTITUTION-GUARD-WIRING-1:constitution violation evidence store (CI-10). */
  constitutionEvidence?: import("@/lib/constitution/evidence").ConstitutionViolationEvidenceStore
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseEvidenceStrict(value: unknown): { evidence: ReconciliationEvidence[] } | { error: string } {
  if (!Array.isArray(value)) return { error: "evidence 必须是数组" }
  const parsed: ReconciliationEvidence[] = []
  for (const item of value) {
    if (!isPlainObject(item)) return { error: "evidence 项必须是对象" }
    const e = item as Record<string, unknown>
    const type = e["type"]
    const allowed = new Set(["verified_dispatch_receipt", "verified_process_exit", "verified_artifact_contract", "operator_attestation"])
    if (typeof type !== "string" || !allowed.has(type)) return { error: "evidence.type 未知: " + String(type) }
    const str = (k: string) => { const v = e[k]; if (typeof v !== "string" || !v) return null; return v }
    const base = {
      type,
      evidenceId: str("evidenceId"),
      taskId: str("taskId"),
      executionId: str("executionId"),
      dispatchId: str("dispatchId"),
      runtimeId: str("runtimeId"),
      providerId: str("providerId"),
      observedAt: str("observedAt"),
    } as Record<string, unknown>
    for (const k of Object.keys(base)) { if (base[k] === null) return { error: "evidence 缺字段: " + k } }
    if (type === "verified_dispatch_receipt") {
      const receiptDigest = str("receiptDigest")
      if (!receiptDigest) return { error: "evidence 缺 receiptDigest" }
      parsed.push({ ...base, type: "verified_dispatch_receipt", trustLevel: "verified", receiptDigest } as ReconciliationEvidence)
    } else if (type === "verified_process_exit") {
      const exitCode = e["exitCode"]
      if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) return { error: "evidence.exitCode 必须是整数" }
      const trust = e["trustLevel"]
      if (trust !== "verified" && trust !== "operator-attested") return { error: "verified_process_exit trustLevel 非法" }
      parsed.push({ ...base, type: "verified_process_exit", trustLevel: trust, exitCode } as ReconciliationEvidence)
    } else if (type === "verified_artifact_contract") {
      const artifactRef = str("artifactRef")
      const expectedSha256 = str("expectedSha256")
      if (!artifactRef || !expectedSha256 || !/^[0-9a-f]{64}$/.test(expectedSha256)) return { error: "verified_artifact_contract 字段非法" }
      parsed.push({ ...base, type: "verified_artifact_contract", trustLevel: "verified", artifactRef, expectedSha256 } as ReconciliationEvidence)
    } else {
      const actorRef = str("actorRef")
      const assertion = str("assertion")
      if (!actorRef || !assertion) return { error: "operator_attestation 缺 actorRef/assertion" }
      parsed.push({ ...base, type: "operator_attestation", trustLevel: "operator-attested", actorRef, assertion } as ReconciliationEvidence)
    }
  }
  return { evidence: parsed }
}

function parseVerdict(value: unknown): { verdict: ReconciliationVerdict } | { error: string } {
  if (typeof value !== "string" || !isReconciliationVerdict(value)) return { error: "verdict 非法: 只允许 confirmed_not_run/confirmed_succeeded/confirmed_failed/unresolved" }
  return { verdict: value }
}

/** 拒绝 reconciliation 不该接受的字段(done/taskStatus/fallbackTo/provider/model)。 */
const FORBIDDEN_REQUEST_KEYS = ["done", "taskStatus", "fallbackTo", "provider", "model", "runtimeId", "providerId", "modelId", "attemptNumber", "taskId", "dispatchId"]

function parseRequest(value: unknown): { input: ReconcileExecutionInput } | { error: string } {
  if (!isPlainObject(value)) return { error: "请求体必须是对象" }
  const candidate = value as Record<string, unknown>
  for (const key of Object.keys(candidate)) {
    if (FORBIDDEN_REQUEST_KEYS.includes(key)) return { error: "请求体禁止字段: " + key + "(identity 必须由 DCOS 从 Execution 解析)" }
  }
  const executionId = candidate["executionId"]
  if (typeof executionId !== "string" || !executionId) return { error: "缺少 executionId" }
  const verdictParse = parseVerdict(candidate["verdict"])
  if ("error" in verdictParse) return { error: verdictParse.error }
  const evidenceParse = parseEvidenceStrict(candidate["evidence"])
  if ("error" in evidenceParse) return { error: evidenceParse.error }
  const failureClass = candidate["failureClass"]
  if (failureClass !== undefined && (typeof failureClass !== "string" || !failureClass.trim())) return { error: "failureClass 非法" }
  const idempotencyKey = candidate["idempotencyKey"]
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !idempotencyKey.trim())) return { error: "idempotencyKey 非法" }
  const actorRef = candidate["actorRef"]
  if (actorRef !== undefined && (typeof actorRef !== "string" || !actorRef.trim())) return { error: "actorRef 非法" }
  return {
    input: {
      executionId,
      verdict: verdictParse.verdict,
      evidence: evidenceParse.evidence,
      ...(failureClass !== undefined ? { failureClass: failureClass as string } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey: idempotencyKey as string } : {}),
      ...(actorRef !== undefined ? { actorRef: actorRef as string } : {}),
    },
  }
}

export function createReconcileService(deps: ReconcileExecutionDeps) {
  async function reconcile(input: ReconcileExecutionInput): Promise<ReconciliationApplyResult> {
    const now = input.now ?? (() => new Date())
    const ts = now().toISOString()
    // 1) 从 dispatch 解析 identity(只接受 executionId)
    let dispatch
    try {
      dispatch = await deps.dispatch.loadByExecutionId(input.executionId)
    } catch (error) {
      return { kind: "store_unavailable", detail: "dispatch store 读取失败: " + String((error as Error).message) }
    }
    if (!dispatch) return { kind: "reconciliation_not_applicable", detail: "execution " + input.executionId + " 无 dispatch record。" }
    if (!isReconcilableDispatchState(dispatch.state)) {
      return { kind: "reconciliation_not_applicable", detail: "dispatch.state=" + dispatch.state + ";只有 outcome_uncertain 可 reconciliation。" }
    }
    // 2) provider binding 保留(integrity:reconciliation 不能改 provider identity)
    let binding
    try {
      binding = await deps.bindings.loadBinding(input.executionId)
    } catch (error) {
      return { kind: "store_unavailable", detail: "binding store 读取失败: " + String((error as Error).message) }
    }
    if (binding && binding.provider !== dispatch.providerId) {
      return { kind: "binding_conflict", detail: "binding.provider=" + binding.provider + " ≠ dispatch.providerId=" + dispatch.providerId }
    }
    const identity: ReconciliationBindingIdentity = {
      taskId: dispatch.taskId,
      executionId: dispatch.executionId,
      attemptNumber: dispatch.attemptNumber,
      runtimeId: dispatch.runtimeId,
      providerId: dispatch.providerId ?? "",
      modelId: dispatch.modelId,
      dispatchId: dispatch.dispatchId,
    }
    if (!identity.providerId) return { kind: "binding_conflict", detail: "dispatch.providerId 缺失,无法 reconcile(provider binding 必须存在)" }
    // 3) reconciliationId(确定性)
    const reconciliationId = reconciliationIdFor({ executionId: input.executionId, dispatchId: dispatch.dispatchId })
    // 4) evidence binding 校验 + digest
    for (const e of input.evidence) {
      const scope = checkEvidenceBinding(e, identity)
      if (!scope.ok) return { kind: "evidence_scope_conflict", detail: scope.detail }
    }
    const evidenceDigest = evidenceDigestFor({ executionId: input.executionId, dispatchId: dispatch.dispatchId, evidence: input.evidence })

    // 4.1) DCOS-EXECUTION-EVIDENCE-DIGEST-LINKAGE-IMPLEMENTATION-1:cross-digest verification
    // reconciliation MUST read dispatch result truth independently;不允许自我比较。
    let resultRef: { executionId: string; dispatchId: string; resultDigest: string } | null = null
    try {
      resultRef = await deps.dispatch.loadResultRef(dispatch.dispatchId)
    } catch (error) {
      return { kind: "store_unavailable", detail: "dispatch result ref 读取失败: " + String((error as Error).message) }
    }
    let linkedResultDigest: string | undefined
    if (resultRef) {
      if (resultRef.executionId !== dispatch.executionId || resultRef.dispatchId !== dispatch.dispatchId) {
        return { kind: "binding_conflict", detail: "resultRef identity 与 dispatch 不一致(executionId/dispatchId mismatch)" }
      }
      linkedResultDigest = resultRef.resultDigest
    }
    const requestedResultDigest = input.resultDigest ?? linkedResultDigest
    if (linkedResultDigest && requestedResultDigest && linkedResultDigest !== requestedResultDigest) {
      // mismatch → unresolved;绝不静默修正任一 digest。
      return { kind: "unresolved", detail: "resultDigest 与 dispatch resultRef 不一致", record: {
        version: 1, reconciliationId, taskId: identity.taskId, executionId: identity.executionId, attemptNumber: identity.attemptNumber,
        runtimeId: identity.runtimeId, providerId: identity.providerId, modelId: identity.modelId, dispatchId: identity.dispatchId,
        openedAt: ts, state: "resolved", verdict: "unresolved", evidenceRefs: input.evidence.map((e) => e.evidenceId),
        evidenceDigest, resultDigest: linkedResultDigest, resolvedAt: ts, policyVersion: RECONCILIATION_POLICY_VERSION,
        ...(input.actorRef !== undefined ? { actorRef: input.actorRef } : {}), effectState: "pending",
      } as StoredReconciliationRecord }
    }
    if (linkedResultDigest && !requestedResultDigest) {
      // resultRef exists but linkage missing → unresolved
      return { kind: "unresolved", detail: "dispatch resultRef 存在但 reconciliation 未绑定 resultDigest", record: {
        version: 1, reconciliationId, taskId: identity.taskId, executionId: identity.executionId, attemptNumber: identity.attemptNumber,
        runtimeId: identity.runtimeId, providerId: identity.providerId, modelId: identity.modelId, dispatchId: identity.dispatchId,
        openedAt: ts, state: "resolved", verdict: "unresolved", evidenceRefs: input.evidence.map((e) => e.evidenceId),
        evidenceDigest, resultDigest: linkedResultDigest, resolvedAt: ts, policyVersion: RECONCILIATION_POLICY_VERSION,
        ...(input.actorRef !== undefined ? { actorRef: input.actorRef } : {}), effectState: "pending",
      } as StoredReconciliationRecord }
    }

    // 5) 既有 case:幂等 / conflict / already_resolved
    let existing: StoredReconciliationRecord | null = null
    try {
      existing = await deps.reconciliation.loadRecord(reconciliationId)
    } catch (error) {
      return { kind: "store_unavailable", detail: "reconciliation store 读取失败: " + String((error as Error).message) }
    }
    if (existing && existing.state === "resolved") {
      if (existing.verdict === input.verdict && existing.evidenceDigest === evidenceDigest) {
        return { kind: "already_resolved", record: existing }
      }
      return { kind: "reconciliation_conflict", detail: "case 已 resolved(verdict=" + String(existing.verdict) + "),不可原地改 verdict。", existing }
    }
    // CI-10 checks the requested truth candidate before policy downgrade, so
    // an invalid confirmed request emits violation evidence and never reaches
    // the truth transition.
    let constitutionDenied = false
    if (input.verdict === "confirmed_succeeded" || input.verdict === "confirmed_failed") {
      const ci10 = await enforceReconciliationConstitution({
        source: "reconciliation",
        verdict: input.verdict,
        evidenceRefs: input.evidence.map((e) => e.evidenceId),
        context: {
          actor: input.actorRef ?? "operator:reconciliation",
          executionId: input.executionId,
          runtimeId: dispatch.runtimeId,
          store: deps.constitutionEvidence,
          now: new Date(ts),
        },
      })
      constitutionDenied = !ci10.allowed
    }

    // 6) verdict 规则:confirmed_* 必须 verified evidence;不足 → unresolved
    let verdict: ReconciliationVerdict = input.verdict
    let failureClass: string | undefined = input.failureClass
    if (constitutionDenied || (verdictRequiresVerifiedEvidence(input.verdict) && !hasVerifiedEvidence(input.evidence))) {
      verdict = "unresolved"
      failureClass = undefined
    }
    if (verdict === "confirmed_failed") {
      if (!isKnownFailureClass(failureClass)) {
        // 不允许 confirmed_failed + unknown;降级 unresolved(不自动 fallback)
        verdict = "unresolved"
        failureClass = undefined
      }
    }
    // 7) 持久化 case(effectState=pending 先落盘)
    const base: ExecutionReconciliationCase = {
      version: 1, reconciliationId,
      taskId: identity.taskId, executionId: identity.executionId, attemptNumber: identity.attemptNumber,
      runtimeId: identity.runtimeId, providerId: identity.providerId, modelId: identity.modelId, dispatchId: identity.dispatchId,
      openedAt: existing?.openedAt ?? ts,
      state: "resolved",
      verdict,
      ...(failureClass !== undefined ? { failureClass } : {}),
      evidenceRefs: input.evidence.map((e) => e.evidenceId),
      evidenceDigest,
      ...(linkedResultDigest !== undefined ? { resultDigest: linkedResultDigest } : {}),
      resolvedAt: ts,
      policyVersion: RECONCILIATION_POLICY_VERSION,
      ...(input.actorRef !== undefined ? { actorRef: input.actorRef } : {}),
    }
    const record: StoredReconciliationRecord = { ...base, effectState: "pending" }
    try {
      await deps.reconciliation.saveRecord(record)
    } catch (error) {
      return { kind: "store_unavailable", detail: "reconciliation case 持久化失败: " + String((error as Error).message) }
    }
    // 8) Task effect(幂等;not_run/unresolved → no effect)
    let appliedRecord: StoredReconciliationRecord
    let taskEffect: "none" | "review_pending" | "blocked_known_failure" = "none"
    try {
      const result = await applyReconciledExecutionOutcome({
        store: deps.orchestration,
        taskId: identity.taskId,
        executionId: identity.executionId,
        outcome: verdict === "unresolved" ? "unresolved" : verdict === "confirmed_not_run" ? "not_run" : verdict === "confirmed_succeeded" ? "succeeded" : "failed",
        failureClass,
        now,
      })
      if (verdict === "confirmed_succeeded" && result.reason !== "already_finalized") taskEffect = "review_pending"
      if (verdict === "confirmed_failed" && result.reason !== "already_finalized") taskEffect = "blocked_known_failure"
      appliedRecord = { ...record, effectState: "applied", appliedAt: ts }
      await deps.reconciliation.saveRecord(appliedRecord)
    } catch (error) {
      if (error instanceof DurableStoreError) return { kind: "store_unavailable", detail: "reconciliation effect 持久化失败: " + error.message }
      return { kind: "task_effect_error", detail: "reconciliation Task effect 失败: " + String((error as Error).message) }
    }
    // 9) audit(不记录 evidence body / secret)
    try {
      await deps.reconciliation.appendAudit({
        version: 1, seq: await deps.reconciliation.nextAuditSeq(identity.taskId),
        reconciliationId, taskId: identity.taskId, executionId: identity.executionId, dispatchId: identity.dispatchId,
        runtimeId: identity.runtimeId, providerId: identity.providerId,
        verdict, evidenceRefs: input.evidence.map((e) => e.evidenceId), evidenceDigest,
        ...(linkedResultDigest !== undefined ? { resultDigest: linkedResultDigest } : {}),
        ...(input.actorRef !== undefined ? { actorRef: input.actorRef } : {}),
        state: "resolved", effectState: "applied", timestamp: ts,
      })
    } catch (error) {
      // audit 失败不应回滚 case(已持久化);fail-closed 报告
      return { kind: "store_unavailable", detail: "reconciliation audit 写入失败: " + String((error as Error).message) }
    }
    return { kind: "resolved", record: appliedRecord, taskEffect }
  }
  return { reconcile, parseRequest }
}
