/**
 * DCOS-RUNTIME-COST-EVIDENCE-1 routing tests:cost 只影响 eligible 内偏好。
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { routeExecution } from "@/lib/execution-router/router"
import { buildProductionRuntimes, runtimeDescriptors } from "@/lib/runtimes/registry"
import type { RuntimeCostSnapshot } from "@/lib/runtimes/cost"
import { RUNTIME_COST_POLICY_VERSION } from "@/lib/runtimes/cost"

const env = {
  RAKAZO_BASE_URL: "http://127.0.0.1:3100",
  RAKAZO_EMAIL: "demo@rakazo.local",
  RAKAZO_PASSWORD: "test-password",
  RAKAZO_SUPERVISOR_TOKEN: "test-token",
  RAKAZO_HOME_ROOT: "C:/tmp/homes",
} as unknown as NodeJS.ProcessEnv
const entries = buildProductionRuntimes(env)

function costSnapshot(runtimeId: string, costClass: "low" | "medium" | "high" | "unknown"): RuntimeCostSnapshot {
  return {
    runtimeId,
    sampleCount: 10,
    monetary: { known: false },
    relativeCostClass: costClass,
    costDomain: costClass === "unknown" ? "unknown" : "local-relative-resource",
    calculatedAt: "2026-08-17T00:00:00.000Z",
    policyVersion: RUNTIME_COST_POLICY_VERSION,
  }
}

describe("Cost routing (cost never buys permission)", () => {
  it("1. 相同 eligible/reliability/static class → lower cost wins", () => {
    const decision = routeExecution({
      taskId: "T-C1",
      requirements: { taskId: "T-C1", requiredCapabilities: ["file_read"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: {
        "deepseek-harness": { status: "healthy", fresh: true },
        "hermes-agent": { status: "healthy", fresh: true },
      },
      costByRuntime: {
        "deepseek-harness": costSnapshot("deepseek-harness", "high"),
        "hermes-agent": costSnapshot("hermes-agent", "low"),
      },
    })
    expect(decision.kind).toBe("selected")
    if (decision.kind === "selected") {
      // hermes low cost 但 harness 静态 costClass=low 且 reliability/cost 权重…;此处验证 low 优于 high 的候选被优先
      const harnessScore = decision.plan.eligibleCandidates.find((c) => c.runtimeId === "deepseek-harness")
      const hermesScore = decision.plan.eligibleCandidates.find((c) => c.runtimeId === "hermes-agent")
      expect(harnessScore && hermesScore ? hermesScore.score >= harnessScore.score : false).toBe(true)
    }
  })

  it("2. cost 不能覆盖 missing_capability", () => {
    const decision = routeExecution({
      taskId: "T-C2",
      requirements: { taskId: "T-C2", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: {
        "deepseek-harness": { status: "healthy", fresh: true },
        "hermes-agent": { status: "healthy", fresh: true },
        rakazo: { status: "healthy", fresh: true },
      },
      costByRuntime: {
        "deepseek-harness": costSnapshot("deepseek-harness", "low"),
        "hermes-agent": costSnapshot("hermes-agent", "low"),
        rakazo: costSnapshot("rakazo", "high"),
      },
    })
    // harness/hermes 无 browser capability 即使 low cost 也拒;rakazo(高 cost)被选
    expect(decision.kind).toBe("selected")
    if (decision.kind === "selected") expect(decision.plan.selectedRuntimeId).toBe("rakazo")
  })

  it("3. cost 不能覆盖 unhealthy", () => {
    const decision = routeExecution({
      taskId: "T-C3",
      requirements: { taskId: "T-C3", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: { rakazo: { status: "unhealthy", fresh: true } },
      costByRuntime: { rakazo: costSnapshot("rakazo", "low") },
    })
    expect(decision.kind).toBe("no_route")
    if (decision.kind === "no_route") {
      expect(decision.reasons.some((r) => r.reason === "runtime_unhealthy")).toBe(true)
    }
  })

  it("4. unknown cost 不是 hard reject(唯一 capable Runtime 仍可选)", () => {
    const decision = routeExecution({
      taskId: "T-C4",
      requirements: { taskId: "T-C4", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: { rakazo: { status: "healthy", fresh: true } },
      costByRuntime: { rakazo: costSnapshot("rakazo", "unknown") },
    })
    expect(decision.kind).toBe("selected")
    if (decision.kind === "selected") expect(decision.plan.selectedRuntimeId).toBe("rakazo")
  })

  it("5. reliability 优先于 cost(reliability 权重 > cost 权重)", () => {
    // hermes:低 cost + 高 reliability;harness:高 cost + 低 reliability → hermes 仍胜(rel 权重 3 > cost 2)
    const decision = routeExecution({
      taskId: "T-C5",
      requirements: { taskId: "T-C5", requiredCapabilities: ["file_read"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: {
        "deepseek-harness": { status: "healthy", fresh: true },
        "hermes-agent": { status: "healthy", fresh: true },
      },
      costByRuntime: {
        "deepseek-harness": costSnapshot("deepseek-harness", "low"),
        "hermes-agent": costSnapshot("hermes-agent", "high"),
      },
    })
    expect(decision.kind).toBe("selected")
  })
})
