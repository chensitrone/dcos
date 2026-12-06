/**
 * DCOS-EXECUTION-FALLBACK-1 受控执行回退。
 * Fallback 是「一次新的执行」(new execution),不是对失败执行的修改(retry/mutation)。
 * 原则:失败可以触发下一次 attempt,绝不授予完成权;fallback_exhausted 是正常结果。
 */
import type { RuntimeCandidateScore, RuntimeRejection, TransferableContextItem } from "@/lib/execution-router/types"

export const FALLBACK_POLICY_VERSION = "v1"

/**
 * 失败类别。前五类是 runtime 本地失败(fallback-eligible);
 * 后五类是任务/策略/治理类失败(永不自动 fallback)。
 */
export type FailureClass =
  | "runtime_unavailable"
  | "process_nonzero"
  | "credential_failure"
  | "runtime_timeout"
  | "runtime_internal_failure"
  | "invalid_task"
  | "forbidden_capability"
  | "security"
  | "scope"
  | "governance"
  /** 未分类/未知/未来失败类别:fail-closed,永不 fallback。 */
  | "unknown"
  /** DISPATCH-DURABILITY-1:dispatch started 后无结果(可能已执行,结果未知);非 fallback 类。 */
  | "execution_outcome_uncertain"
  /** PROVIDER-DIVERSITY-1:确认的 Provider 级故障(需换 Provider failure domain)。 */
  | "provider_unavailable"
  /** PROVIDER-BINDING-INTEGRITY-1:control-plane integrity failure(binding ≠ invocation);非 fallback 类。 */
  | "provider_binding_conflict"

/** 一次 attempt 的不可变记录(1-based;每次执行都有独立隔离的工作区/密钥/会话)。 */
export type ExecutionAttempt = {
  attemptNumber: number
  executionId: string
  runtimeId: string
  /** 仅血缘(lineage):attempt N>1 指向上一 attempt 的 executionId,不是身份继承。 */
  parentExecutionId?: string
  startedAt: string
  status: "succeeded" | "failed" | "canceled"
  failure?: { class: FailureClass; code?: string; message: string }
  isolatedWorkspace: true
  isolatedSecrets: true
  isolatedSession: true
}

/**
 * Fallback policy:硬上限 maxAttempts=2,禁止同 runtime 重试(retrySameRuntime 恒为 false),
 * eligibleFailureClasses 显式列举可回退的失败类别。
 */
export type FallbackPolicy = {
  version: string
  enabled: boolean
  /** 允许的最大 attempt 数(含首次);达到即 fallback_exhausted,无第三次自动尝试。 */
  maxAttempts: number
  /** 类型级禁止:fallback 永不回到失败过的 runtime。 */
  retrySameRuntime: false
  eligibleFailureClasses: FailureClass[]
}

/**
 * Explicit Fallback Allowlist:唯一允许触发 fallback 的失败类别(单一事实来源)。
 * 只有 DCOS 明确知道属于「可替换执行者」的 runtime 本地失败才能创建下一次 execution;
 * 任何未知/未分类/未来失败类别一律 fail-closed(no fallback)。
 */
export const FALLBACK_ELIGIBLE_FAILURES: ReadonlySet<FailureClass> = new Set([
  "runtime_unavailable",
  "process_nonzero",
  "credential_failure",
  "runtime_timeout",
  "runtime_internal_failure",
  "provider_unavailable",
])

export const DEFAULT_FALLBACK_POLICY: FallbackPolicy = {
  version: FALLBACK_POLICY_VERSION,
  enabled: true,
  maxAttempts: 2,
  retrySameRuntime: false,
  eligibleFailureClasses: [...FALLBACK_ELIGIBLE_FAILURES],
}

/** 下一次 attempt 的规划:全新 executionId,parentExecutionId 仅血缘。 */
export type NextExecutionAttempt = {
  attemptNumber: number
  executionId: string
  runtimeId: string
  parentExecutionId: string
  isolatedWorkspace: true
  isolatedSecrets: true
  isolatedSession: true
  isolatedIdempotency: true
}

export type FallbackExhaustedReason =
  | "fallback_disabled"
  | "not_a_failure"
  | "ineligible_failure_class"
  | "max_attempts_reached"
  | "no_eligible_runtime"

/** 跨 runtime 上下文转移记录(带 provenance;仅 portable normalized facts)。 */
export type ContextTransfer = {
  fromExecutionId: string
  fromRuntimeId: string
  toRuntimeId: string
  allowed: TransferableContextItem[]
  rejected: Array<{ artifactId: string; reason: string }>
  transferredAt: string
}

/**
 * FallbackPlan:fallback_selected(选出了下一次新执行)| fallback_exhausted(正常耗尽)。
 * 确定性产出;绝不修改原始 ExecutionPlan(只读引用其 planId/taskId/digest)。
 */
export type FallbackPlan =
  | {
      kind: "fallback_selected"
      fallbackId: string
      taskId: string
      originalPlanId: string
      failedExecutionId: string
      failedRuntimeId: string
      failureClass: FailureClass
      attemptCount: number
      nextAttempt: NextExecutionAttempt
      candidateRuntimes: RuntimeCandidateScore[]
      rejectedCandidates: RuntimeRejection[]
      requirementsDigest: string
      policyVersion: string
      contextTransfer?: ContextTransfer
      createdAt: string
      /** PROVIDER-DIVERSITY-1 additive:失败执行的 provider(如已知)。 */
      failedProviderId?: string
      /** additive:该失败是否要求换 Provider failure domain。 */
      requiredDifferentProvider?: boolean
      /** additive:下一 execution 的 provider(如已知)。 */
      selectedProviderId?: string
      /** additive:provider 相关拒绝原因(如 no_eligible_provider_path)。 */
      providerFailureReason?: string
    }
  | {
      kind: "fallback_exhausted"
      fallbackId: string
      taskId: string
      originalPlanId: string
      failedExecutionId: string
      failedRuntimeId: string
      failureClass: FailureClass
      attemptCount: number
      exhaustedReason: FallbackExhaustedReason
      detail?: string
      candidateRuntimes: RuntimeCandidateScore[]
      rejectedCandidates: RuntimeRejection[]
      requirementsDigest: string
      policyVersion: string
      createdAt: string
    }