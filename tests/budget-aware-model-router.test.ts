/**
 * DCOS-BUDGET-AWARE-MODEL-ROUTING-1 unit tests:TEST-1~6 验收。
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { selectBudgetAwareModel, modelReservationEstimate } from "@/lib/model-router/budget-aware"
import type { ModelDescriptor } from "@/lib/model-router/types"
import type { ExecutionCostEvidence } from "@/lib/runtimes/cost"

function mkModel(partial: Partial<ModelDescriptor>): ModelDescriptor {
  return {
    descriptorVersion: 1,
    id: "m-default",
    provider: "deepseek",
    model: "deepseek-v4-flash",
    supportedRuntimeIds: ["hermes-agent"],
    capabilities: ["general_reasoning", "tool_reasoning", "structured_output"],
    contextClass: "medium",
    economics: { costClass: "medium" },
    performance: { latencyClass: "balanced" },
    reliability: { class: "pilot" },
    security: { hiddenStatePortable: false },
    availability: { enabled: true },
    origin: "real",
    priority: 1,
    ...partial,
  }
}

function evidence(modelId: string, micro: number): ExecutionCostEvidence {
  return {
    version: 1,
    executionId: "e-" + modelId + "-" + micro,
    runtimeId: "hermes-agent",
    modelId,
    monetaryMicrousd: micro,
    costPolicyVersion: "runtime-cost-policy-v1",
    createdAt: "t",
  }
}

const noBudget = { requiredCapabilities: [] }

describe("Budget-aware model selection(TEST-1~6)", () => {
  it("TEST-1. Cheap but insufficient:capability 不足的便宜模型不能选", () => {
    const cheapInsufficient = mkModel({ id: "cheap-x", capabilities: ["general_reasoning"], economics: { costClass: "low" }, serviceTier: "lightweight" })
    const sufficient = mkModel({ id: "sufficient-y", capabilities: ["general_reasoning", "tool_reasoning", "structured_output", "code_generation"], economics: { costClass: "high" } })
    const result = selectBudgetAwareModel({
      candidates: [cheapInsufficient, sufficient],
      requirements: { requiredCapabilities: ["code_generation"] },
      runtimeId: "hermes-agent",
      costEvidences: [evidence("cheap-x", 100), evidence("sufficient-y", 500)],
    })
    expect(result.outcome).toBe("selected")
    if (result.outcome === "selected") expect(result.selected.model.id).toBe("sufficient-y")
  })

  it("TEST-2. Frontier model unnecessary:minimum sufficient 优先于过度 tier(即使更贵也不因此选 frontier)", () => {
    const min = mkModel({ id: "min-a", serviceTier: "lightweight", reliability: { class: "stable" }, economics: { costClass: "low" } })
    const frontier = mkModel({ id: "frontier-b", serviceTier: "frontier", reliability: { class: "stable" }, economics: { costClass: "high" } })
    const result = selectBudgetAwareModel({
      candidates: [min, frontier],
      requirements: noBudget,
      runtimeId: "hermes-agent",
      costEvidences: [evidence("min-a", 200), evidence("frontier-b", 400)],
    })
    expect(result.outcome).toBe("selected")
    if (result.outcome === "selected") expect(result.selected.model.id).toBe("min-a")
  })

  it("TEST-3. Premium over budget + smaller sufficient allowed:frontier 超预算,较小足够模型被选", () => {
    const frontier = mkModel({ id: "frontier-a", serviceTier: "frontier", economics: { costClass: "high" } })
    const min = mkModel({ id: "min-b", serviceTier: "lightweight", economics: { costClass: "low" } })
    const result = selectBudgetAwareModel({
      candidates: [frontier, min],
      requirements: noBudget,
      runtimeId: "hermes-agent",
      budget: { remainingMicrousd: 30 },
      costEvidences: [evidence("frontier-a", 60), evidence("min-b", 25)],
    })
    expect(result.outcome).toBe("selected")
    if (result.outcome === "selected") {
      expect(result.selected.model.id).toBe("min-b")
      expect(result.selected.reservationEstimateMicrousd).toBe(25)
    }
  })

  it("TEST-4. All sufficient over budget → budget_not_admissible(不调用 insufficient 便宜模型)", () => {
    const a = mkModel({ id: "a-sufficient", serviceTier: "standard" })
    const b = mkModel({ id: "b-sufficient", serviceTier: "lightweight" })
    const c = mkModel({ id: "c-insufficient", capabilities: ["general_reasoning"] })
    const result = selectBudgetAwareModel({
      candidates: [a, b, c],
      requirements: { requiredCapabilities: ["tool_reasoning"] },
      runtimeId: "hermes-agent",
      budget: { remainingMicrousd: 20 },
      costEvidences: [evidence("a-sufficient", 40), evidence("b-sufficient", 30), evidence("c-insufficient", 5)],
    })
    expect(result.outcome).toBe("budget_not_admissible")
    if (result.outcome === "budget_not_admissible") {
      // c 因 capability 不足被 hard filter 拒(budget 不能复活);a/b 因超预算
      expect(result.sufficientCount).toBe(2)
    }
  })

  it("TEST-5. Reliability before cost:同 sufficient tier 内 reliability 优先于 cost", () => {
    const stable = mkModel({ id: "stable-a", serviceTier: "standard", reliability: { class: "stable" }, economics: { costClass: "medium" } })
    const experimental = mkModel({ id: "experimental-b", serviceTier: "standard", reliability: { class: "experimental" }, economics: { costClass: "low" } })
    const result = selectBudgetAwareModel({
      candidates: [stable, experimental],
      requirements: noBudget,
      runtimeId: "hermes-agent",
      costEvidences: [evidence("stable-a", 200), evidence("experimental-b", 100)],
    })
    expect(result.outcome).toBe("selected")
    if (result.outcome === "selected") expect(result.selected.model.id).toBe("stable-a") // 贵的但更可靠
  })

  it("TEST-6. Deterministic tie:同 sufficiency/reliability/cost → 100 次同一选择", () => {
    const a = mkModel({ id: "alpha", provider: "deepseek", serviceTier: "standard", reliability: { class: "pilot" } })
    const b = mkModel({ id: "beta", provider: "openrouter", serviceTier: "standard", reliability: { class: "pilot" } })
    const picks = new Set<string>()
    for (let i = 0; i < 100; i++) {
      const result = selectBudgetAwareModel({
        candidates: [a, b],
        requirements: noBudget,
        runtimeId: "hermes-agent",
        costEvidences: [evidence("alpha", 100), evidence("beta", 100)],
      })
      expect(result.outcome).toBe("selected")
      if (result.outcome === "selected") picks.add(result.selected.model.id)
    }
    expect(picks.size).toBe(1)
  })

  it("7. cost evidence missing + hard budget → model_cost_evidence_missing fail closed", () => {
    const m = mkModel({ id: "no-evidence" })
    const result = selectBudgetAwareModel({
      candidates: [m],
      requirements: noBudget,
      runtimeId: "hermes-agent",
      budget: { remainingMicrousd: 100 },
      costEvidences: [], // 无历史 evidence
    })
    expect(result.outcome).toBe("budget_not_admissible")
  })

  it("8. cost evidence missing + no budget → 正常可选(unknown ≠ hard reject)", () => {
    const m = mkModel({ id: "no-evidence" })
    const result = selectBudgetAwareModel({
      candidates: [m],
      requirements: noBudget,
      runtimeId: "hermes-agent",
      costEvidences: [],
    })
    expect(result.outcome).toBe("selected")
  })

  it("9. modelReservationEstimate:per-model historical average", () => {
    expect(modelReservationEstimate("m1", [evidence("m1", 300), evidence("m1", 500)])).toBe(400)
    expect(modelReservationEstimate("m2", [evidence("m1", 300)])).toBeNull()
  })

  it("10. orderedAdmissible 确定性顺序(reserve race 重试顺序)", () => {
    const a = mkModel({ id: "a", serviceTier: "lightweight", economics: { costClass: "low" } })
    const b = mkModel({ id: "b", serviceTier: "standard", economics: { costClass: "medium" } })
    const result = selectBudgetAwareModel({
      candidates: [b, a],
      requirements: noBudget,
      runtimeId: "hermes-agent",
      costEvidences: [evidence("a", 100), evidence("b", 200)],
    })
    expect(result.outcome).toBe("selected")
    if (result.outcome === "selected") {
      expect(result.orderedAdmissible.map((c) => c.model.id)).toEqual(["a", "b"]) // minimum sufficient 先
    }
  })
})
