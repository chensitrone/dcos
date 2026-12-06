/**
 * DCOS-MODEL-ROUTER-1 Runtime 内多模型受控路由。
 * Execution Router chooses the execution environment;
 * Model Router chooses the reasoning engine inside that environment.
 * 两阶段严格分层:Runtime 先选,Model 后选;Model Router 无 Runtime reroute / fallback / promotion 权。
 */

export const MODEL_DESCRIPTOR_VERSION = 1
export const MODEL_ROUTING_POLICY_VERSION = "v1"
export const MODEL_BINDING_STORE_VERSION = 1

/** 结构化模型能力(最小集合;Runtime 能力如 shell/file_write 不属于 Model)。 */
export type ModelCapability =
  | "code_generation"
  | "code_reasoning"
  | "structured_output"
  | "long_context"
  | "tool_reasoning"
  | "general_reasoning"
  | "fast_response"

/**
 * ModelDescriptor 是 DCOS config / static registry 状态,不是模型自报。
 * 模型不得通过输出影响路由;origin 标注真实来源(real / runtime-default / mock)。
 */
export type ModelDescriptor = {
  descriptorVersion: 1
  id: string
  provider: string
  /** provider 模型标识(如 runtime-default;真实身份不可独立验证时如实标注)。 */
  model: string
  /** 兼容 Runtime 单一真相源(§47/§48)。 */
  supportedRuntimeIds: string[]
  capabilities: ModelCapability[]
  contextClass?: "small" | "medium" | "large"
  economics: { costClass: "low" | "medium" | "high" }
  /** DCOS-BUDGET-AWARE-MODEL-ROUTING-1:显式 sufficiency tier(minimum-sufficient 排序用;缺省 standard)。 */
  serviceTier?: "lightweight" | "standard" | "frontier"
  performance: { latencyClass: "fast" | "balanced" | "slow" }
  reliability: { class: "experimental" | "pilot" | "stable" }
  security: { hiddenStatePortable: false }
  availability: { enabled: boolean }
  /** 真实来源标注:real(真实可调用)/ runtime-default(真实 Runtime 默认绑定,身份未独立验证)/ mock(明确 MOCK)。 */
  origin: "real" | "runtime-default" | "mock"
  /** tie-break:同分时 priority 降序,再 id 字典序。 */
  priority: number
}

/** ModelRequirements:hard requirements 与 soft preferences 分离。 */
export type ModelRequirements = {
  requiredCapabilities: ModelCapability[]
  preferredCapabilities?: ModelCapability[]
  costPreference?: "minimize" | "balanced" | "quality"
  latencyPreference?: "fast" | "balanced" | "slow-ok"
  reliabilityPreference?: "balanced" | "prefer-stable"
  contextRequirement?: "small" | "medium" | "large"
  modelPolicy?: {
    allowedProviders?: string[]
    deniedProviders?: string[]
  }
}

export type ModelRejectionReason =
  | "model_descriptor_version_unsupported"
  | "disabled"
  | "model_runtime_incompatible"
  | "provider_denied"
  | "missing_capability"
  | "context_insufficient"
  | "hidden_state_portable"
  | "config_conflict"

export type ModelRejection = {
  modelId: string
  reason: ModelRejectionReason
  detail: string
}

export type ModelCandidateScore = {
  modelId: string
  score: number
  scoreReasons: string[]
}

export type ModelRoutingRationale = {
  ruleVersion: string
  summary: string
}

/** 绑定 taskId + executionId + runtimeId 的模型选择计划。 */
export type ModelSelectionPlan = {
  modelPlanId: string
  taskId: string
  executionId: string
  runtimeId: string
  selectedModelId?: string
  eligibleCandidates: ModelCandidateScore[]
  rejectedCandidates: ModelRejection[]
  requirementsDigest: string
  policyVersion: string
  rationale: ModelRoutingRationale
  createdAt: string
}

export type ModelRoutingDecision =
  | { kind: "selected"; plan: ModelSelectionPlan }
  | { kind: "no_model_route"; runtimeId: string; rejectedCandidates: ModelRejection[]; plan: ModelSelectionPlan }

export type ModelRoutingPolicy = {
  version: string
  weights: {
    reliability: number
    cost: number
    latency: number
    preferredCapability: number
    contextFit: number
  }
}

export const DEFAULT_MODEL_ROUTING_POLICY: ModelRoutingPolicy = {
  version: MODEL_ROUTING_POLICY_VERSION,
  weights: { reliability: 3, cost: 2, latency: 1, preferredCapability: 2, contextFit: 1 },
}

/**
 * Execution → Model 绑定(one execution → one selected model)。
 * 建立后不可原地改 Model;binding exists → use binding,不重新 route。
 */
export type ExecutionModelBinding = {
  version: 1
  executionId: string
  runtimePlanId: string
  modelPlanId: string
  runtimeId: string
  modelId: string
  provider: string
  modelDescriptorVersion: 1
  requirementsDigest: string
  policyVersion: string
  createdAt: string
  /** PROVIDER-DIVERSITY-1 additive:provider failure domain id(= providerId,v1)。 */
  providerFailureDomainId?: string
}

export type ModelBindingResult =
  | { kind: "bound"; binding: ExecutionModelBinding }
  | { kind: "already_bound"; binding: ExecutionModelBinding }
  | { kind: "model_binding_conflict"; existing: ExecutionModelBinding; attempted: { modelPlanId: string; modelId: string } }
  | { kind: "model_plan_execution_mismatch"; detail: string }
  /** PROVIDER-DIVERSITY-1:model descriptor provider 与 binding provider 不一致。 */
  | { kind: "provider_binding_conflict"; detail: string }

export type ModelSelectionAuditRecord = {
  modelPlanId: string
  taskId: string
  executionId: string
  runtimeId: string
  requirementsDigest: string
  eligibleModelIds: string[]
  rejectedModels: Array<{ modelId: string; reason: string }>
  selectedModelId?: string
  scoreSummary: Array<{ modelId: string; score: number; reasons: string[] }>
  policyVersion: string
  createdAt: string
}
