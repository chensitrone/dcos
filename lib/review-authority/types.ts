/**
 * DCOS-INDEPENDENT-REVIEW-RUNTIME-1:谁有资格裁决执行结果是否可以被接受。
 *
 * 核心链路:
 *   Executor Runtime → Immutable Evidence → Independent Reviewer → Durable Verdict → Controlled Board Finalization
 *
 * 规则:
 *   RULE-REVIEW-001 Executor cannot review itself:executor 可产生 implementation/execution/evidence,
 *     但不能 approve/reject/finalize/mark done;executor identity 调 verdict capability → EXECUTOR_REVIEW_FORBIDDEN。
 *   RULE-REVIEW-002 Reviewer cannot implement:reviewer 可 read immutable evidence + produce verdict,
 *     不能 modify source/execution state/provider evidence/workspace → REVIEWER_WRITE_FORBIDDEN。
 *   RULE-REVIEW-003 Verdict must bind immutable evidence:至少绑定 ticketId/executionId/operationId/
 *     reviewerId/evidenceDigest;verdict 创建后 evidenceDigest 不一致 → EVIDENCE_DIGEST_MISMATCH。
 *   RULE-REVIEW-004 Verdict is not done:review approve ≠ execution success ≠ Board done;
 *     必须 evidence → verdict → controlled finalization → Board transition;禁止直接 PATCH status=done。
 *   RULE-REVIEW-005 Independence must be real:不同 system prompt/name/conversation/同一凭据两个 Bot
 *     不能单独证明独立性;最低目标 identity A/credential A vs identity B/credential B。
 *   RULE-REVIEW-006 Different failure domain is preferred, not invented:
 *     runtime A≠B + credential A≠B + capability A≠B 才可声明真正独立 failure-domain separation;
 *     同宿主同权限两个 Bot → review role separation: PASS / failure-domain separation: PARTIAL。
 */

export const REVIEW_AUTHORITY_POLICY_VERSION = "v1" as const
export const REVIEW_VERDICT_STORE_VERSION = 1

/** 错误码(全部 fail-closed)。 */
export const EXECUTOR_REVIEW_FORBIDDEN = "EXECUTOR_REVIEW_FORBIDDEN"
export const REVIEWER_WRITE_FORBIDDEN = "REVIEWER_WRITE_FORBIDDEN"
export const EVIDENCE_DIGEST_MISMATCH = "EVIDENCE_DIGEST_MISMATCH"
export const REVIEW_VERDICT_REQUIRED = "REVIEW_VERDICT_REQUIRED"

/** verdict 决定(工单规范)。 */
export type ReviewDecision = "approve" | "reject" | "needs_human"

/** identity 角色:executor(工部/实现者)vs reviewer(御史台/审查者)。 */
export type ReviewIdentityRole = "executor" | "reviewer"

/**
 * Durable ReviewVerdict(工单规范建议结构 + 持久化字段)。
 * 只存控制面事实:不存 prompt/reasoning/secret/raw evidence body。
 */
export type ReviewVerdict = {
  version: 1
  verdictId: string
  ticketId: string
  executionId: string
  operationId: string
  reviewerId: string
  reviewerRuntimeId?: string
  /** 绑定的 immutable evidence digest(工单规范 evidenceDigest)。 */
  evidenceDigest: string
  decision: ReviewDecision
  reasoningDigest?: string
  createdAt: string
  policyVersion: "v1"
}

/** verdict 服务结果。 */
export type ReviewAuthorityResult =
  | { kind: "verdict_recorded"; verdict: ReviewVerdict; reused: boolean }
  | { kind: "denied"; code: "EXECUTOR_REVIEW_FORBIDDEN" | "REVIEWER_WRITE_FORBIDDEN"; detail: string }
  | { kind: "verdict_required"; code: "REVIEW_VERDICT_REQUIRED"; detail: string }
  | { kind: "digest_mismatch"; code: "EVIDENCE_DIGEST_MISMATCH"; detail: string; verdict: ReviewVerdict }
  | { kind: "verdict_conflict"; detail: string; existing: ReviewVerdict }
  | { kind: "store_unavailable"; detail: string }

/** 独立审查结论(供最终报告;不虚构凭据分离)。 */
export type IndependenceAssessment = {
  reviewRoleSeparation: "PASS" | "PARTIAL" | "FAIL"
  failureDomainSeparation: "PASS" | "PARTIAL" | "FAIL"
  credentialSeparation: "PASS" | "PARTIAL" | "FAIL"
  capabilitySeparation: "PASS" | "PARTIAL" | "FAIL"
  detail: string
}

