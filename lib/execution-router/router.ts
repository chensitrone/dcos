import { randomUUID } from "node:crypto"
import { isEligible, requirementsDigest } from "@/lib/execution-router/eligibility"
import { scoreCandidate } from "@/lib/execution-router/scoring"
import {
  type ExecutionPlan,
  type ExecutionRequirements,
  type RoutingDecision,
  type RoutingPolicy,
  type RuntimeDescriptor,
  type RuntimeRejection,
  DEFAULT_ROUTING_POLICY,
} from "@/lib/execution-router/types"
import type { RuntimeHealthStatus } from "@/lib/runtimes/health"
import type { RuntimeReliabilitySnapshot } from "@/lib/runtimes/reliability"
import type { RuntimeCostSnapshot } from "@/lib/runtimes/cost"
import {
  buildComparableCost,
  buildLexicographicKey,
  compareLexicographicKeys,
  reliabilityBand,
} from "@/lib/routing/cost-aware-policy"

/**
 * 核心路由函数:pure / deterministic,不做 IO(health/reliability 由调用方 probe/load 后传入)。
 * 流程:capability/security hard filter → health hard gate → soft scoring(含 reliability)
 *      → tie-break → selected / no_route。
 * 顺序不可反:高 reliability/健康不能覆盖 missing_capability/security/provider exclusion;
 *          unhealthy/unknown(fail closed) 直接 ineligible。
 */
export function routeExecution(input: {
  taskId: string
  requirements: ExecutionRequirements
  runtimes: RuntimeDescriptor[]
  policy?: RoutingPolicy
  now?: () => Date
  /** DCOS-RUNTIME-HEALTH-RELIABILITY-1:fresh health evidence per runtime(Router 不自行 probe)。 */
  healthByRuntime?: Record<string, { status: RuntimeHealthStatus; fresh: boolean }>
  /** DCOS-RUNTIME-HEALTH-RELIABILITY-1:derived reliability snapshot(soft scoring)。 */
  reliabilityByRuntime?: Record<string, RuntimeReliabilitySnapshot>
  /** DCOS-RUNTIME-COST-EVIDENCE-1:derived cost snapshot(soft scoring;cost never buys permission)。 */
  costByRuntime?: Record<string, RuntimeCostSnapshot>
  /** DCOS-BUDGET-POLICY-1:Task-level hard budget(remaining 由调用方从 ledger 派生;缺省 = 无预算约束)。 */
  budget?: { maximumMicrousd: number; remainingMicrousd: number }
  /** unknown/stale 是否 fail closed(默认 true:unknown != healthy)。 */
  unknownHealthFailClosed?: boolean
}): RoutingDecision {
  const policy = input.policy ?? DEFAULT_ROUTING_POLICY
  const unknownFailClosed = input.unknownHealthFailClosed ?? true
  const eligible: Array<{ runtime: RuntimeDescriptor; score: ReturnType<typeof scoreCandidate> }> = []
  const rejected: RuntimeRejection[] = []

  for (const runtime of input.runtimes) {
    const result = isEligible(runtime, input.requirements)
    if (!result.eligible) {
      rejected.push(result.rejection)
      continue
    }
    // Health hard gate(capability/security 之后;health 可以移除 eligibility,不能覆盖硬约束)
    const health = input.healthByRuntime?.[runtime.id]
    if (health && health.fresh) {
      if (health.status === "unhealthy") {
        rejected.push({ runtimeId: runtime.id, reason: "runtime_unhealthy", detail: "runtime health=unhealthy(fresh evidence),不可上场。" })
        continue
      }
      if (health.status === "unknown" && unknownFailClosed) {
        rejected.push({ runtimeId: runtime.id, reason: "runtime_health_unknown", detail: "runtime health=unknown(fail closed),不可上场。" })
        continue
      }
    } else if (health && !health.fresh) {
      // stale:调用方应已 probe;若仍 stale → fail closed
      rejected.push({ runtimeId: runtime.id, reason: "runtime_health_unknown", detail: "runtime health evidence stale,无 fresh 证据,不可上场。" })
      continue
    }
    eligible.push({
      runtime,
      score: scoreCandidate(runtime, input.requirements, policy, {
        health: health?.status,
        reliability: input.reliabilityByRuntime?.[runtime.id],
        cost: input.costByRuntime?.[runtime.id],
      }),
    })
  }

  // DCOS-BUDGET-POLICY-1:Budget hard gate(health 之后,soft routing 之前;permission 非 preference)
  //   hard USD budget 存在时:candidate 的 monetary estimate 必须 known 且 ≤ remaining;
  //   unknown/local-relative 无法证明 admissibility → fail closed。无 budget → 不约束。
  const budgetGateRejected: RuntimeRejection[] = []
  const budgetGated = eligible.filter((entry) => {
    if (!input.budget) return true
    const cost = buildComparableCost(entry.runtime, input.costByRuntime?.[entry.runtime.id])
    if (cost.domain === "provider-monetary-usd" && cost.comparableValue !== undefined) {
      if (cost.comparableValue <= input.budget.remainingMicrousd) return true
      budgetGateRejected.push({ runtimeId: entry.runtime.id, reason: "budget_estimate_exceeds_remaining", detail: `estimated ${cost.comparableValue} microUSD > remaining ${input.budget.remainingMicrousd}` })
      return false
    }
    const reason = cost.domain === "local-relative-resource" ? "budget_cost_domain_mismatch" : "budget_cost_unknown"
    budgetGateRejected.push({ runtimeId: entry.runtime.id, reason, detail: `hard USD budget 存在但 ${entry.runtime.id} 的 monetary estimate ${cost.domain === "provider-monetary-usd" ? "未知" : "非 USD domain(" + cost.domain + ")"},无法证明 financial admissibility。` })
    return false
  })
  const allBudgetRejected = input.budget !== undefined && budgetGated.length === 0 && eligible.length > 0

  // DCOS-COST-AWARE-ROUTING-1:Lexicographic ordering(替代 weighted aggregate 作为最终 authority)
  //   层级:preferredCapabilities → minimum sufficient tier → reliability band → comparable cost → stable tie-break
  //   score 保留仅作 audit;跨层不抵消(cheap 不能救 degraded,heavy cheap 不能赢 lightweight)。
  const keyed = budgetGated.map((entry) => {
    const cost = buildComparableCost(entry.runtime, input.costByRuntime?.[entry.runtime.id])
    const band = reliabilityBand(input.reliabilityByRuntime?.[entry.runtime.id])
    const key = buildLexicographicKey({
      runtime: entry.runtime,
      cost,
      band,
      preferredCapabilities: input.requirements.preferredCapabilities,
    })
    return { ...entry, cost, band, key }
  })
  const sorted = keyed.slice().sort((a, b) => compareLexicographicKeys(a.key, b.key))
  const selected = sorted[0]?.runtime.id
  const createdAt = (input.now ?? (() => new Date()))().toISOString()

  const base: ExecutionPlan = {
    planId: "plan-" + randomUUID(),
    taskId: input.taskId,
    selectedRuntimeId: selected,
    eligibleCandidates: sorted.map((entry, index) => ({
      ...entry.score,
      serviceTier: entry.runtime.serviceTier ?? "standard",
      reliabilityBand: entry.band,
      costDomain: entry.cost.domain,
      costKnowledge: entry.cost.knowledge,
      costClass: entry.cost.costClass,
      comparableCostMicrousd: entry.cost.comparableValue,
      selected: index === 0,
    })),
    rejectedCandidates: [...rejected, ...budgetGateRejected],
    requirementsDigest: requirementsDigest(input.requirements),
    rationale: {
      ruleVersion: policy.version,
      summary: selected
        ? "selected " +
          selected +
          " (hard filters → health gate → minimum sufficient tier → reliability band → comparable cost → deterministic tie-break)"
        : "no_route: 无 eligible runtime(含 health gate),不降级硬约束。",
    },
    createdAt,
  }

  if (!selected) {
    if (allBudgetRejected) {
      // budget reject 不是 no_route 伪装:capable+healthy 存在但财务授权不足
      return { kind: "budget_not_admissible", reasons: [...rejected, ...budgetGateRejected], plan: base }
    }
    return { kind: "no_route", reasons: rejected, plan: base }
  }
  return { kind: "selected", plan: base }
}
