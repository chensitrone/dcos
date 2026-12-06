/**
 * Fallback 失败类别分类策略(纯函数)——Explicit Allowlist + Fail-Closed。
 * 只有 DCOS 明确 allowlist 的 runtime 本地失败(runtime_unavailable / process_nonzero /
 * credential_failure / runtime_timeout / runtime_internal_failure)才能触发 fallback;
 * 任务/策略/治理类失败(invalid_task / forbidden_capability / security / scope / governance)
 * 以及任何 unknown / unclassified / missing / future 失败类别,一律不 fallback。
 *
 * Fail-closed 原则:
 *   unknown != runtime-local
 *   unknown = no fallback
 * 在不知道失败性质时创建新 execution 会扩大副作用面,因此 unknown = stop。
 */
import type { ExecutionResult } from "@/lib/execution-router/types"
import { FALLBACK_ELIGIBLE_FAILURES, type FailureClass, type FallbackPolicy } from "@/lib/execution-router/fallback-types"

const FAILURE_CLASS_BY_CODE: Record<string, FailureClass> = {
  runtime_unavailable: "runtime_unavailable",
  unavailable: "runtime_unavailable",
  process_nonzero: "process_nonzero",
  nonzero_exit: "process_nonzero",
  credential_failure: "credential_failure",
  auth_failure: "credential_failure",
  authentication_failed: "credential_failure",
  runtime_timeout: "runtime_timeout",
  timeout: "runtime_timeout",
  runtime_internal_failure: "runtime_internal_failure",
  internal_error: "runtime_internal_failure",
  invalid_task: "invalid_task",
  forbidden_capability: "forbidden_capability",
  capability_forbidden: "forbidden_capability",
  security_violation: "security",
  scope_violation: "scope",
  governance_violation: "governance",
  execution_outcome_uncertain: "execution_outcome_uncertain",
  provider_unavailable: "provider_unavailable",
  provider_binding_conflict: "provider_binding_conflict",
}

const MESSAGE_HINTS: Array<{ hint: string; cls: FailureClass }> = [
  { hint: "credential", cls: "credential_failure" },
  { hint: "authentication", cls: "credential_failure" },
  { hint: "timeout", cls: "runtime_timeout" },
  { hint: "forbidden", cls: "forbidden_capability" },
  { hint: "not allowed", cls: "forbidden_capability" },
  { hint: "invalid task", cls: "invalid_task" },
  { hint: "security", cls: "security" },
  { hint: "scope", cls: "scope" },
  { hint: "governance", cls: "governance" },
]

/**
 * 默认失败分类:error.code 精确映射 → message 关键词 → unknown(fail-closed)。
 * Runtime error code 不等于自动 eligible:只有已明确映射为 allowlisted failure class 才可以。
 * 未知 runtime code / 未分类 / 缺失失败信息:一律归为 unknown,不得偷偷归入
 * runtime_internal_failure 来获得 fallback。
 */
export function classifyFailure(result: ExecutionResult): FailureClass {
  const code = result.error?.code?.trim().toLowerCase()
  if (code && FAILURE_CLASS_BY_CODE[code]) return FAILURE_CLASS_BY_CODE[code]
  const message = (result.error?.message ?? "").toLowerCase()
  for (const entry of MESSAGE_HINTS) {
    if (message.includes(entry.hint)) return entry.cls
  }
  return "unknown"
}

/**
 * Fallback eligibility 必须来自明确 allowlist,而不是「没写在禁止列表里」。
 * 参数用 string 以支持未来失败类别(forward-safety):未来新增类别不在 allowlist 中 → false。
 */
export function isFallbackEligibleFailure(failureClass: string, policy: FallbackPolicy): boolean {
  return policy.eligibleFailureClasses.includes(failureClass as FailureClass)
}

/** 默认 allowlist 集合(单源;DEFAULT_FALLBACK_POLICY 由它派生)。 */
export function defaultFallbackEligibleFailures(): ReadonlySet<FailureClass> {
  return FALLBACK_ELIGIBLE_FAILURES
}