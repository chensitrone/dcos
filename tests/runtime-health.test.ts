/**
 * DCOS-RUNTIME-HEALTH-RELIABILITY-1 unit tests:health model + TTL + store + router gate。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  classifyHealth,
  isHealthFresh,
  isHealthStale,
  unknownEvidence,
  DEFAULT_HEALTH_OPTIONS,
  RUNTIME_HEALTH_POLICY_VERSION,
} from "@/lib/runtimes/health"
import { RuntimeHealthStore } from "@/lib/runtimes/health-store"
import { routeExecution } from "@/lib/execution-router/router"
import { buildProductionRuntimes, runtimeDescriptors } from "@/lib/runtimes/registry"

const t0 = new Date("2026-08-17T12:00:00.000Z")
const opts = { ...DEFAULT_HEALTH_OPTIONS, ttlMs: 60_000 }

function freshEvidence(runtimeId: string, status: "healthy" | "degraded" | "unhealthy" | "unknown", at = t0) {
  return classifyHealth({
    runtimeId,
    probeSucceeded: status !== "unhealthy",
    reasonCode: status === "healthy" ? "ok" : status === "degraded" ? "probe_timeout" : "endpoint_unreachable",
    observedAt: at,
    options: opts,
  })
}

describe("Runtime health model", () => {
  it("1. health status enum strict(unknown != healthy)", () => {
    expect(["healthy", "degraded", "unhealthy", "unknown"]).toContain(freshEvidence("rakazo", "healthy").status)
    expect(freshEvidence("rakazo", "unknown").status).not.toBe("healthy")
  })

  it("2. healthy evidence fresh", () => {
    const e = freshEvidence("rakazo", "healthy")
    expect(isHealthFresh(e, new Date(t0.getTime() + 30_000))).toBe(true)
  })

  it("3. stale evidence not healthy(TTL 到期)", () => {
    const e = freshEvidence("rakazo", "healthy")
    expect(isHealthStale(e, new Date(t0.getTime() + 61_000))).toBe(true)
    expect(isHealthFresh(e, new Date(t0.getTime() + 61_000))).toBe(false)
  })

  it("4. probe failure → unhealthy + reason code", () => {
    const e = freshEvidence("rakazo", "unhealthy")
    expect(e.status).toBe("unhealthy")
    expect(e.reasonCode).toBe("endpoint_unreachable")
    expect(e.evidenceVersion).toBe(RUNTIME_HEALTH_POLICY_VERSION)
  })

  it("5. unknown evidence(no conclusion)", () => {
    const e = unknownEvidence("hermes-agent", t0, opts)
    expect(e.status).toBe("unknown")
  })

  it("6. store durable:save → load → fresh", () => {
    const root = mkdtempSync(join(tmpdir(), "rh-"))
    try {
      const store = new RuntimeHealthStore(root, opts, () => t0)
      const e = freshEvidence("rakazo", "healthy")
      store.save(e)
      const loaded = store.loadFresh("rakazo")
      expect(loaded?.status).toBe("healthy")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("7. stale-on-load → 不返回 fresh healthy", () => {
    const root = mkdtempSync(join(tmpdir(), "rh-"))
    try {
      const store = new RuntimeHealthStore(root, opts, () => new Date(t0.getTime() + 120_000))
      const e = freshEvidence("rakazo", "healthy", t0)
      store.save(e)
      expect(store.loadFresh("rakazo")).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("8. corrupt store → unknown(fail closed,非 healthy)", () => {
    const root = mkdtempSync(join(tmpdir(), "rh-"))
    try {
      writeFileSync(join(root, "runtime-health-rakazo.json"), "{corrupt!!!", "utf8")
      const store = new RuntimeHealthStore(root, opts, () => t0)
      const loaded = store.load("rakazo")
      expect(loaded?.status).toBe("unknown")
      expect(store.loadFresh("rakazo")).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("9. missing store → unknown,非 healthy", () => {
    const root = mkdtempSync(join(tmpdir(), "rh-"))
    try {
      const store = new RuntimeHealthStore(root, opts, () => t0)
      expect(store.loadFresh("hermes-agent")).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("Router health gate", () => {
  // configured() 只查配置存在性,不探测不碰值;fake 值即可让生产 registry 组装三 REAL runtime
  const env = {
    RAKAZO_BASE_URL: "http://127.0.0.1:3100",
    RAKAZO_EMAIL: "demo@rakazo.local",
    RAKAZO_PASSWORD: "test-password",
    RAKAZO_SUPERVISOR_TOKEN: "test-token",
    RAKAZO_HOME_ROOT: "C:/tmp/homes",
  } as unknown as NodeJS.ProcessEnv
  const entries = buildProductionRuntimes(env)

  it("10. unhealthy → hard reject(即使仅此候选)", () => {
    const decision = routeExecution({
      taskId: "T-1",
      requirements: { taskId: "T-1", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: { rakazo: { status: "unhealthy", fresh: true } },
    })
    expect(decision.kind).toBe("no_route")
    if (decision.kind === "no_route") {
      expect(decision.reasons.some((r) => r.reason === "runtime_unhealthy")).toBe(true)
    }
  })

  it("11. unknown(fresh, fail closed) → reject", () => {
    const decision = routeExecution({
      taskId: "T-2",
      requirements: { taskId: "T-2", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: { rakazo: { status: "unknown", fresh: true } },
    })
    expect(decision.kind).toBe("no_route")
    if (decision.kind === "no_route") {
      expect(decision.reasons.some((r) => r.reason === "runtime_health_unknown")).toBe(true)
    }
  })

  it("12. stale health → reject(无 fresh 证据)", () => {
    const decision = routeExecution({
      taskId: "T-3",
      requirements: { taskId: "T-3", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: { rakazo: { status: "healthy", fresh: false } },
    })
    expect(decision.kind).toBe("no_route")
  })

  it("13. healthy → eligible(正常路由)", () => {
    const decision = routeExecution({
      taskId: "T-4",
      requirements: { taskId: "T-4", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: { rakazo: { status: "healthy", fresh: true } },
    })
    expect(decision.kind).toBe("selected")
  })

  it("14. capability hard filter 先于 health(healthy 不能覆盖 missing capability)", () => {
    const decision = routeExecution({
      taskId: "T-5",
      requirements: { taskId: "T-5", requiredCapabilities: ["browser_interaction"] },
      runtimes: runtimeDescriptors(entries),
      healthByRuntime: {
        "deepseek-harness": { status: "healthy", fresh: true },
        "hermes-agent": { status: "healthy", fresh: true },
        rakazo: { status: "healthy", fresh: true },
      },
    })
    // harness/hermes 有 health 但无 browser capability → 仍拒;只有 rakazo 被选
    expect(decision.kind).toBe("selected")
    if (decision.kind === "selected") {
      expect(decision.plan.selectedRuntimeId).toBe("rakazo")
      expect(decision.plan.rejectedCandidates.some((r) => r.reason === "missing_capability")).toBe(true)
    }
  })

  it("15. 无 health 输入时路由行为不变(向后兼容)", () => {
    const decision = routeExecution({
      taskId: "T-6",
      requirements: { taskId: "T-6", requiredCapabilities: ["file_read"] },
      runtimes: runtimeDescriptors(entries),
    })
    expect(decision.kind).toBe("selected")
  })
})
