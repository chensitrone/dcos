/**
 * DCOS-EXECUTION-RECONCILIATION-1 对账策略:纯函数 / deterministic / 无 IO。
 * - 只有 outcome_uncertain 可 reconcile
 * - verdict 严格有限;resolved 不可原地改
 * - confirmed_* 必须至少一个 verified evidence;不足 → unresolved
 * - evidence 必须 execution/dispatch/runtime/provider 绑定
 * - provider binding integrity 保留(reconciliation 不能改 provider/model/runtime identity)
 */
import { createHash } from "node:crypto"
import { RECONCILIATION_POLICY_VERSION, type ReconciliationEvidence, type ReconciliationVerdict } from "@/lib/execution-reconciliation/types"

/** 确定性 reconciliationId:同一 execution+dispatch 只有一个 logical case。 */
export function reconciliationIdFor(input: { executionId: string; dispatchId: string; policyVersion?: string }): string {
  return createHash("sha256").update([input.executionId, input.dispatchId, input.policyVersion ?? RECONCILIATION_POLICY_VERSION].join("|")).digest("hex")
}

export type ReconciliationBindingIdentity = {
  taskId: string
  executionId: string
  attemptNumber: number
  runtimeId: string
  providerId: string
  modelId: string
  dispatchId: string
}

/** 仅 outcome_uncertain 可 reconciliation(等价 durable state)。 */
export function isReconcilableDispatchState(state: string): boolean {
  return state === "outcome_uncertain"
}

/** confirmed_* 需要至少一个 verified evidence;unresolved 不需要。 */
export function verdictRequiresVerifiedEvidence(verdict: ReconciliationVerdict): boolean {
  return verdict === "confirmed_not_run" || verdict === "confirmed_succeeded" || verdict === "confirmed_failed"
}

/** 拒绝非 reconciliation verdict。 */
export const RECONCILIATION_VERDICTS: ReadonlySet<string> = new Set([
  "confirmed_not_run", "confirmed_succeeded", "confirmed_failed", "unresolved",
])

export function isReconciliationVerdict(value: string): value is ReconciliationVerdict {
  return RECONCILIATION_VERDICTS.has(value)
}

export function evidenceTrust(e: ReconciliationEvidence): string {
  return e.trustLevel
}

export function hasVerifiedEvidence(evidence: ReconciliationEvidence[]): boolean {
  return evidence.some((e) => e.trustLevel === "verified")
}

export type EvidenceBindingCheck = {
  ok: true
} | {
  ok: false
  detail: string
}

/** evidence 必须绑定同一 execution/dispatch/runtime/provider/task(scope conflict fail closed)。 */
export function checkEvidenceBinding(evidence: ReconciliationEvidence, identity: ReconciliationBindingIdentity): EvidenceBindingCheck {
  const mismatches: string[] = []
  if (evidence.taskId !== identity.taskId) mismatches.push("taskId=" + evidence.taskId + "≠" + identity.taskId)
  if (evidence.executionId !== identity.executionId) mismatches.push("executionId=" + evidence.executionId + "≠" + identity.executionId)
  if (evidence.dispatchId !== identity.dispatchId) mismatches.push("dispatchId=" + evidence.dispatchId + "≠" + identity.dispatchId)
  if (evidence.runtimeId !== identity.runtimeId) mismatches.push("runtimeId=" + evidence.runtimeId + "≠" + identity.runtimeId)
  if (evidence.providerId !== identity.providerId) mismatches.push("providerId=" + evidence.providerId + "≠" + identity.providerId)
  if (mismatches.length > 0) return { ok: false, detail: "evidence_scope_conflict: " + mismatches.join("; ") }
  return { ok: true }
}

/**
 * evidence digest:覆盖足以防篡改的对账事实(execution/dispatch/evidence types+refs/verdict inputs)。
 * 不含 prompt/secret/raw output。
 */
export function evidenceDigestFor(input: {
  executionId: string
  dispatchId: string
  evidence: ReconciliationEvidence[]
}): string {
  const refs = input.evidence.map((e) => e.evidenceId).sort().join(",")
  const types = input.evidence.map((e) => e.type + ":" + e.trustLevel).sort().join(",")
  const extras = input.evidence.map((e) => e.type === "verified_artifact_contract" ? "artifact=" + e.artifactRef + ":" + e.expectedSha256 : e.type === "verified_process_exit" ? "exit=" + String(e.exitCode) : e.type === "verified_dispatch_receipt" ? "receipt=" + e.receiptDigest : "attest=" + e.actorRef).sort().join(",")
  return createHash("sha256").update([input.executionId, input.dispatchId, refs, types, extras].join("|")).digest("hex")
}

/** confirmed_failed 必须携带可验证 failureClass;不允许 unknown + 自动 fallback。 */
export function isKnownFailureClass(failureClass: string | undefined): boolean {
  if (!failureClass) return false
  return ["process_nonzero", "runtime_timeout", "provider_unavailable", "credential_failure", "runtime_internal_failure"].includes(failureClass)
}
