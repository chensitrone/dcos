/**
 * DCOS-EDGE-REGISTRATION-1
 * Edge Provider Runtime：dcos-edge-01。
 *
 * 职责：
 *  - 提供 Edge Provider 的 RuntimeDescriptor
 *  - 提供最小可执行实现，仅用于 registration / health / observation
 * 不职责：
 *  - 不启用生产 routing
 *  - 不修改 Ollama / CUDA / llama.cpp
 *  - 不下载模型
 */

import type { ExecutionRuntime, RuntimeDescriptor } from "@/lib/execution-router/types"

export const EDGE_RUNTIME_ID = "dcos-edge-01"

export type EdgeRuntimeRegistration = {
  provider: string
  state: "VERIFIED" | "UNKNOWN" | "STALE"
  runtime: "ollama"
  runtimeType: "local-edge"
  evidenceRef: string
  capabilities: string[]
  routingEnabled: false
  attestationTimestamp: string
  healthTimestamp: string
  expirationPolicy: {
    attestationTtlMs: number
    healthTtlMs: number
    smokeEvidenceTtlMs: number
  }
  constraints: {
    maxContext: number
    vram: string
    offlineCapable: boolean
    largeContextCapable: boolean
    heavyReasoningCapable: boolean | "unknown"
  }
  experimental: Array<{
    runtime: string
    status: string
    notes: string
  }>
}

const EDGE_REGISTRATION: EdgeRuntimeRegistration = {
  provider: "dcos-edge-01",
  state: "VERIFIED",
  runtime: "ollama",
  runtimeType: "local-edge",
  evidenceRef: "DCOS-EDGE-ATTESTATION-1-REPORT.md",
  capabilities: ["qwen3:8b"],
  routingEnabled: false,
  attestationTimestamp: "2026-08-23",
  healthTimestamp: "2026-08-23",
  expirationPolicy: {
    attestationTtlMs: 86_400_000,
    healthTtlMs: 3_600_000,
    smokeEvidenceTtlMs: 604_800_000,
  },
  constraints: {
    maxContext: 4096,
    vram: "8GB",
    offlineCapable: true,
    largeContextCapable: false,
    heavyReasoningCapable: "unknown",
  },
  experimental: [
    {
      runtime: "llama.cpp-cuda",
      status: "build_pass_runtime_blocked",
      notes: "not eligible for routing until runtime verification completes",
    },
  ],
}

export class EdgeRuntime implements ExecutionRuntime {
  readonly provider = EDGE_REGISTRATION.provider
  private readonly registration = EDGE_REGISTRATION

  descriptor(): RuntimeDescriptor {
    return {
      version: 1,
      id: EDGE_RUNTIME_ID,
      provider: this.registration.provider,
      runtimeType: this.registration.runtimeType,
      // Registration model inventory is not a RuntimeCapability list.
      // Only the currently verified minimal observation capability is claimed.
      capabilities: ["file_read"],
      security: {
        isolationLevel: "process",
        supportsWorkspaceBoundary: false,
        supportsTraceFirewall: false,
        artifactContainment: "not-verified",
        sideEffectContainment: "not-guaranteed",
        osSandbox: false,
        supportsCancellation: false,
      },
      economics: { costClass: "low" },
      serviceTier: "lightweight",
      reliability: { class: "pilot" },
      availability: { enabled: false },
      priority: 10,
      supportedModelIds: this.registration.capabilities,
    }
  }

  async execute(): Promise<{
    executionId: string
    runtimeId: string
    status: "failed"
    error: { code?: string; message: string }
  }> {
    return {
      executionId: "",
      runtimeId: EDGE_RUNTIME_ID,
      status: "failed",
      error: {
        code: "routing_disabled",
        message: `Edge provider ${EDGE_RUNTIME_ID} routing is disabled; registration only.`,
      },
    }
  }
}

export function createEdgeRuntime(): EdgeRuntime {
  return new EdgeRuntime()
}

export function edgeRuntimeRegistration(): EdgeRuntimeRegistration {
  return { ...EDGE_REGISTRATION }
}
