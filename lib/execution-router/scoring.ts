import {
  type ExecutionRequirements,
  type RoutingPolicy,
  type RuntimeCandidateScore,
  type RuntimeDescriptor,
} from "@/lib/execution-router/types"
import type { RuntimeHealthStatus } from "@/lib/runtimes/health"
import { reliabilityScore, type RuntimeReliabilitySnapshot } from "@/lib/runtimes/reliability"
import { costClassPoints, type RuntimeCostSnapshot } from "@/lib/runtimes/cost"

/**
 * Soft scoring:只对 eligible candidates。
 * score = reliability(derived)* wRel + health penalty + cost(derived)* wCost + costMatch * wCost + latency + preferred
 * 全部确定性;scoreReasons 可解释。
 * Cost never buys permission:只影响 eligible 内偏好;reliability 权重 > cost 权重。
 */
export function scoreCandidate(
  runtime: RuntimeDescriptor,
  requirements: ExecutionRequirements,
  policy: RoutingPolicy,
  extras?: {
    health?: RuntimeHealthStatus
    reliability?: RuntimeReliabilitySnapshot
    cost?: RuntimeCostSnapshot
  },
): RuntimeCandidateScore {
  const reasons: string[] = []
  let score = 0

  // derived reliability snapshot(有样本)优先;否则静态 class baseline
  if (extras?.reliability) {
    const derived = reliabilityScore(extras.reliability)
    score += derived * policy.weights.reliability
    reasons.push(
      `reliability=derived(${extras.reliability.insufficientSample ? "insufficient_sample" : Math.round((extras.reliability.successRate ?? 0) * 100) + "%"}${extras.reliability.consecutiveFailures > 0 ? ",consecutiveFailures=" + extras.reliability.consecutiveFailures : ""})(+${derived * policy.weights.reliability})`,
    )
  } else {
    const reliability = runtime.reliability?.class ?? "experimental"
    const reliabilityPoints = reliability === "stable" ? 3 : reliability === "pilot" ? 2 : 1
    score += reliabilityPoints * policy.weights.reliability
    reasons.push("reliability=" + reliability + "(static baseline,+" + (reliabilityPoints * policy.weights.reliability) + ")")
  }

  // degraded → soft penalty(-20 * weight;eligible 但仍偏轻)
  if (extras?.health === "degraded") {
    score -= 20 * policy.weights.reliability
    reasons.push(`health=degraded(-${20 * policy.weights.reliability})`)
  }

  // derived cost snapshot(soft;unknown → 0 非惩罚也不冒充 low;reliability 权重大于 cost)
  if (extras?.cost) {
    const points = costClassPoints(extras.cost.relativeCostClass)
    score += points * policy.weights.cost
    reasons.push(
      `cost=derived(${extras.cost.costDomain}${extras.cost.monetary.known ? ",avg=" + extras.cost.monetary.averageMicrousd + "µ$" : ",monetary=unknown"} class=${extras.cost.relativeCostClass})(+${points * policy.weights.cost})`,
    )
  }

  const costClass = runtime.economics?.costClass ?? "medium"
  const costPreference = requirements.costPreference ?? "balanced"
  const costMatch = costClass === (costPreference === "minimize" ? "low" : costPreference === "quality" ? "high" : "medium") ? 2 : 1
  score += costMatch * policy.weights.cost
  reasons.push("cost=" + costClass + " vs pref=" + costPreference + "(+" + (costMatch * policy.weights.cost) + ")")

  const latency = requirements.latencyPreference ?? "balanced"
  const latencyPoints = latency === "fast" ? 2 : latency === "slow-ok" ? 0 : 1
  score += latencyPoints * policy.weights.latency
  reasons.push("latencyPref=" + latency + "(+" + (latencyPoints * policy.weights.latency) + ")")

  const preferred = requirements.preferredCapabilities ?? []
  const preferredHits = runtime.capabilities.filter((cap) => preferred.includes(cap)).length
  score += preferredHits * policy.weights.preferredCapability
  reasons.push("preferredCapabilityHits=" + preferredHits + "(+" + (preferredHits * policy.weights.preferredCapability) + ")")

  return { runtimeId: runtime.id, score, scoreReasons: reasons }
}

/** 确定性 tie-break:priority 降序,再 runtime id 字典序。 */
export function compareCandidates(a: RuntimeCandidateScore, b: RuntimeCandidateScore, byPriority: (id: string) => number): number {
  if (a.score !== b.score) return b.score - a.score
  const pa = byPriority(a.runtimeId)
  const pb = byPriority(b.runtimeId)
  if (pa !== pb) return pb - pa
  return a.runtimeId < b.runtimeId ? -1 : a.runtimeId > b.runtimeId ? 1 : 0
}