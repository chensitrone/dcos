import { NextRequest } from "next/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createExternalBridgeRegistryHandler } from "@/app/api/external-bridges/handler"
import { createExternalBridgeRegistryService } from "@/lib/external-bridge/registry"

const NOW = new Date("2026-08-24T08:49:00.000Z")

function registry(env: Record<string, string | undefined> = {}) {
  return createExternalBridgeRegistryService({ env, now: () => NOW }).getRegistry()
}

describe("P4 External Bridge Registry", () => {
  it("projects the seven known surfaces without granting any P4 authority", () => {
    const value = registry()
    expect(value.schemaVersion).toBe(1)
    expect(value.generatedAt).toBe(NOW.toISOString())
    expect(value.metrics).toEqual({
      total: 7,
      p4ExternalBridges: 5,
      runtimePlaneAssets: 2,
      sideEffectCapable: 6,
      p4Authorized: 0,
      withProvenanceGaps: 0,
    })
    expect(value.authority).toEqual({
      mode: "observe_only",
      canActivateBridge: false,
      canWriteExternal: false,
      canCreateExecution: false,
      canChangeBoardStatus: false,
      canFinalize: false,
      finalTruthAuthority: false,
    })
    for (const bridge of value.bridges) {
      expect(bridge.activation.p4Authorized, bridge.bridgeId).toBe(false)
      expect(bridge.authority, bridge.bridgeId).toEqual({
        canCreateTask: false,
        canCreateExecution: false,
        canChangeBoardStatus: false,
        canFinalize: false,
        canInvokeProvider: false,
        canMutateScheduler: false,
        canWriteExternal: false,
        finalTruthAuthority: false,
      })
    }
  })

  it("keeps technical environment gates separate from P4 governance authorization", () => {
    const value = registry({
      DCOS_ALLOW_JSON_WRITE: "true",
      DCOS_ALLOW_SAU_EXECUTE: "true",
    })
    const fanbox = value.bridges.find(({ bridgeId }) => bridgeId === "fanbox-feedback-api")
    const sau = value.bridges.find(({ bridgeId }) => bridgeId === "sau-publish")

    expect(fanbox?.activation).toMatchObject({ observedGateEnabled: true, p4Authorized: false })
    expect(fanbox?.authority.canWriteExternal).toBe(false)
    expect(sau?.activation).toMatchObject({ observedGateEnabled: true, p4Authorized: false })
    expect(sau?.authority.canWriteExternal).toBe(false)
    expect(value.metrics.p4Authorized).toBe(0)
  })

  it("projects Dashi as an implemented read-only observation bridge without authority", () => {
    const dashi = registry().bridges.find(({ bridgeId }) => bridgeId === "dashi-status")
    expect(dashi).toMatchObject({
      plane: "p4_external_bridge",
      direction: "inbound",
      capabilityState: "implemented",
      technicalEffect: "none",
      sideEffectCapable: false,
      activation: { state: "available_controlled", p4Authorized: false },
      authority: { canChangeBoardStatus: false, canFinalize: false, canWriteExternal: false, finalTruthAuthority: false },
      provenance: { gaps: [] },
    })
    expect(dashi?.requiredAuth).toContain("GET-only /api/tasks observation")
    expect(dashi?.provenance.governanceRefs).toContain("P4-DASHI-READONLY-OBSERVATION-BRIDGE-1")
  })

  it("projects MCP as review-bound by runnable artifact provenance without granting authority", () => {
    const value = registry()
    const mcp = value.bridges.find(({ bridgeId }) => bridgeId === "dcos-mcp")
    const direct = value.bridges.find(({ bridgeId }) => bridgeId === "fanbox-direct-write-back")

    expect(mcp).toMatchObject({
      plane: "p4_external_bridge",
      sideEffectCapable: true,
      activation: { state: "available_controlled", p4Authorized: false },
      provenance: { gaps: [] },
    })
    expect(mcp?.requiredAuth).toContain("review-bound MCP runnable artifact provenance verification before stdio startup")
    expect(mcp?.requiredAuth).toContain("DCOS_API_KEY for confirmed writes")
    expect(mcp?.provenance.governanceRefs).toContain("P4-MCP-BUILD-PROVENANCE-1")
    expect(mcp?.provenance.contractRefs).toContain("plugins/dcos/mcp-server/provenance.json")
    expect(mcp?.activation.detail).toContain("drift fails closed")
    expect(mcp?.authority.canCreateExecution).toBe(false)
    expect(mcp?.authority.canFinalize).toBe(false)

    expect(direct).toMatchObject({
      plane: "p4_external_bridge",
      technicalEffect: "local_json_mutation",
      activation: { state: "available_controlled", p4Authorized: false },
      provenance: { gaps: [] },
    })
    expect(direct?.requiredAuth).toContain("FanBox API External Action Admission")
    expect(direct?.activation.detail).toContain("no longer writes data/tasks.json directly")
    expect(direct?.authority.canChangeBoardStatus).toBe(false)
  })

  it("keeps Harness callback and Vol explicitly in the runtime plane", () => {
    const value = registry()
    const callback = value.bridges.find(({ bridgeId }) => bridgeId === "harness-callback")
    const vol = value.bridges.find(({ bridgeId }) => bridgeId === "vol-runtime")

    expect(callback).toMatchObject({
      plane: "runtime_plane",
      technicalEffect: "runtime_evidence_ingest",
      activation: { state: "runtime_controlled", p4Authorized: false },
      provenance: { gaps: [] },
      authority: { finalTruthAuthority: false, canFinalize: false },
    })
    expect(vol).toMatchObject({
      plane: "runtime_plane",
      technicalEffect: "runtime_execution",
      activation: { state: "runtime_controlled", p4Authorized: false },
      provenance: { gaps: [] },
      authority: { canInvokeProvider: false, finalTruthAuthority: false },
    })
  })
})

describe("GET /api/external-bridges", () => {
  function request(cookie?: string) {
    const headers = new Headers()
    if (cookie) {
      headers.set("cookie", cookie)
      headers.set("origin", "http://localhost")
    }
    return new NextRequest("http://localhost/api/external-bridges", { headers })
  }

  it("requires operator authentication and exposes only the read-only registry", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "op")
    const service = { getRegistry: vi.fn(() => ({ schemaVersion: 1, authority: { mode: "observe_only" } })) }

    const denied = await createExternalBridgeRegistryHandler(service as never)(request())
    expect(denied.status).toBe(401)
    expect(service.getRegistry).not.toHaveBeenCalled()

    const accepted = await createExternalBridgeRegistryHandler(service as never)(request("dcos_write_token=op"))
    expect(accepted.status).toBe(200)
    expect(service.getRegistry).toHaveBeenCalledTimes(1)
    await expect(accepted.json()).resolves.toEqual({ registry: { schemaVersion: 1, authority: { mode: "observe_only" } } })
    vi.unstubAllEnvs()
  })
})
