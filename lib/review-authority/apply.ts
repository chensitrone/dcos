/**
 * DCOS-INDEPENDENT-REVIEW-RUNTIME-1 review authority 服务:受控、幂等、fail-closed。
 *
 * 能力:
 *   - recordVerdict:仅 reviewer 身份可写(RULE-REVIEW-001 executor → EXECUTOR_REVIEW_FORBIDDEN);
 *     verdict durable + 绑定 evidenceDigest(RULE-REVIEW-003)。
 *   - checkReviewerCapability:reviewer 只读 evidence / 只写 verdict(RULE-REVIEW-002)。
 *   - checkFinalization:Board done 依赖合法 approve verdict(RULE-REVIEW-004);
 *     digest 失配 → EVIDENCE_DIGEST_MISMATCH;reject/needs_human 不直接 done。
 *   - assessIndependence:如实评估 credential/runtime/capability 分离(不虚构)。
 *
 * 本服务不碰 Board / execution / provider evidence;只管理 verdict authority。
 */
import {
  REVIEW_AUTHORITY_POLICY_VERSION,
  type IndependenceAssessment,
  type ReviewAuthorityResult,
  type ReviewDecision,
  type ReviewIdentityRole,
  type ReviewVerdict,
} from "@/lib/review-authority/types"
import {
  assessIndependence,
  approveAllowsFinalization,
  executorReviewCheck,
  finalizationRequiresVerdict,
  isEvidenceDigestWellFormed,
  reviewerWriteCheck,
  verdictIdFor,
  verifyVerdictEvidenceBinding,
} from "@/lib/review-authority/policy"
import { ReviewVerdictStore } from "@/lib/review-authority/store"

export type ReviewAuthorityDeps = {
  verdicts: ReviewVerdictStore
  now?: () => Date
}

export type RecordVerdictInput = {
  role: ReviewIdentityRole
  ticketId: string
  executionId: string
  operationId: string
  reviewerId: string
  reviewerRuntimeId?: string
  /** 创建时绑定的 immutable evidence digest(服务端从不可变证据链派生)。 */
  evidenceDigest: string
  decision: ReviewDecision
  reasoningDigest?: string
  now?: () => Date
}

export type CheckFinalizationInput = {
  verdictId: string
  /** 当前不可变证据 digest(finalize 时重算;与 verdict 绑定不一致 → EVIDENCE_DIGEST_MISMATCH)。 */
  currentEvidenceDigest: string
}

export type CheckReviewerCapabilityInput = {
  role: ReviewIdentityRole
  capability: "write_verdict" | "read_evidence" | "write_implementation" | "write_workspace" | "write_execution" | "write_provider_evidence"
}

export function createReviewAuthorityService(deps: ReviewAuthorityDeps) {
  /** 仅 reviewer 身份可写 verdict;executor → EXECUTOR_REVIEW_FORBIDDEN(RULE-REVIEW-001)。 */
  async function recordVerdict(input: RecordVerdictInput): Promise<ReviewAuthorityResult> {
    const gate = executorReviewCheck(input.role)
    if (!gate.ok) return { kind: "denied", code: gate.code, detail: gate.detail }
    if (!isEvidenceDigestWellFormed(input.evidenceDigest)) {
      return { kind: "denied", code: "REVIEWER_WRITE_FORBIDDEN", detail: "evidenceDigest 必须是 64 位 hex(不可变证据链产物),拒绝绑定伪造 digest。" }
    }
    const now = input.now ?? deps.now ?? (() => new Date())
    const verdictId = verdictIdFor({
      ticketId: input.ticketId,
      executionId: input.executionId,
      operationId: input.operationId,
      reviewerId: input.reviewerId,
      evidenceDigest: input.evidenceDigest,
      decision: input.decision,
    })
    const verdict: ReviewVerdict = {
      version: 1,
      verdictId,
      ticketId: input.ticketId,
      executionId: input.executionId,
      operationId: input.operationId,
      reviewerId: input.reviewerId,
      ...(input.reviewerRuntimeId !== undefined ? { reviewerRuntimeId: input.reviewerRuntimeId } : {}),
      evidenceDigest: input.evidenceDigest,
      decision: input.decision,
      ...(input.reasoningDigest !== undefined ? { reasoningDigest: input.reasoningDigest } : {}),
      createdAt: now().toISOString(),
      policyVersion: REVIEW_AUTHORITY_POLICY_VERSION,
    }
    try {
      const saved = await deps.verdicts.saveVerdict(verdict)
      return { kind: "verdict_recorded", verdict: saved.verdict, reused: saved.reused }
    } catch (error) {
      return { kind: "store_unavailable", detail: "review verdict 持久化失败: " + String((error as Error).message) }
    }
  }

  /** reviewer 身份能力门(RULE-REVIEW-002)。 */
  function checkReviewerCapability(input: CheckReviewerCapabilityInput): { ok: true } | { ok: false; code: "REVIEWER_WRITE_FORBIDDEN"; detail: string } {
    const gate = reviewerWriteCheck(input)
    if (!gate.ok) return gate
    return { ok: true }
  }

  /**
   * 受控 finalization 前检查(RULE-REVIEW-003/004):
   *   1) verdict 必须存在(REVIEW_VERDICT_REQUIRED);
   *   2) verdict.evidenceDigest 必须与当前 evidence digest 一致(EVIDENCE_DIGEST_MISMATCH);
   *   3) 仅 approve 允许进入 done 路径;reject/needs_human 不直接 done。
   */
  async function checkFinalization(input: CheckFinalizationInput): Promise<
    | { ok: true; verdict: ReviewVerdict }
    | { ok: false; kind: "verdict_required"; code: "REVIEW_VERDICT_REQUIRED"; detail: string }
    | { ok: false; kind: "digest_mismatch"; code: "EVIDENCE_DIGEST_MISMATCH"; detail: string; verdict: ReviewVerdict }
    | { ok: false; kind: "not_approve"; detail: string; verdict: ReviewVerdict }
    | { ok: false; kind: "store_unavailable"; detail: string }
  > {
    let verdict: ReviewVerdict | null
    try {
      verdict = await deps.verdicts.loadVerdict(input.verdictId)
    } catch (error) {
      return { ok: false, kind: "store_unavailable", detail: "review verdict 读取失败: " + String((error as Error).message) }
    }
    const required = finalizationRequiresVerdict(verdict)
    if (!required.ok) return { ok: false, kind: "verdict_required", code: required.code, detail: required.detail }
    if (!verdict) throw new Error("unreachable")
    const binding = verifyVerdictEvidenceBinding({
      verdictEvidenceDigest: verdict.evidenceDigest,
      currentEvidenceDigest: input.currentEvidenceDigest,
    })
    if (!binding.ok) return { ok: false, kind: "digest_mismatch", code: binding.code, detail: binding.detail, verdict }
    if (!approveAllowsFinalization(verdict.decision)) {
      return { ok: false, kind: "not_approve", detail: "RULE-REVIEW-004:verdict.decision=" + verdict.decision + " 不进入 done 路径(仅 approve);reject/needs_human 走其他合法路径。", verdict }
    }
    return { ok: true, verdict }
  }

  /** 独立性评估(如实标注;不虚构凭据分离)。 */
  function independence(input: {
    executorCredentialRef: string | null
    reviewerCredentialRef: string | null
    executorRuntimeId: string | null
    reviewerRuntimeId: string | null
    capabilitySeparation: boolean
  }): IndependenceAssessment {
    return assessIndependence(input)
  }

  return { recordVerdict, checkReviewerCapability, checkFinalization, independence }
}

export type ReviewAuthorityService = ReturnType<typeof createReviewAuthorityService>
