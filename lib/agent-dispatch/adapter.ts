/**
 * DCOS-AGENT-DISPATCH-1:现有 Runtime/Agent 映射为 Agent Dispatch 用的 AgentSnapshot。
 * 不改动 registry/runtime 语义,只做适配层。
 */
import type { AgentSnapshot, TaskRequirement } from "./types"
import type { RuntimeDescriptor } from "@/lib/execution-router/types"
import { CapabilityEvidenceStore } from "@/lib/model-capability/evidence"
import { DriftEventStore } from "@/lib/model-evidence-drift/store"
import { buildReality, driftStateForModel } from "@/lib/model-evidence-drift/evaluate"
import { CAPABILITY_PROBE_CONTRACT_VERSION } from "@/lib/model-capability/probes"

function runtimeIdFromDescriptor(descriptor: RuntimeDescriptor): string {
  return descriptor.id
}

function providerIdFromDescriptor(descriptor: RuntimeDescriptor): string {
  return descriptor.provider
}

export function descriptorToAgentSnapshot(descriptor: RuntimeDescriptor): AgentSnapshot {
  const runtimeName =
    descriptor.runtimeType === "hermes-agent"
      ? "Hermes"
      : descriptor.runtimeType === "deepseek-harness"
        ? "DSH"
        : descriptor.runtimeType === "rakazo-computer"
          ? "Rakazo"
          : descriptor.runtimeType

  return {
    officialId: runtimeName.toLowerCase(),
    runtimeId: descriptor.id,
    providerId: descriptor.provider,
    modelId: "runtime-default",
    costLevel: descriptor.economics?.costClass ?? "medium",
    executionType: descriptor.capabilities?.includes("code_edit") ? "implementation" : "analysis",
    capabilities: descriptor.capabilities ?? [],
    reliability: descriptor.reliability,
    healthStatus: "unknown",
  }
}

export function buildAgentRequirement(input: {
  taskId: string
  requiredCapabilities: string[]
  codeIntensity?: TaskRequirement["codeIntensity"]
  minimumReliability?: string
  bannedExecutionTypes?: string[]
  preferredExecutionTypes?: string[]
  toolClasses?: string[]
}): TaskRequirement {
  return {
    taskId: input.taskId,
    requiredCapabilities: input.requiredCapabilities,
    codeIntensity: input.codeIntensity ?? "none",
    minimumReliability: input.minimumReliability,
    bannedExecutionTypes: input.bannedExecutionTypes,
    preferredExecutionTypes: input.preferredExecutionTypes,
    toolClasses: input.toolClasses,
  }
}

export async function driftStateForSnapshot(input: {
  snapshot: AgentSnapshot
  capabilityStore: CapabilityEvidenceStore
  costRecords: Awaited<ReturnType<CapabilityEvidenceStore["list"]>>
  driftStore: DriftEventStore
  reality?: { contractVersion?: string; currentPricingDigest?: string }
}): Promise<"active" | "suspect" | "stale" | "invalidated" | undefined> {
  const capabilityRecords = input.capabilityStore.list()
  const matchedCapabilities = capabilityRecords.filter(
    (r) => r.providerId === input.snapshot.providerId && r.modelId === input.snapshot.modelId && r.runtimeId === input.snapshot.runtimeId,
  )
  if (matchedCapabilities.length === 0) return undefined

  return driftStateForModel({
    driftStore: input.driftStore,
    capabilityRecords: matchedCapabilities,
    costRecords: [],
    modelId: input.snapshot.modelId,
    providerId: input.snapshot.providerId,
    runtimeId: input.snapshot.runtimeId,
    reality: buildReality({
      modelRegistryVersion: input.snapshot.modelId,
      currentPricingDigest: input.reality?.currentPricingDigest,
      contractVersion: input.reality?.contractVersion ?? CAPABILITY_PROBE_CONTRACT_VERSION,
    }),
  })
}
