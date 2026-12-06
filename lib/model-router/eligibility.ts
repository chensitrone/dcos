/**
 * Model 硬过滤(HARD FILTER 先于 SCORE,禁止高分绕过)。
 * 顺序:descriptorVersion → enabled → runtime compatible → provider policy → required capabilities → context requirement → hidden-state invariant → config conflict。
 */
import { MODEL_DESCRIPTOR_VERSION } from "@/lib/model-router/types"
import { checkModelRuntimeConsistency } from "@/lib/model-router/descriptor"
import type { ModelDescriptor, ModelRejection, ModelRequirements } from "@/lib/model-router/types"
import type { RuntimeDescriptor } from "@/lib/execution-router/types"

const CONTEXT_RANK: Record<string, number> = { small: 1, medium: 2, large: 3 }

export function isModelEligible(
  model: ModelDescriptor,
  requirements: ModelRequirements,
  runtimeId: string,
  runtime?: RuntimeDescriptor,
): { eligible: true } | { eligible: false; rejection: ModelRejection } {
  if (model.descriptorVersion !== MODEL_DESCRIPTOR_VERSION) {
    return { eligible: false, rejection: { modelId: model.id, reason: "model_descriptor_version_unsupported", detail: "descriptorVersion=" + String(model.descriptorVersion) } }
  }
  if (!model.availability.enabled) {
    return { eligible: false, rejection: { modelId: model.id, reason: "disabled", detail: "模型未启用。" } }
  }
  if (!model.supportedRuntimeIds.includes(runtimeId)) {
    return { eligible: false, rejection: { modelId: model.id, reason: "model_runtime_incompatible", detail: "模型不兼容 runtime=" + runtimeId + "(supportedRuntimeIds=" + model.supportedRuntimeIds.join(",") + ")。" } }
  }
  if (runtime) {
    const consistency = checkModelRuntimeConsistency(runtime, model)
    if (consistency.conflict) {
      return { eligible: false, rejection: { modelId: model.id, reason: "config_conflict", detail: consistency.detail } }
    }
  }
  const denied = requirements.modelPolicy?.deniedProviders ?? []
  if (denied.includes(model.provider)) {
    return { eligible: false, rejection: { modelId: model.id, reason: "provider_denied", detail: "provider 被 deny: " + model.provider } }
  }
  const allowed = requirements.modelPolicy?.allowedProviders
  if (allowed !== undefined && allowed.length > 0 && !allowed.includes(model.provider)) {
    return { eligible: false, rejection: { modelId: model.id, reason: "provider_denied", detail: "provider 不在 allowedProviders: " + model.provider } }
  }
  const missing = requirements.requiredCapabilities.filter((cap) => !model.capabilities.includes(cap))
  if (missing.length > 0) {
    return { eligible: false, rejection: { modelId: model.id, reason: "missing_capability", detail: "缺少必需能力: " + missing.join(",") } }
  }
  const contextRequirement = requirements.contextRequirement
  if (contextRequirement) {
    const modelRank = model.contextClass === undefined ? 0 : CONTEXT_RANK[model.contextClass]
    const requiredRank = CONTEXT_RANK[contextRequirement]
    if (modelRank < requiredRank) {
      return { eligible: false, rejection: { modelId: model.id, reason: "context_insufficient", detail: "contextClass 不满足要求(" + String(model.contextClass) + " < " + contextRequirement + ")。" } }
    }
  }
  if (model.security.hiddenStatePortable !== false) {
    return { eligible: false, rejection: { modelId: model.id, reason: "hidden_state_portable", detail: "模型不允许 hiddenStatePortable。" } }
  }
  return { eligible: true }
}
