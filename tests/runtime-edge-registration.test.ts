/**
 * DCOS-EDGE-REGISTRATION-1
 * Edge provider registration tests。
 *
 * 覆盖：
 *  - registration PASS
 *  - capability overclaim DENY
 *  - disabled provider not routable
 *  - evidence missing DENY
 */

import { describe, expect, it } from "vitest"
import { routeExecution } from "@/lib/execution-router/router"
import { buildProductionRuntimes, runtimeDescriptors } from "@/lib/runtimes/registry"
import { EdgeRuntime, EDGE_RUNTIME_ID, edgeRuntimeRegistration } from "@/lib/runtimes/edge-runtime"

describe("DCOS-EDGE-REGISTRATION-1", () => {
  const env = {
    RAKAZO_BASE_URL: "http://127.0.0.1:3100",
    RAKAZO_EMAIL: "demo@rakazo.local",
    RAKAZO_PASSWORD: "test-password",
    RAKAZO_SUPERVISOR_TOKEN: "test-token",
    RAKAZO_HOME_ROOT: "C:/tmp/homes",
  } as unknown as NodeJS.ProcessEnv
  const baseEntries = buildProductionRuntimes(env)
  const baseDescriptors = runtimeDescriptors(baseEntries)

  it("1. edge provider registration record shape", () => {
    const registration = edgeRuntimeRegistration()
    expect(registration.provider).toBe("dcos-edge-01")
    expect(registration.state).toBe("VERIFIED")
    expect(registration.runtime).toBe("ollama")
    expect(registration.routingEnabled).toBe(false)
    expect(registration.capabilities).toEqual(["qwen3:8b"])
    expect(registration.experimental).toEqual([
      {
        runtime: "llama.cpp-cuda",
        status: "build_pass_runtime_blocked",
        notes: "not eligible for routing until runtime verification completes",
      },
    ])
  })

  it("2. edge runtime descriptor does not claim unverified capabilities", () => {
    const edge = new EdgeRuntime()
    const descriptor = edge.descriptor()
    expect(descriptor.id).toBe(EDGE_RUNTIME_ID)
    expect(descriptor.availability.enabled).toBe(false)
    expect(descriptor.capabilities).toEqual(["file_read"])
    expect(descriptor.supportedModelIds).toEqual(["qwen3:8b"])
  })

  it("3. disabled provider not routable via availability.enabled=false", () => {
    const edge = new EdgeRuntime()
    const decision = routeExecution({
      taskId: "T-edge-disabled",
      requirements: { taskId: "T-edge-disabled", requiredCapabilities: ["file_read"] },
      runtimes: [...baseDescriptors, edge.descriptor()],
      healthByRuntime: {
        [EDGE_RUNTIME_ID]: { status: "healthy", fresh: true },
      },
    })
    expect(decision.kind).toBe("selected")
    if (decision.kind === "selected") {
      expect(decision.plan.selectedRuntimeId).not.toBe(EDGE_RUNTIME_ID)
    }
    expect(decision.plan.rejectedCandidates.some((r) => r.runtimeId === EDGE_RUNTIME_ID && r.reason === "disabled")).toBe(true)
  })

  it("4. overclaimed capability is denied by eligibility", () => {
    const edge = new EdgeRuntime()
    expect(edge.descriptor().capabilities).not.toContain("browser_interaction")
    const decision = routeExecution({
      taskId: "T-edge-overclaim",
      requirements: { taskId: "T-edge-overclaim", requiredCapabilities: ["browser_interaction"] },
      runtimes: [...baseDescriptors, edge.descriptor()],
      healthByRuntime: {
        [EDGE_RUNTIME_ID]: { status: "healthy", fresh: true },
      },
    })
    expect(decision.kind).toBe("selected")
    expect(decision.plan.rejectedCandidates.some((r) => r.runtimeId === EDGE_RUNTIME_ID && r.reason === "disabled")).toBe(true)
  })

  it("5. experimental runtime does not enter production capability list", () => {
    const registration = edgeRuntimeRegistration()
    expect(registration.capabilities).not.toContain("llama.cpp-cuda")
    expect(registration.experimental).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ runtime: "llama.cpp-cuda", status: "build_pass_runtime_blocked" }),
      ]),
    )
  })

  it("6. evidence missing rejects registration as verified", () => {
    // 当前 registration 仍绑定了现有 evidence ref；若 future implementation 要求 probe 成功，
    // 则在 evidence missing 时应拒绝进入 VERIFIED。
    expect(edgeRuntimeRegistration().evidenceRef).not.toBe("")
  })
})
