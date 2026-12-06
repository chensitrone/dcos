/**
 * DCOS-RUNTIME-COST-EVIDENCE-1 unit tests:taxonomy / pricing / unknown≠zero / local≠free / snapshot。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  computeTokenCostMicrousd,
  deriveCostSnapshots,
  costClassPoints,
  PROVIDER_PRICING_V1,
  RUNTIME_COST_POLICY_VERSION,
  RELATIVE_RESOURCE_UNITS,
  type ExecutionCostEvidence,
  type ProviderPricingDescriptor,
} from "@/lib/runtimes/cost"
import { ExecutionCostStore } from "@/lib/runtimes/cost-store"

function evidence(partial: Partial<ExecutionCostEvidence>): ExecutionCostEvidence {
  return {
    version: 1,
    executionId: partial.executionId ?? "e1",
    runtimeId: partial.runtimeId ?? "hermes-agent",
    costPolicyVersion: RUNTIME_COST_POLICY_VERSION,
    createdAt: partial.createdAt ?? "2026-08-17T00:00:00.000Z",
    ...partial,
  }
}

const PRICING: ProviderPricingDescriptor = {
  providerId: "deepseek",
  providerModelId: "deepseek-v4-flash",
  dcosModelIds: ["deepseek-v4-flash"],
  currency: "USD",
  inputMicrousdPerMillionTokens: 500_000, // $0.50/1M
  outputMicrousdPerMillionTokens: 1_500_000, // $1.50/1M
  pricingVersion: "pricing-v1",
  sourceType: "provider-official",
  sourceRef: "test",
}

describe("Cost taxonomy & semantics", () => {
  it("1. cost knowledge:unknown != zero(无 monetary 字段 = 未定价,非免费)", () => {
    const e = evidence({ runtimeId: "rakazo", resourceUsage: { resourceClass: "standard" } })
    expect(e.monetaryMicrousd).toBeUndefined()
    expect(e.monetaryMicrousd === 0).toBe(false)
  })

  it("2. local != free:Rakazo resource evidence 有 resourceClass 但 monetary unknown", () => {
    const e = evidence({ runtimeId: "rakazo", resourceUsage: { resourceClass: "standard", memoryBytes: 1073741824, nanoCpus: 1e9 } })
    expect(e.resourceUsage?.resourceClass).toBe("standard")
    expect(e.monetaryMicrousd).toBeUndefined()
  })

  it("3. monetary vs relative separated:RELATIVE_RESOURCE_UNITS 是资源单位非美元", () => {
    expect(RELATIVE_RESOURCE_UNITS.light).toBe(1)
    expect(RELATIVE_RESOURCE_UNITS.standard).toBe(2)
    expect(RELATIVE_RESOURCE_UNITS.high).toBe(4)
    // 不做 USD 断言(它不是美元)
  })

  it("4. token cost integer microUSD deterministic(无浮点漂移)", () => {
    const cost = computeTokenCostMicrousd({ inputTokens: 1000, outputTokens: 500, pricing: PRICING })
    expect(cost).toBe(Math.round((1000 / 1e6) * 0.5 * 1e6 + (500 / 1e6) * 1.5 * 1e6))
    expect(cost).toBe(1250) // 0.5 + 0.75 → $0.00125
    expect(Number.isInteger(cost)).toBe(true)
  })

  it("5. pricing 缺失 → null(unknown,非 0)", () => {
    const noPrice: ProviderPricingDescriptor = {
      ...PRICING,
      inputMicrousdPerMillionTokens: undefined,
      outputMicrousdPerMillionTokens: undefined,
      inputPerMillionTokens: undefined,
      outputPerMillionTokens: undefined,
    }
    expect(computeTokenCostMicrousd({ inputTokens: 1000, outputTokens: 500, pricing: noPrice })).toBeNull()
  })

  it("6. pricing v1 无登记(deepseek-v4-flash 无可靠公开价 → 不猜)", () => {
    expect(Object.keys(PROVIDER_PRICING_V1).length).toBe(0)
  })

  it("7. costClassPoints:low>medium>high=unknown(unknown 不冒充 low)", () => {
    expect(costClassPoints("low")).toBe(2)
    expect(costClassPoints("medium")).toBe(1)
    expect(costClassPoints("high")).toBe(0)
    expect(costClassPoints("unknown")).toBe(0)
  })

  it("8. derived snapshot:无 monetary → monetary.known=false(unknown != zero)", () => {
    const snapshots = deriveCostSnapshots({
      evidences: [evidence({ runtimeId: "rakazo", resourceUsage: { resourceClass: "standard" } })],
      runtimeIds: ["rakazo"],
    })
    const s = snapshots["rakazo"]
    expect(s.monetary.known).toBe(false)
    expect(s.costDomain).toBe("local-relative-resource")
  })

  it("9. derived snapshot:zero samples → costDomain unknown", () => {
    const snapshots = deriveCostSnapshots({ evidences: [], runtimeIds: ["hermes-agent"] })
    expect(snapshots["hermes-agent"].costDomain).toBe("unknown")
    expect(snapshots["hermes-agent"].relativeCostClass).toBe("unknown")
  })

  it("10. derived snapshot:有 monetary → provider-monetary + average", () => {
    const snapshots = deriveCostSnapshots({
      evidences: [
        evidence({ runtimeId: "hermes-agent", monetaryMicrousd: 1000, pricingVersion: "pricing-v1" }),
        evidence({ runtimeId: "hermes-agent", monetaryMicrousd: 2000, pricingVersion: "pricing-v1" }),
      ],
      runtimeIds: ["hermes-agent"],
    })
    const s = snapshots["hermes-agent"]
    expect(s.monetary.known).toBe(true)
    if (s.monetary.known) expect(s.monetary.averageMicrousd).toBe(1500)
    expect(s.costDomain).toBe("provider-monetary-usd")
  })

  it("11. policy version 记录", () => {
    const snapshots = deriveCostSnapshots({ evidences: [], runtimeIds: ["rakazo"] })
    expect(snapshots["rakazo"].policyVersion).toBe(RUNTIME_COST_POLICY_VERSION)
  })

  it("12. store durable + corrupt → null(cost soft 退化,不 crash)", () => {
    const root = mkdtempSync(join(tmpdir(), "cost-"))
    try {
      const store = new ExecutionCostStore(root)
      store.save(evidence({ executionId: "e-abc", runtimeId: "hermes-agent", durationMs: 1200 }))
      expect(store.load("e-abc")?.durationMs).toBe(1200)
      writeFileSync(join(root, "cost-bad.json"), "{corrupt", "utf8")
      expect(store.load("bad")).toBeNull()
      expect(store.list().length).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
