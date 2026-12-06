/**
 * Model Capability Evidence（DCOS-MODEL-CAPABILITY-EVIDENCE-1）。
 *
 * Capability metadata is a claim until supported by evidence.
 * Routing determinism cannot compensate for incorrect capability evidence.
 *
 * 三层拆分:
 *  - model-native capability(provider 模型本身)
 *  - runtime-provided capability(Hermes tool execution 等,不属于 model)
 *  - combined effective capability(runtime + model 组合;minimum-sufficient 决策应基于 effective)
 */
import { createHash } from "node:crypto"

export const CAPABILITY_EVIDENCE_POLICY_VERSION = "model-capability-evidence-v1"

export type ModelCapabilityName = string

export type CapabilityEvidenceSource = "provider_documentation" | "dcos_empirical" | "operator_override"

export type CapabilityConfidence = "verified" | "provisional" | "unsupported" | "unknown"

export type CapabilityLayer = "model-native" | "runtime-provided" | "effective"

export type CapabilityEvidenceRecord = {
  version: 1
  id: string
  providerId: string
  modelId: string
  runtimeId: string
  capability: ModelCapabilityName
  layer: CapabilityLayer
  source: CapabilityEvidenceSource
  confidence: CapabilityConfidence
  probeId?: string
  /** DCOS-MODEL-CAPABILITY-EVIDENCE-1:observed probe result(进 digest;不允许保存时声明 verified 而 probe 实际 FAIL)。 */
  probePassed?: boolean
  /** probe evidence content digest(content-addressed;绑定 probe contract + observed outcome + 输出摘要)。 */
  probeOutcomeDigest?: string
  verifiedAt?: string
  evidenceDigest: string
  note?: string
  policyVersion: string
}

/** Probe outcome content digest:content-addressed,绑定 capability + contract 版本 + observed result + 输出摘要。 */
export function probeOutcomeDigest(input: {
  capability: string
  contractVersion: string
  passed: boolean
  outputExcerpt: string
  providerId: string
  modelId: string
}): string {
  return createHash("sha256")
    .update([input.capability, input.contractVersion, String(input.passed), input.outputExcerpt, input.providerId, input.modelId].join("|"))
    .digest("hex")
}

/** Evidence digest:绑定 identity + capability + source + confidence + probe outcome digest + 时间。 */
export function capabilityEvidenceDigest(input: {
  providerId: string
  modelId: string
  runtimeId: string
  capability: string
  layer: CapabilityLayer
  source: CapabilityEvidenceSource
  confidence: CapabilityConfidence
  probeId?: string
  probePassed?: boolean
  probeOutcomeDigest?: string
  verifiedAt?: string
}): string {
  return createHash("sha256")
    .update(
      [
        input.providerId,
        input.modelId,
        input.runtimeId,
        input.capability,
        input.layer,
        input.source,
        input.confidence,
        input.probeId ?? "",
        String(input.probePassed ?? ""),
        input.probeOutcomeDigest ?? "",
        input.verifiedAt ?? "",
      ].join("|"),
    )
    .digest("hex")
}

/** Assert 结果:给定 required capabilities 的 evidence 聚合状态。 */
export type CapabilityEvidenceAssertion = {
  /** 全部 required capabilities 的状态。 */
  byCapability: Record<string, { confidence: CapabilityConfidence; layer?: CapabilityLayer; source?: CapabilityEvidenceSource; record?: CapabilityEvidenceRecord }>
  /** 聚合状态:allVerified / hasProvisional / hasUnknown / hasUnsupported。 */
  aggregate: "all_verified" | "provisional_allowed" | "unknown_fail_closed" | "unsupported"
}

/**
 * 聚合断言(确定性):
 *  - unsupported 任一 → unsupported(硬拒)
 *  - unknown 任一 → unknown_fail_closed(不乐观假设 true)
 *  - verified 与 provisional 混合 → provisional_allowed(按 policy 允许)
 *  - 全部 verified → all_verified
 */
export function aggregateAssertion(
  byCapability: CapabilityEvidenceAssertion["byCapability"],
): CapabilityEvidenceAssertion["aggregate"] {
  const values = Object.values(byCapability).map((v) => v.confidence)
  if (values.some((c) => c === "unsupported")) return "unsupported"
  if (values.some((c) => c === "unknown")) return "unknown_fail_closed"
  if (values.some((c) => c === "provisional")) return "provisional_allowed"
  return "all_verified"
}
