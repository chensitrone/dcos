/**
 * Cost-Aware Runtime Routing Policy（DCOS-COST-AWARE-ROUTING-1）。
 *
 * Lexicographic ordering(非 opaque weighted score):
 *   hard eligibility → health → minimum sufficient tier → reliability band
 *   → comparable cost → stable tie-break
 *
 * 核心 invariant:
 *  - Cost is never permission(便宜 ≠ capability/health/security/provider-eligible/reliable/sufficient)。
 *  - Only comparable costs may compete numerically(同 domain 才比数值;USD ≠ local-relative 资源单位)。
 *  - Unknown cost is uncertainty, not a discount(≠ 0,也非 hard reject)。
 *  - Reliability is evaluated before cost(preferred 不输给 cheaper degraded)。
 */
export const COST_AWARE_ROUTING_POLICY_VERSION = "cost-aware-routing-v1"

import type { RuntimeDescriptor } from "@/lib/execution-router/types"
import type { RuntimeCostSnapshot } from "@/lib/runtimes/cost"
import type { RuntimeReliabilitySnapshot } from "@/lib/runtimes/reliability"

/** 显式 Runtime service tier(descriptor policy;minimum sufficient 的 proxy,非 capability 数量)。 */
export type RuntimeServiceTier = "lightweight" | "standard" | "heavy"

export const SERVICE_TIER_RANK: Record<RuntimeServiceTier, number> = { lightweight: 0, standard: 1, heavy: 2 }

/** Reliability band(确定性映射;insufficient sample → neutral)。 */
export type ReliabilityBand = "preferred" | "neutral" | "degraded"

export function reliabilityBand(snapshot?: RuntimeReliabilitySnapshot): ReliabilityBand {
  if (!snapshot) return "neutral"
  if (snapshot.insufficientSample || snapshot.sampleCount === 0) return "neutral"
  if (snapshot.consecutiveFailures >= 2 || (snapshot.successRate !== undefined && snapshot.successRate < 0.5)) return "degraded"
  if (snapshot.successRate !== undefined && snapshot.successRate >= 0.9 && snapshot.consecutiveFailures === 0) return "preferred"
  return "neutral"
}

export const RELIABILITY_BAND_RANK: Record<ReliabilityBand, number> = { preferred: 0, neutral: 1, degraded: 2 }

/** 可比较成本(同 domain 才允许 comparableValue 数值排序;costClass 是跨 domain 粗粒度 policy 抽象)。 */
export type RuntimeComparableCost = {
  runtimeId: string
  domain: "provider-monetary-usd" | "local-relative-resource" | "unknown"
  knowledge: "known" | "estimated" | "partial" | "unknown"
  comparableValue?: number
  costClass: "low" | "medium" | "high" | "unknown"
  source: "historical-provider-monetary" | "static-runtime-class" | "local-resource-class" | "unknown"
  policyVersion: string
}

export function buildComparableCost(runtime: RuntimeDescriptor, snapshot?: RuntimeCostSnapshot): RuntimeComparableCost {
  // derived snapshot(有样本)优先;否则静态 descriptor costClass(domain=unknown 的 policy 抽象)
  if (snapshot && snapshot.sampleCount > 0) {
    const domain = snapshot.costDomain
    if (domain === "provider-monetary-usd" && snapshot.monetary.known && snapshot.monetary.averageMicrousd !== undefined) {
      return {
        runtimeId: runtime.id,
        domain,
        knowledge: "estimated",
        comparableValue: snapshot.monetary.averageMicrousd,
        costClass: snapshot.relativeCostClass,
        source: "historical-provider-monetary",
        policyVersion: snapshot.policyVersion,
      }
    }
    if (domain === "local-relative-resource") {
      return {
        runtimeId: runtime.id,
        domain,
        knowledge: "estimated",
        costClass: snapshot.relativeCostClass,
        source: "local-resource-class",
        policyVersion: snapshot.policyVersion,
      }
    }
    return {
      runtimeId: runtime.id,
      domain,
      knowledge: "unknown",
      costClass: "unknown",
      source: "unknown",
      policyVersion: snapshot.policyVersion,
    }
  }
  return {
    runtimeId: runtime.id,
    domain: "unknown",
    knowledge: "unknown",
    costClass: runtime.economics?.costClass ?? "unknown",
    source: "static-runtime-class",
    policyVersion: COST_AWARE_ROUTING_POLICY_VERSION,
  }
}

/** 同 domain 才数值比较;不同 domain 用 costClass;unknown 保守(不冒充 low)。 */
function costRankValue(cost: RuntimeComparableCost): number {
  switch (cost.costClass) {
    case "low":
      return 0
    case "medium":
      return 1
    case "high":
      return 2
    case "unknown":
      return 3
  }
}

/** Lexicographic 决策键:分项可解释,禁止跨层抵消。 */
export type LexicographicDecisionKey = {
  /** 任务显式 preferredCapabilities 命中(0=命中,1=未命中;需求语义优先于默认够用性)。 */
  preferredCapabilityRank: number
  sufficiencyRank: number
  reliabilityBandRank: number
  costRank: number
  costDomain: string
  comparableCostValue?: number
  stableRuntimeId: string
}

export function buildLexicographicKey(input: {
  runtime: RuntimeDescriptor
  cost: RuntimeComparableCost
  band: ReliabilityBand
  preferredCapabilities?: readonly string[]
}): LexicographicDecisionKey {
  const tier = input.runtime.serviceTier ?? "standard"
  const hasPreferred =
    input.preferredCapabilities && input.preferredCapabilities.length > 0
      ? input.preferredCapabilities.some((cap) => input.runtime.capabilities.includes(cap as never))
      : false
  return {
    preferredCapabilityRank: hasPreferred ? 0 : 1,
    sufficiencyRank: SERVICE_TIER_RANK[tier],
    reliabilityBandRank: RELIABILITY_BAND_RANK[input.band],
    costRank: costRankValue(input.cost),
    costDomain: input.cost.domain,
    comparableCostValue: input.cost.comparableValue,
    stableRuntimeId: input.runtime.id,
  }
}

/** 比较两个 key:lexicographic(低者优先)。同 domain 且都 known 时 comparableValue 参与;否则 costClass。 */
export function compareLexicographicKeys(a: LexicographicDecisionKey, b: LexicographicDecisionKey): number {
  if (a.preferredCapabilityRank !== b.preferredCapabilityRank) return a.preferredCapabilityRank - b.preferredCapabilityRank
  if (a.sufficiencyRank !== b.sufficiencyRank) return a.sufficiencyRank - b.sufficiencyRank
  if (a.reliabilityBandRank !== b.reliabilityBandRank) return a.reliabilityBandRank - b.reliabilityBandRank
  // cost:同 domain + 双方 comparableValue 存在 → 数值比较;否则 costClass
  if (a.costDomain === b.costDomain && a.costDomain !== "unknown" && a.comparableCostValue !== undefined && b.comparableCostValue !== undefined) {
    if (a.comparableCostValue !== b.comparableCostValue) return a.comparableCostValue - b.comparableCostValue
  } else if (a.costRank !== b.costRank) {
    return a.costRank - b.costRank
  }
  // stable tie-break:runtime id 字典序
  return a.stableRuntimeId < b.stableRuntimeId ? -1 : a.stableRuntimeId > b.stableRuntimeId ? 1 : 0
}

/** 失败者 reason code(解释为何输给胜者;cost 相关 reason 明确分 domain 语义)。 */
export function rejectionReasonForCost(input: {
  loser: LexicographicDecisionKey
  winner: LexicographicDecisionKey
  loserCost: RuntimeComparableCost
}): string {
  if (input.loser.sufficiencyRank > input.winner.sufficiencyRank) return "higher_sufficiency_tier"
  if (input.loser.reliabilityBandRank > input.winner.reliabilityBandRank) return "lower_reliability_band"
  if (input.loserCost.domain === "unknown") return "cost_unknown"
  if (input.loser.costDomain !== input.winner.costDomain) return "higher_cross_domain_cost_class"
  return "higher_comparable_cost"
}
