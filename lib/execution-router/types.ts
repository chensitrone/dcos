/**
 * DCOS-EXECUTION-ROUTER-1 多 Runtime 受控执行路由。
 * Router 负责“选择谁执行”,不负责 Task truth / verdict / 完成权。
 * Routing ≠ Governance;Runtime selection ≠ Completion authority。
 */

export const ROUTING_POLICY_VERSION = "v1"
export const ROUTING_DESCRIPTOR_VERSION = 1

/** 本轮真实需要的最小能力枚举。 */
export const RUNTIME_CAPABILITIES = [
  "code_edit",
  "code_review",
  "shell",
  "file_read",
  "file_write",
  "test_execution",
  "research",
  "web",
  "structured_output",
  "long_context",
  "artifact_generation",
  "browser_interaction",
  "computer_interaction",
] as const
export type RuntimeCapability = (typeof RUNTIME_CAPABILITIES)[number]

/**
 * Runtime descriptor:DCOS registry/config state,不是 Runtime 随请求提交的 payload。
 * 安全属性如实声明:Windows guard != OS sandbox,禁止谎报 OS 沙箱。
 */
export type RuntimeDescriptor = {
  version: 1
  id: string
  provider: string
  runtimeType: string
  capabilities: RuntimeCapability[]
  security: {
    isolationLevel: "process" | "workspace" | "os"
    supportsWorkspaceBoundary: boolean
    supportsTraceFirewall: boolean
    /** RUNTIME-FAILOVER-REAL-1 additive:artifact 输出包含性(verified=DCOS 独立核验)。 */
    artifactContainment?: "verified" | "not-verified"
    /** additive:副作用边界分类(sandboxed / workspace-guarded / verified-output-only / not-guaranteed)。 */
    sideEffectContainment?: "sandboxed" | "workspace-guarded" | "verified-output-only" | "not-guaranteed"
    /** additive:OS sandbox(缺省 false;Windows guard != OS sandbox,禁止谎报)。 */
    osSandbox?: boolean
    /** DCOS-EXECUTION-CANCELLATION-IMPLEMENTATION-1 additive:runtime 是否支持 cooperative cancellation。 */
    supportsCancellation?: boolean
  }
  economics?: { costClass: "low" | "medium" | "high" }
  /** DCOS-COST-AWARE-ROUTING-1:显式 service tier(minimum sufficient 的 proxy;缺省 standard)。 */
  serviceTier?: "lightweight" | "standard" | "heavy"
  reliability?: { class: "experimental" | "pilot" | "stable" }
  availability: { enabled: boolean }
  /** tie-break:同分时 priority 高者优先,再按 id 字典序。 */
  priority: number
  /** 可选:Runtime 侧声明支持的模型(MODEL-ROUTER-1 §47/§48 一致性检查用;权威源仍是 ModelDescriptor.supportedRuntimeIds)。 */
  supportedModelIds?: string[]
}

export type ExecutionRequirements = {
  taskId: string
  requiredCapabilities: RuntimeCapability[]
  preferredCapabilities?: RuntimeCapability[]
  securityLevel?: "normal" | "restricted" | "high"
  costPreference?: "minimize" | "balanced" | "quality"
  latencyPreference?: "fast" | "balanced" | "slow-ok"
  requiresWorkspaceIsolation?: boolean
  requiresTraceFirewall?: boolean
  artifactPortability?: "none" | "normalized-only"
  preferredModelClass?: string
  /** DCOS-RAKAZO-COMPUTE-PROFILE-1:caller 只能表达 minimum/structured 需求,不能 force 最终档(§16-19)。 */
  compute?: {
    minimumProfile?: string
    requiredEnvironmentClass?: string
    highResourceRequired?: boolean
  }
}

export type RuntimeRejectionReason =
  | "disabled"
  | "missing_capability"
  | "no_workspace_isolation"
  | "no_trace_firewall"
  | "security_level_insufficient"
  | "attempted"
  | "same_provider_failure_domain"
  | "runtime_unhealthy"
  | "runtime_health_unknown"
  /** DCOS-BUDGET-POLICY-1:budget hard gate rejection(非 no_route 伪装)。 */
  | "budget_estimate_exceeds_remaining"
  | "budget_cost_unknown"
  | "budget_cost_domain_mismatch"

export type RuntimeRejection = {
  runtimeId: string
  reason: RuntimeRejectionReason
  detail: string
}

export type RuntimeCandidateScore = {
  runtimeId: string
  score: number
  scoreReasons: string[]
  /** DCOS-COST-AWARE-ROUTING-1:决策证据(分项可解释,非 opaque aggregate)。 */
  serviceTier?: "lightweight" | "standard" | "heavy"
  reliabilityBand?: "preferred" | "neutral" | "degraded"
  costDomain?: "provider-monetary-usd" | "local-relative-resource" | "unknown"
  costKnowledge?: "known" | "estimated" | "partial" | "unknown"
  costClass?: "low" | "medium" | "high" | "unknown"
  comparableCostMicrousd?: number
  selected?: boolean
}

export type RoutingRationale = {
  ruleVersion: string
  summary: string
}

export type ExecutionPlan = {
  planId: string
  taskId: string
  selectedRuntimeId?: string
  eligibleCandidates: RuntimeCandidateScore[]
  rejectedCandidates: RuntimeRejection[]
  requirementsDigest: string
  rationale: RoutingRationale
  createdAt: string
}

export type RoutingDecision =
  | { kind: "selected"; plan: ExecutionPlan }
  | { kind: "no_route"; reasons: RuntimeRejection[]; plan: ExecutionPlan }
  /** DCOS-BUDGET-POLICY-1:capable+healthy 存在但全部被 hard budget 拒(≠ no_route)。 */
  | { kind: "budget_not_admissible"; reasons: RuntimeRejection[]; plan: ExecutionPlan }

export type RoutingPolicy = {
  version: string
  weights: {
    reliability: number
    cost: number
    latency: number
    preferredCapability: number
  }
}

export const DEFAULT_ROUTING_POLICY: RoutingPolicy = {
  version: ROUTING_POLICY_VERSION,
  weights: {
    reliability: 3,
    cost: 2,
    latency: 1,
    preferredCapability: 2,
  },
}

/** ExecutionRuntime 统一抽象:descriptor 来自 DCOS registry,execute 交给现有 adapter。 */
export interface ExecutionRuntime {
  descriptor(): RuntimeDescriptor
  execute(request: ExecutionRequest, signal?: AbortSignal): Promise<ExecutionResult>
}

export type ExecutionRequest = {
  taskId: string
  instruction: string
  workspace?: string
  expectedArtifacts?: Array<{ relativePath: string; expectedContent?: string }>
  /** DCOS-RAKAZO-COMPUTE-PROFILE-1:Rakazo selected 后由 DCOS policy 选定、binding 强一致的档位。 */
  computeProfile?: string
  /** 调用方签发的 executionId(Rakazo runtime 复用它保证审计链一致)。 */
  externalExecutionId?: string
  /** DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1:exact enforcement plan(抽象 intent → substrate 参数)。 */
  enforcementPlan?: {
    environmentClass: string
    resourceClass: string
    docker: { memoryBytes: number; nanoCpus: number }
    policyVersion: string
  }
  /**
   * DCOS-AUTHORITY-BOUNDARY-CLOSURE-1 (required):authority projection
   * (narrowing-only) the runtime boundary MUST consume. The runtime never
   * receives the grant/context; this projection is the ONLY authority surface.
   */
  authorityProjection: import("@/lib/execution-binding/projection").CapabilityProjection
}

export type ExecutionResult = {
  executionId: string
  runtimeId: string
  status: "succeeded" | "failed" | "canceled"
  output?: string
  evidence?: Array<{ type: string; summary: string; trustLevel?: string }>
  error?: { code?: string; message: string }
  /** Additive runtime timing evidence; observational only, never truth authority. */
  startedAt?: string
  finishedAt?: string
  /** PROVIDER-RECONCILIATION-1 additive:provider 侧真实执行引用(如 Rakazo runId;adapter 有则回传,无则不传)。 */
  providerExecutionRef?: string
  /** DCOS-RUNTIME-COST-EVIDENCE-1:执行耗时(真实计时,非自然语言)。 */
  durationMs?: number
  /** DCOS-RUNTIME-COST-EVIDENCE-1:provider token usage(runtime-reported,非 provider-verified billing)。 */
  usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; sourceType?: string }
  /** Adapter/control-plane runtime observation metadata; observed-only, never truth authority. */
  runtimeEvidence?: import("@/lib/runtime-evidence/types").RuntimeEvidenceCaptureMetadata
}

/** Trace Firewall:跨 Runtime 上下文携带过滤。 */
export type TransferableContextItem = {
  artifactId: string
  scopeExecutionId: string
  portable: boolean
  kind: "artifact" | "normalized-fact"
  digest?: string
}
