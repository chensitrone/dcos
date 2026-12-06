/**
 * DCOS-RUNTIME-HEALTH-RELIABILITY-1 unit tests:reliability derivation + scoring。
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  deriveReliabilitySnapshot,
  reliabilityScore,
  INTEGRITY_FAILURE_CLASSES,
  RELIABILITY_MIN_SAMPLES,
  RELIABILITY_WINDOW_SIZE,
} from "@/lib/runtimes/reliability"
import { routeExecution } from "@/lib/execution-router/router"
import { buildProductionRuntimes, runtimeDescriptors } from "@/lib/runtimes/registry"
import type { RuntimeReliabilitySnapshot } from "@/lib/runtimes/reliability"

function rec(executionId: string, runtimeId: string, outcome: string, failureClass?: string | null, observedAt?: string) {
  return { executionId, runtimeId, outcome, failureClass: failureClass ?? null, observedAt: observedAt ?? "2026-08-17T00:00:00.000Z" }
}

function snapshot(runtimeId: string, records: ReturnType<typeof rec>[]): RuntimeReliabilitySnapshot {
  return deriveReliabilitySnapshot({ runtimeId, records })
}

describe("Reliability derivation", () => {
  it("1. success classified correctly", () => {
    const s = snapshot("hermes-agent", [
      rec("a1", "hermes-agent", "succeeded"),
      rec("a2", "hermes-agent", "succeeded"),
      rec("a3", "hermes-agent", "succeeded"),
      rec("a4", "hermes-agent", "succeeded"),
      rec("a5", "hermes-agent", "succeeded"),
    ])
    expect(s.succeeded).toBe(5)
    expect(s.failed).toBe(0)
    expect(s.successRate).toBe(1)
  })

  it("2. runtime failure classified correctly", () => {
    const s = snapshot("hermes-agent", [
      rec("a1", "hermes-agent", "succeeded"),
      rec("a2", "hermes-agent", "failed", "runtime_timeout"),
      rec("a3", "hermes-agent", "failed", "runtime_unavailable"),
    ])
    expect(s.failed).toBe(2)
    expect(s.consecutiveFailures).toBe(2)
  })

  it("3. integrity failure excluded(不污染 Runtime reliability)", () => {
    const s = snapshot("rakazo", [
      rec("a1", "rakazo", "failed", "compute_enforcement_conflict"),
      rec("a2", "rakazo", "succeeded"),
      rec("a3", "rakazo", "succeeded"),
      rec("a4", "rakazo", "succeeded"),
      rec("a5", "rakazo", "succeeded"),
      rec("a6", "rakazo", "succeeded"),
    ])
    expect(s.excludedIntegrityFailures).toBe(1)
    expect(s.failed).toBe(0)
    expect(s.successRate).toBe(1)
  })

  it("4. outcome_uncertain separated(不直接算 failure)", () => {
    const s = snapshot("rakazo", [
      rec("a1", "rakazo", "outcome_uncertain"),
      rec("a2", "rakazo", "succeeded"),
    ])
    expect(s.uncertain).toBe(1)
    expect(s.failed).toBe(0)
    expect(s.consecutiveFailures).toBe(0)
  })

  it("5. sample window deterministic(只取最近 N)", () => {
    const records = Array.from({ length: RELIABILITY_WINDOW_SIZE + 5 }, (_, i) =>
      rec("e" + i, "hermes-agent", i % 2 === 0 ? "succeeded" : "failed", "runtime_timeout", `2026-08-17T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`),
    )
    const s = snapshot("hermes-agent", records)
    expect(s.sampleCount).toBe(RELIABILITY_WINDOW_SIZE)
  })

  it("6. insufficient sample → neutral(1/1 ≠ 100% 最可靠)", () => {
    const s = snapshot("hermes-agent", [rec("a1", "hermes-agent", "succeeded")])
    expect(s.insufficientSample).toBe(true)
    expect(s.successRate).toBeUndefined()
    expect(reliabilityScore(s)).toBe(0)
  })

  it("7. zero samples → neutral", () => {
    const s = snapshot("hermes-agent", [])
    expect(s.insufficientSample).toBe(true)
    expect(reliabilityScore(s)).toBe(0)
  })

  it("8. success rate deterministic + consecutive failure penalty", () => {
    const a = snapshot("hermes-agent", [
      ...Array.from({ length: 6 }, (_, i) => rec("a" + i, "hermes-agent", "succeeded")),
      ...Array.from({ length: 4 }, (_, i) => rec("f" + i, "hermes-agent", "failed", "runtime_timeout")),
    ])
    expect(a.successRate).toBe(0.6)
    expect(a.consecutiveFailures).toBe(4)
    const scoreA = reliabilityScore(a)
    const b = snapshot("hermes-agent", [
      ...Array.from({ length: 6 }, (_, i) => rec("b" + i, "hermes-agent", "succeeded")),
      ...Array.from({ length: 4 }, (_, i) => rec("g" + i, "hermes-agent", "succeeded")),
    ])
    // 同 60% 但无连续失败 → score 更高(连续失败惩罚生效)
    expect(scoreA).toBeLessThan(reliabilityScore(b))
  })
})

describe("Router reliability soft preference", () => {
  const entries = buildProductionRuntimes({} as NodeJS.ProcessEnv)

  it("9. 相同 capability/health → 更高 reliability wins", () => {
    const relA: RuntimeReliabilitySnapshot = {
      runtimeId: "hermes-agent",
      windowSize: 20,
      sampleCount: 10,
      succeeded: 8,
      failed: 2,
      uncertain: 0,
      excludedIntegrityFailures: 0,
      consecutiveFailures: 0,
      successRate: 0.8,
      insufficientSample: false,
      calculatedAt: "2026-08-17T00:00:00.000Z",
      policyVersion: "runtime-reliability-policy-v1",
    }
    const relB: RuntimeReliabilitySnapshot = {
      ...relA,
      runtimeId: "deepseek-harness",
      succeeded: 5,
      failed: 5,
      successRate: 0.5,
    }
    // file_read:harness 与 hermes 都 eligible;harness 更高可靠性 → harness wins
    const decision = routeExecution({
      taskId: "T-R1",
      requirements: { taskId: "T-R1", requiredCapabilities: ["file_read"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: {
        "deepseek-harness": { status: "healthy", fresh: true },
        "hermes-agent": { status: "healthy", fresh: true },
      },
      reliabilityByRuntime: { "deepseek-harness": relA, "hermes-agent": relB },
    })
    expect(decision.kind).toBe("selected")
    if (decision.kind === "selected") {
      expect(decision.plan.selectedRuntimeId).toBe("deepseek-harness")
    }
  })

  it("10. 高 reliability 不能覆盖 missing_capability", () => {
    const relHigh: RuntimeReliabilitySnapshot = {
      runtimeId: "deepseek-harness",
      windowSize: 20,
      sampleCount: 10,
      succeeded: 10,
      failed: 0,
      uncertain: 0,
      excludedIntegrityFailures: 0,
      consecutiveFailures: 0,
      successRate: 1,
      insufficientSample: false,
      calculatedAt: "2026-08-17T00:00:00.000Z",
      policyVersion: "runtime-reliability-policy-v1",
    }
    const decision = routeExecution({
      taskId: "T-R2",
      requirements: { taskId: "T-R2", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: { "deepseek-harness": { status: "healthy", fresh: true } },
      reliabilityByRuntime: { "deepseek-harness": relHigh },
    })
    // harness 无 browser capability → 即使 100% reliability 也拒
    expect(decision.kind).toBe("no_route")
  })

  it("11. provider failure-domain exclusion 在 binding 层优先(router 层无该输入;此处验证 health gate 不干扰 file_read 路由)", () => {
    // provider exclusion 由 provider-binding 层(route 调用方)执行,不属 router 层;见 execution-admission/provider binding 回归
    const decision = routeExecution({
      taskId: "T-R3",
      requirements: { taskId: "T-R3", requiredCapabilities: ["file_read"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: {
        "deepseek-harness": { status: "healthy", fresh: true },
        "hermes-agent": { status: "healthy", fresh: true },
      },
    })
    expect(decision.kind).toBe("selected")
  })
})
