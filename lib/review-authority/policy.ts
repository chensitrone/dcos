/**
 * DCOS-INDEPENDENT-REVIEW-RUNTIME-1 策略:纯函数 / deterministic / 无 IO。
 * - verdictId 确定性:同一 ticket+execution+operation+reviewer+evidenceDigest+decision 唯一。
 * - evidenceDigest 绑定:创建时固化;事后校验失配 → EVIDENCE_DIGEST_MISMATCH。
 * - identity 角色门:executor 不能写 verdict;reviewer 不能写 implementation。
 * - Independence assessment:不虚构凭据分离(同凭据 → PARTIAL/FAIL)。
 */
import { createHash } from "node:crypto"
import {
  REVIEW_AUTHORITY_POLICY_VERSION,
  type IndependenceAssessment,
  type ReviewDecision,
  type ReviewIdentityRole,
} from "@/lib/review-authority/types"

export const REVIEW_DECISIONS: ReadonlySet<string> = new Set(["approve", "reject", "needs_human"])

export function isReviewDecision(value: string): value is ReviewDecision {
  return REVIEW_DECISIONS.has(value)
}

/** 确定性 verdictId:SHA-256(ticket | execution | operation | reviewer | evidenceDigest | decision | policy)。 */
export function verdictIdFor(input: {
  ticketId: string
  executionId: string
  operationId: string
  reviewerId: string
  evidenceDigest: string
  decision: ReviewDecision
  policyVersion?: string
}): string {
  return createHash("sha256")
    .update([
      input.ticketId,
      input.executionId,
      input.operationId,
      input.reviewerId,
      input.evidenceDigest,
      input.decision,
      input.policyVersion ?? REVIEW_AUTHORITY_POLICY_VERSION,
    ].join("|"))
    .digest("hex")
}

/** evidence digest 绑定:创建时由调用方提供(来自不可变证据链,如 diffSha256 / evidenceSha256)。 */
export function isEvidenceDigestWellFormed(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value)
}

/**
 * RULE-REVIEW-001:executor 身份绝不允许写 verdict。
 * role=executor → denied(EXECUTOR_REVIEW_FORBIDDEN)。
 */
export function executorReviewCheck(role: ReviewIdentityRole): { ok: true } | { ok: false; code: "EXECUTOR_REVIEW_FORBIDDEN"; detail: string } {
  if (role === "executor") {
    return { ok: false, code: "EXECUTOR_REVIEW_FORBIDDEN", detail: "RULE-REVIEW-001:executor 不能 review 自己;verdict capability 对 executor 身份禁止。" }
  }
  return { ok: true }
}

/**
 * RULE-REVIEW-002:reviewer 身份只允许 verdict 通道;任何 implementation/workspace/execution
 * 写请求对 reviewer 身份禁止(REVIEWER_WRITE_FORBIDDEN)。
 */
export function reviewerWriteCheck(input: {
  role: ReviewIdentityRole
  capability: "write_verdict" | "read_evidence" | "write_implementation" | "write_workspace" | "write_execution" | "write_provider_evidence"
}): { ok: true } | { ok: false; code: "REVIEWER_WRITE_FORBIDDEN"; detail: string } {
  if (input.role !== "reviewer") return { ok: true }
  if (input.capability === "write_verdict" || input.capability === "read_evidence") return { ok: true }
  return {
    ok: false,
    code: "REVIEWER_WRITE_FORBIDDEN",
    detail: "RULE-REVIEW-002:reviewer 只能 read evidence / write verdict;禁止 " + input.capability + "。",
  }
}

/**
 * RULE-REVIEW-003:verdict 创建后,evidenceDigest 必须与当前 immutable evidence 一致。
 * 失配 → EVIDENCE_DIGEST_MISMATCH;旧 verdict 不得继续用于 finalize。
 */
export function verifyVerdictEvidenceBinding(input: {
  verdictEvidenceDigest: string
  currentEvidenceDigest: string
}): { ok: true } | { ok: false; code: "EVIDENCE_DIGEST_MISMATCH"; detail: string } {
  if (input.verdictEvidenceDigest !== input.currentEvidenceDigest) {
    return {
      ok: false,
      code: "EVIDENCE_DIGEST_MISMATCH",
      detail: "RULE-REVIEW-003:verdict 绑定 digest=" + input.verdictEvidenceDigest.slice(0, 16) + "… 与当前 evidence digest=" + input.currentEvidenceDigest.slice(0, 16) + "… 不一致,旧 verdict 不得继续用于 finalize。",
    }
  }
  return { ok: true }
}

/**
 * RULE-REVIEW-004:Board done 依赖合法 verdict(REVIEW_VERDICT_REQUIRED)。
 * 仅 approve 允许 controlled finalization;reject/needs_human 不得直接 done。
 */
export function finalizationRequiresVerdict(verdict: { decision: ReviewDecision } | null): { ok: true; decision: ReviewDecision } | { ok: false; code: "REVIEW_VERDICT_REQUIRED"; detail: string } {
  if (!verdict) {
    return { ok: false, code: "REVIEW_VERDICT_REQUIRED", detail: "RULE-REVIEW-004:无合法 verdict,禁止 Board finalization。" }
  }
  return { ok: true, decision: verdict.decision }
}

/** 仅 approve 可进入 controlled finalization(done);reject/needs_human 走其他合法路径。 */
export function approveAllowsFinalization(decision: ReviewDecision): boolean {
  return decision === "approve"
}

/**
 * RULE-REVIEW-005/006:独立性评估(如实标注,不虚构凭据分离)。
 * - credentialA === credentialB → credential separation PARTIAL/FAIL;绝不能 PASS。
 * - runtimeA === runtimeB → failure domain PARTIAL(同宿主)。
 * - capability 分离由 DCOS 通道约束(verdict-only)给出。
 */
export function assessIndependence(input: {
  executorCredentialRef: string | null
  reviewerCredentialRef: string | null
  executorRuntimeId: string | null
  reviewerRuntimeId: string | null
  capabilitySeparation: boolean
}): IndependenceAssessment {
  const credentialSeparated = Boolean(
    input.executorCredentialRef
    && input.reviewerCredentialRef
    && input.executorCredentialRef !== input.reviewerCredentialRef,
  )
  const runtimeSeparated = Boolean(
    input.executorRuntimeId
    && input.reviewerRuntimeId
    && input.executorRuntimeId !== input.reviewerRuntimeId,
  )
  return {
    reviewRoleSeparation: "PASS", // 控制面角色分离真实存在(executor≠reviewer 通道)
    failureDomainSeparation: runtimeSeparated ? "PASS" : "PARTIAL",
    credentialSeparation: credentialSeparated ? "PASS" : "PARTIAL",
    capabilitySeparation: input.capabilitySeparation ? "PASS" : "PARTIAL",
    detail: [
      "review role separation 由 DCOS 控制面强制(executor 不能写 verdict;reviewer 不能改 implementation)。",
      "credential separation=" + (credentialSeparated ? "真实分离" : "PARTIAL(同凭据域/未提供独立凭据)"),
      "failure domain separation=" + (runtimeSeparated ? "不同 runtime" : "PARTIAL(同宿主/同 runtime 或未证明)"),
      "capability separation=" + (input.capabilitySeparation ? "verdict-only 通道" : "PARTIAL"),
    ].join(";"),
  }
}

