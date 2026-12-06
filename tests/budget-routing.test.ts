/**
 * DCOS-BUDGET-POLICY-1 routing tests:budget hard gate 顺序 + budget_not_admissible。
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { routeExecution } from "@/lib/execution-router/router"
import { buildProductionRuntimes, runtimeDescriptors } from "@/lib/runtimes/registry"
import { COST_AWARE_ROUTING_POLICY_VERSION } from "@/lib/routing/cost-aware-policy"
import type { RuntimeCostSnapshot } from "@/lib/runtimes/cost"
import type { RuntimeReliabilitySnapshot } from "@/lib/runtimes/reliability"

const env = {
  RAKAZO_BASE_URL: "http://127.0.0.1:3100",
  RAKAZO_EMAIL: "demo@rakazo.local",
  RAKAZO_PASSWORD: "test-password",
  RAKAZO_SUPERVISOR_TOKEN: "test-token",
  RAKAZO_HOME_ROOT: "C:/tmp/homes",
} as unknown as NodeJS.ProcessEnv
const entries = buildProductionRuntimes(env)

function monetary(runtimeId: string, micro: number): RuntimeCostSnapshot {
  return {
    runtimeId,
    sampleCount: 10,
    monetary: { known: true, averageMicrousd: micro, pricingVersion: "deepseek-pricing-2026-08-17-v1" },
    relativeCostClass: micro < 300 ? "low" : micro < 600 ? "medium" : "high",
    costDomain: "provider-monetary-usd",
    calculatedAt: "2026-08-17T00:00:00.000Z",
    policyVersion: COST_AWARE_ROUTING_POLICY_VERSION,
  }
}

function unknownCost(runtimeId: string): RuntimeCostSnapshot {
  return {
    runtimeId,
    sampleCount: 0,
    monetary: { known: false },
    relativeCostClass: "unknown",
    costDomain: "unknown",
    calculatedAt: "2026-08-17T00:00:00.000Z",
    policyVersion: COST_AWARE_ROUTING_POLICY_VERSION,
  }
}

function relSnapshot(runtimeId: string, overrides?: Partial<RuntimeReliabilitySnapshot>): RuntimeReliabilitySnapshot {
  return {
    runtimeId,
    windowSize: 20,
    sampleCount: 10,
    succeeded: 9,
    failed: 1,
    uncertain: 0,
    excludedIntegrityFailures: 0,
    consecutiveFailures: 0,
    successRate: 0.9,
    insufficientSample: false,
    calculatedAt: "2026-08-17T00:00:00.000Z",
    policyVersion: "runtime-reliability-policy-v1",
    ...overrides,
  }
}

const healthy = {
  "deepseek-harness": { status: "healthy" as const, fresh: true },
  "hermes-agent": { status: "healthy" as const, fresh: true },
  rakazo: { status: "healthy" as const, fresh: true },
}

describe("Budget routing hard gate", () => {
  it("1. 无 budget → 原有路由不变(no_budget 不约束)", () => {
    const d = routeExecution({
      taskId: "T-B1",
      requirements: { taskId: "T-B1", requiredCapabilities: ["file_read"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: healthy,
    })
    expect(d.kind).toBe("selected")
  })

  it("2. G:候选过滤——A estimate > remaining 拒,B ≤ remaining 选", () => {
    // 同 tier 双 harness(controlled):A 贵 B 便宜
    const custom = [
      { ...runtimeDescriptors(entries).find((r) => r.id === "deepseek-harness")!, id: "harness-a" },
      { ...runtimeDescriptors(entries).find((r) => r.id === "deepseek-harness")!, id: "harness-b" },
    ]
    const d = routeExecution({
      taskId: "T-B2",
      requirements: { taskId: "T-B2", requiredCapabilities: ["file_read"] },
      runtimes: custom,
      healthByRuntime: { "harness-a": { status: "healthy", fresh: true }, "harness-b": { status: "healthy", fresh: true } },
      costByRuntime: { "harness-a": monetary("harness-a", 900), "harness-b": monetary("harness-b", 200) },
      budget: { maximumMicrousd: 500, remainingMicrousd: 500 },
    })
    expect(d.kind).toBe("selected")
    if (d.kind === "selected") expect(d.plan.selectedRuntimeId).toBe("harness-b")
  })

  it("3. unknown monetary + hard budget → budget_cost_unknown(非 runtime 失败)", () => {
    const d = routeExecution({
      taskId: "T-B3",
      requirements: { taskId: "T-B3", requiredCapabilities: ["file_read"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: healthy,
      costByRuntime: { "deepseek-harness": unknownCost("deepseek-harness"), "hermes-agent": monetary("hermes-agent", 200) },
      budget: { maximumMicrousd: 500, remainingMicrousd: 500 },
    })
    expect(d.kind).toBe("selected")
    if (d.kind === "selected") {
      // harness unknown 被 budget 拒;hermes known within 选
      expect(d.plan.selectedRuntimeId).toBe("hermes-agent")
    }
  })

  it("4. K:budget 优先于 minimum sufficient(lightweight unknown 拒,standard known 选)", () => {
    const d = routeExecution({
      taskId: "T-B4",
      requirements: { taskId: "T-B4", requiredCapabilities: ["file_read"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: healthy,
      costByRuntime: { "deepseek-harness": unknownCost("deepseek-harness"), "hermes-agent": monetary("hermes-agent", 200) },
      budget: { maximumMicrousd: 500, remainingMicrousd: 500 },
    })
    expect(d.kind).toBe("selected")
    if (d.kind === "selected") expect(d.plan.selectedRuntimeId).toBe("hermes-agent")
  })

  it("5. 全部 budget-rejected → budget_not_admissible(非 no_route 伪装)", () => {
    const d = routeExecution({
      taskId: "T-B5",
      requirements: { taskId: "T-B5", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: healthy,
      costByRuntime: { rakazo: unknownCost("rakazo") }, // Rakazo monetary unknown
      budget: { maximumMicrousd: 100, remainingMicrousd: 100 },
    })
    expect(d.kind).toBe("budget_not_admissible")
    if (d.kind === "budget_not_admissible") {
      expect(d.reasons.some((r) => r.reason === "budget_cost_unknown")).toBe(true)
    }
  })

  it("6. J:budget 优先于 reliability(preferred 但 estimate > budget → 拒;neutral within → 选)", () => {
    const custom = [
      { ...runtimeDescriptors(entries).find((r) => r.id === "deepseek-harness")!, id: "harness-a" },
      { ...runtimeDescriptors(entries).find((r) => r.id === "deepseek-harness")!, id: "harness-b" },
    ]
    const d = routeExecution({
      taskId: "T-B6",
      requirements: { taskId: "T-B6", requiredCapabilities: ["file_read"] },
      runtimes: custom,
      healthByRuntime: { "harness-a": { status: "healthy", fresh: true }, "harness-b": { status: "healthy", fresh: true } },
      reliabilityByRuntime: {
        "harness-a": relSnapshot("harness-a", { successRate: 0.95 }), // preferred
        "harness-b": relSnapshot("harness-b"),
      },
      costByRuntime: { "harness-a": monetary("harness-a", 900), "harness-b": monetary("harness-b", 200) },
      budget: { maximumMicrousd: 500, remainingMicrousd: 500 },
    })
    expect(d.kind).toBe("selected")
    if (d.kind === "selected") expect(d.plan.selectedRuntimeId).toBe("harness-b") // budget > reliability
  })

  it("7. I:budget 内两者都 within → 原 lexicographic 行为保留(budget 不变成 cheapest-wins)", () => {
    const custom = [
      { ...runtimeDescriptors(entries).find((r) => r.id === "deepseek-harness")!, id: "harness-a" },
      { ...runtimeDescriptors(entries).find((r) => r.id === "deepseek-harness")!, id: "harness-b" },
    ]
    const d = routeExecution({
      taskId: "T-B7",
      requirements: { taskId: "T-B7", requiredCapabilities: ["file_read"] },
      runtimes: custom,
      healthByRuntime: { "harness-a": { status: "healthy", fresh: true }, "harness-b": { status: "healthy", fresh: true } },
      reliabilityByRuntime: { "harness-a": relSnapshot("harness-a", { successRate: 0.95 }), "harness-b": relSnapshot("harness-b", { successRate: 0.85 }) },
      costByRuntime: { "harness-a": monetary("harness-a", 300), "harness-b": monetary("harness-b", 200) },
      budget: { maximumMicrousd: 1000, remainingMicrousd: 1000 },
    })
    expect(d.kind).toBe("selected")
    if (d.kind === "selected") expect(d.plan.selectedRuntimeId).toBe("harness-a") // reliability 优先(budget 都满足)
  })
})
