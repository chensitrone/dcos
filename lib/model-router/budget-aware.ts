/**
 * Budget-Aware Model Router（DCOS-BUDGET-AWARE-MODEL-ROUTING-1）。
 *
 * Runtime 已选定后 → Model candidates 受治理选择:
 *   Capability/Security/Provider hard filter → sufficientCandidates
 *   → Budget Hard Gate → budget-admissible
 *   → Minimum Sufficient → Reliability → Cost → Deterministic Tie-break
 *
 * 核心原则:
 *  - Budget may remove an unaffordable Model from eligibility.
 *  - Budget may never authorize an insufficient Model.
 *  - Affordability check ≠ authority;最终 authority 来自 durable reservation(No reservation, no invocation)。
 *  - no_sufficient_model(能力不足) 与 budget_not_admissible(有能力但预算拒) 必须区分。
 */
import { MODEL_DESCRIPTOR_VERSION, type ModelCandidateScore, type ModelDescriptor, type ModelRequirements } from "./types"
import { isModelEligible } from "./eligibility"
import type { ExecutionCostEvidence } from "@/lib/runtimes/cost"

export const BUDGET_AWARE_MODEL_ROUTING_POLICY_VERSION = "budget-aware-model-routing-v1"

export type ModelSufficiencyTier = "lightweight" | "standard" | "frontier"

export const MODEL_SUFFICIENCY_RANK: Record<ModelSufficiencyTier, number> = { lightweight: 0, standard: 1, frontier: 2 }

export type BudgetAwareModelCandidate = {
  model: ModelDescriptor
  sufficient: boolean
  hardRejection?: { reason: string; detail: string }
  /** 该 model 的 pre-execution reservation estimate(historical average;null = cost evidence missing)。 */
  reservationEstimateMicrousd?: number
  budgetEligible: boolean
  budgetRejection?: "model_budget_not_admissible" | "model_cost_evidence_missing"
}

export type BudgetAwareModelSelection =
  | {
      outcome: "selected"
      selected: BudgetAwareModelCandidate
      /** 按确定性顺序排列的 admissible candidates(reserve race 时按此顺序重试)。 */
      orderedAdmissible: BudgetAwareModelCandidate[]
      reasons: string[]
    }
  | {
      outcome: "budget_not_admissible"
      sufficientCount: number
      reasons: string[]
    }
  | {
      outcome: "no_sufficient_model"
      reasons: string[]
    }

/** Per-model reservation estimate:该 model 的 historical average monetary cost(有样本);无 → null(missing)。 */
export function modelReservationEstimate(modelId: string, evidences: ExecutionCostEvidence[]): number | null {
  const own = evidences.filter((e) => e.modelId === modelId && typeof e.monetaryMicrousd === "number")
  if (own.length === 0) return null
  const total = own.reduce((s, e) => s + (e.monetaryMicrousd ?? 0), 0)
  return Math.round(total / own.length)
}

/** Lexicographic 决策键:sufficiency tier → reliability → cost → stable tie(providerId+modelId)。 */
function compareCandidates(a: BudgetAwareModelCandidate, b: BudgetAwareModelCandidate): number {
  const aTier = a.model.serviceTier ?? "standard"
  const bTier = b.model.serviceTier ?? "standard"
  if (MODEL_SUFFICIENCY_RANK[aTier] !== MODEL_SUFFICIENCY_RANK[bTier]) {
    return MODEL_SUFFICIENCY_RANK[aTier] - MODEL_SUFFICIENCY_RANK[bTier]
  }
  const relRank = (m: ModelDescriptor): number => (m.reliability.class === "stable" ? 0 : m.reliability.class === "pilot" ? 1 : 2)
  if (relRank(a.model) !== relRank(b.model)) return relRank(a.model) - relRank(b.model)
  // cost:已知 estimate 低者优先;unknown 保守排后
  const aCost = a.reservationEstimateMicrousd
  const bCost = b.reservationEstimateMicrousd
  if (aCost !== undefined && bCost !== undefined && aCost !== bCost) return aCost - bCost
  // stable tie-break:providerId + modelId 字典序
  const aKey = a.model.provider + "|" + a.model.id
  const bKey = b.model.provider + "|" + b.model.id
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0
}

/** 纯函数 selection(确定性,无 IO)。 */
export function selectBudgetAwareModel(input: {
  candidates: ModelDescriptor[]
  requirements: ModelRequirements
  runtimeId: string
  budget?: { remainingMicrousd: number }
  /** per-model historical cost evidence(用于 reservation estimate;无 → model_cost_evidence_missing)。 */
  costEvidences?: ExecutionCostEvidence[]
  /** DCOS-MODEL-CAPABILITY-EVIDENCE-1:capability evidence gate(可选;提供则 claim 需 evidence 支撑)。 */
  capabilityEvidence?: {
    assert: (input: { providerId: string; modelId: string; runtimeId: string; requiredCapabilities: string[] }) => { aggregate: "all_verified" | "provisional_allowed" | "unknown_fail_closed" | "unsupported" }
    /** provisional 仅当 policy 显式允许才 eligible(默认 false:无实证不可进 sufficient set)。 */
    allowProvisional?: boolean
  }
  /** DCOS-MODEL-EVIDENCE-DRIFT-1:evidence lifecycle gate(可选;提供则 invalidated/stale/suspect 不进入 sufficient set)。 */
  driftCheck?: {
    state: (input: { providerId: string; modelId: string; runtimeId: string }) => "active" | "suspect" | "stale" | "invalidated" | undefined
    /** suspect policy(默认 false:证据存疑不用于 hard routing,需重 probe 后恢复)。 */
    allowSuspect?: boolean
  }
}): BudgetAwareModelSelection {
  // 1) hard filter(capability/security/provider/runtime)先于 budget
  const sufficient: BudgetAwareModelCandidate[] = []
  const rejectedReasons: string[] = []
  for (const model of input.candidates) {
    const result = isModelEligible(model, input.requirements, input.runtimeId)
    if (!result.eligible) {
      rejectedReasons.push(`${model.id}:${result.rejection.reason}`)
      continue
    }
    // DCOS-MODEL-CAPABILITY-EVIDENCE-1:claim 需 evidence 支撑(unknown → fail closed;unsupported → 硬拒)
    if (input.capabilityEvidence && input.requirements.requiredCapabilities.length > 0) {
      const assertion = input.capabilityEvidence.assert({
        providerId: model.provider,
        modelId: model.id,
        runtimeId: input.runtimeId,
        requiredCapabilities: input.requirements.requiredCapabilities,
      })
      if (assertion.aggregate === "unsupported") {
        rejectedReasons.push(`${model.id}:capability_evidence_unsupported`)
        continue
      }
      if (assertion.aggregate === "unknown_fail_closed") {
        rejectedReasons.push(`${model.id}:capability_evidence_unknown_fail_closed`)
        continue
      }
      // provisional:仅 policy 显式 allowProvisional=true 才 eligible(否则等同无实证 → 拒)
      if (assertion.aggregate === "provisional_allowed" && !(input.capabilityEvidence.allowProvisional ?? false)) {
        rejectedReasons.push(`${model.id}:capability_evidence_provisional_not_allowed_by_policy`)
        continue
      }
      // all_verified / provisional_allowed → 保留
    }
    // DCOS-MODEL-EVIDENCE-DRIFT-1:drift gate(invalidated/stale 硬拒;suspect 默认拒,allowSuspect 显式放行)
    if (input.driftCheck) {
      const state = input.driftCheck.state({ providerId: model.provider, modelId: model.id, runtimeId: input.runtimeId })
      if (state === "invalidated") {
        rejectedReasons.push(`${model.id}:evidence_drift_invalidated`)
        continue
      }
      if (state === "stale") {
        rejectedReasons.push(`${model.id}:evidence_drift_stale`)
        continue
      }
      if (state === "suspect" && !(input.driftCheck.allowSuspect ?? false)) {
        rejectedReasons.push(`${model.id}:evidence_drift_suspect`)
        continue
      }
      // active / undefined(无 drift 记录) → 保留
    }
    const estimate = modelReservationEstimate(model.id, input.costEvidences ?? [])
    sufficient.push({
      model,
      sufficient: true,
      reservationEstimateMicrousd: estimate ?? undefined,
      budgetEligible: true,
    })
  }
  if (sufficient.length === 0) {
    return { outcome: "no_sufficient_model", reasons: rejectedReasons }
  }

  // 2) budget hard gate(有 hard budget 时;estimate missing → fail closed;estimate > remaining → inadmissible)
  const admissible: BudgetAwareModelCandidate[] = []
  const budgetRejectedReasons: string[] = []
  for (const candidate of sufficient) {
    if (!input.budget) {
      admissible.push(candidate)
      continue
    }
    if (candidate.reservationEstimateMicrousd === undefined) {
      candidate.budgetEligible = false
      candidate.budgetRejection = "model_cost_evidence_missing"
      budgetRejectedReasons.push(`${candidate.model.id}:model_cost_evidence_missing`)
      continue
    }
    if (candidate.reservationEstimateMicrousd > input.budget.remainingMicrousd) {
      candidate.budgetEligible = false
      candidate.budgetRejection = "model_budget_not_admissible"
      budgetRejectedReasons.push(`${candidate.model.id}:model_budget_not_admissible(estimate=${candidate.reservationEstimateMicrousd}>remaining=${input.budget.remainingMicrousd})`)
      continue
    }
    admissible.push(candidate)
  }

  if (admissible.length === 0) {
    return {
      outcome: "budget_not_admissible",
      sufficientCount: sufficient.length,
      reasons: [...rejectedReasons, ...budgetRejectedReasons],
    }
  }

  // 3) lexicographic 排序(minimum sufficient → reliability → cost → stable tie)
  const ordered = admissible.slice().sort(compareCandidates)
  return {
    outcome: "selected",
    selected: ordered[0],
    orderedAdmissible: ordered,
    reasons: [`selected=${ordered[0].model.id}(${ordered[0].model.serviceTier ?? "standard"} tier, estimate=${ordered[0].reservationEstimateMicrousd}µ$)`],
  }
}

/**
 * Reservation race handling(§9):按确定性顺序 reserve;denied → 下一候选(bounded)。
 * reserve 回调必须使用跨进程锁内重载的 authoritative state(实际 BudgetReservationStore.reserve)。
 */
export function reserveWithBudgetRace(input: {
  orderedAdmissible: BudgetAwareModelCandidate[]
  reserve: (estimate: number) => { ok: boolean }
}): { ok: true; modelId: string; estimate: number } | { ok: false; reason: string } {
  for (const candidate of input.orderedAdmissible) {
    const estimate = candidate.reservationEstimateMicrousd
    if (estimate === undefined) continue
    const r = input.reserve(estimate)
    if (r.ok) return { ok: true, modelId: candidate.model.id, estimate }
    // denied(race/busy/remaining 不足)→ 尝试下一候选(lock 内重载 authoritative state 由 store 保证)
  }
  return { ok: false, reason: "budget_not_admissible" }
}
