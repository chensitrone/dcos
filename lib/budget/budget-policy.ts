/**
 * Budget Policy（DCOS-BUDGET-POLICY-1）。
 *
 * Cost = soft preference("哪个更省?")
 * Budget = hard permission("这个 Task 最多被授权花多少?")
 *
 * 核心原则:
 *  - Budget is permission, not preference。
 *  - Budget authority 属于 DCOS,不是 Runtime(Runtime 不能自报"预算够")。
 *  - Unknown cost cannot prove that a budget is satisfied(hard USD budget + monetary unknown → fail closed)。
 *  - Budget does not rewrite execution history(overrun 记录,不篡改)。
 *  - Task budget 是 Task-level total ceiling(不是 per-attempt reset;fallback 只能用 remaining)。
 *  - Reservation 防并发 double-spend(internal authority,非 provider 冻结资金)。
 */
import { createHash } from "node:crypto"

export const BUDGET_POLICY_VERSION = "budget-policy-v1"

/** v1 只做 monetary USD hard budget(local-relative 资源已由 Compute Profile/Environment binding 治理,不重复)。 */
export type BudgetKind = "monetary-usd"

export type MonetaryBudget = {
  currency: "USD"
  /** microUSD 整数(避免浮点;用 string 序列化防溢出)。 */
  maximumMicrousd: string
}

/** Task 级 budget intent(用户/Task 声明;authority 校验后绑定)。 */
export type TaskBudgetIntent = {
  monetary?: MonetaryBudget
}

export type BudgetSource = "task-requirement" | "policy-default"

/** BudgetBinding:immutable;selection/admission 时创建,restart 读取。 */
export type BudgetBinding = {
  taskId: string
  kind: BudgetKind
  currency: "USD"
  maximumMicrousd: string
  source: BudgetSource
  budgetDigest: string
  policyVersion: string
  boundAt: string
}

/** Budget reservation:防并发 double-admit;reserved 占用 available,consumed/released 后释放。 */
export type BudgetReservation = {
  version: 2
  executionId: string
  taskId: string
  budgetBindingDigest?: string
  reservedMicrousd: string
  status: "reserved" | "released" | "consumed" | "uncertain"
  idempotencyKey?: string
  createdAt: string
  updatedAt?: string
  revision?: number
  policyVersion: string
}

export type BudgetAdmissionReason =
  | "budget_within_limit"
  | "budget_estimate_exceeds_remaining"
  | "budget_cost_unknown"
  | "budget_cost_domain_mismatch"
  | "budget_estimate_confidence_insufficient"

export type BudgetAdmissionDecision =
  | { admitted: true; reason: "budget_within_limit" | "no_budget" }
  | { admitted: false; reason: BudgetAdmissionReason }

/** Pre-execution budget admission 纯函数(确定性,无 IO)。
 *  - 无 budget → no_budget(不约束)
 *  - estimate known + ≤ remaining → within
 *  - estimate known + > remaining → exceeds
 *  - estimate domain 非 USD(unknown/local-relative)→ fail closed
 */
export function evaluateBudgetAdmission(input: {
  budget?: { maximumMicrousd: number }
  remainingMicrousd?: number
  estimate?: { domain: string; microusd?: number }
}): BudgetAdmissionDecision {
  if (!input.budget) return { admitted: true, reason: "no_budget" }
  const remaining = input.remainingMicrousd ?? Number(input.budget.maximumMicrousd)
  if (!input.estimate) {
    return { admitted: false, reason: "budget_cost_unknown" }
  }
  if (input.estimate.domain !== "provider-monetary-usd") {
    return { admitted: false, reason: input.estimate.domain === "local-relative-resource" ? "budget_cost_domain_mismatch" : "budget_cost_unknown" }
  }
  if (input.estimate.microusd === undefined) {
    return { admitted: false, reason: "budget_cost_unknown" }
  }
  if (input.estimate.microusd > remaining) {
    return { admitted: false, reason: "budget_estimate_exceeds_remaining" }
  }
  return { admitted: true, reason: "budget_within_limit" }
}

/** Budget digest:deterministic(budget amount + version)。 */
export function budgetDigest(input: { taskId: string; maximumMicrousd: string; policyVersion: string }): string {
  return createHash("sha256").update(`${input.taskId}|${input.maximumMicrousd}|${input.policyVersion}`).digest("hex")
}
