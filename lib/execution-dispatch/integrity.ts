/**
 * DCOS-PROVIDER-BINDING-INTEGRITY-1:Provider Binding 与真实 Invocation 强一致性。
 *
 * 核心 invariant:
 *   Once DCOS binds an Execution to a Provider, the Runtime invocation must provably
 *   match that Provider binding before execution is allowed to cross the dangerous
 *   dispatch boundary (started).
 *
 * Binding is authority. Runtime invocation is execution.
 * Execution must conform to the binding.
 * The Runtime may not reinterpret the binding.
 * Provider identity must be proven before invocation, not reconstructed after stdout.
 *
 * 失败语义:任何 mismatch 都是 DCOS control-plane integrity failure(provider_binding_conflict),
 * 不是 runtime failure → 不 fallback、不换 provider、不自动重试。
 */
import { failureDomainIdOf } from "@/lib/provider-diversity/policy"
import type { ExecutionModelBinding } from "@/lib/model-router/types"

/**
 * Runtime Invocation Binding:Runtime adapter 在真正 spawn 前必须显式声明的调用计划。
 * providerId 是本次真实调用的 provider(如 openrouter / deepseek);
 * modelId 是 provider-side model selector(如 openai/gpt-4o-mini;不可验证时为 runtime-default)。
 * 来源只能是 DCOS trusted config / model binding / runtime invocation config,
 * 绝不来自 stdout / stderr / model output / artifact text / natural-language self-report。
 */
export type RuntimeInvocationBinding = {
  executionId: string
  runtimeId: string
  modelId: string
  providerId: string
}

export type ProviderBindingConflictReason =
  | "provider_binding_conflict"
  | "provider_binding_missing"
  | "provider_failure_domain_conflict"
  | "runtime_mismatch"
  | "model_mismatch"
  | "dispatch_provider_mismatch"

export type ProviderBindingIntegrityResult =
  | { ok: true }
  | { ok: false; reason: ProviderBindingConflictReason; detail: string }

export type ProviderBindingIntegrityCheck = {
  /** Execution 级权威绑定(已持久化,immutable)。 */
  binding: ExecutionModelBinding
  /** Runtime adapter 声明的本次 invocation 计划(真正 spawn 前)。 */
  invocation: RuntimeInvocationBinding
  /** Dispatch 层的 provider 声明(如已知);必须与 binding.provider 一致。 */
  dispatchProviderId?: string
  /** 期望的 provider-side model selector(ModelDescriptor.model;不可验证时省略/opaque)。 */
  expectedProviderModelId?: string
  /** 失败域解析(默认 providerId 本身,v1)。 */
  resolveFailureDomain?: (providerId: string) => string
}

function conflict(reason: ProviderBindingConflictReason, detail: string): ProviderBindingIntegrityResult {
  return { ok: false, reason, detail }
}

/**
 * verifyProviderBinding:纯函数 / deterministic / 无 IO。
 * 在 provider invocation 之前执行;任何 mismatch → fail closed。
 */
export function verifyProviderBinding(input: ProviderBindingIntegrityCheck): ProviderBindingIntegrityResult {
  const { binding, invocation } = input
  const resolveDomain = input.resolveFailureDomain ?? failureDomainIdOf

  // runtimeId:Execution binding 与 invocation 必须同 runtime(不同 runtime 不能共用一个 binding)。
  if (binding.runtimeId !== invocation.runtimeId) {
    return conflict("runtime_mismatch", "binding.runtimeId=" + binding.runtimeId + " ≠ invocation.runtimeId=" + invocation.runtimeId)
  }

  // provider 缺失:provider-aware runtime 必须有显式 provider;缺失 → fail closed(不默默用 runtime default)。
  if (!invocation.providerId || !binding.provider) {
    const missing = !binding.provider ? "binding.provider" : "invocation.providerId"
    return conflict("provider_binding_missing", "provider binding 缺失(" + missing + "),不允许使用 runtime default 代替。")
  }

  // providerId:核心 invariant —— binding 与 invocation 必须同一 provider。
  if (binding.provider !== invocation.providerId) {
    return conflict("provider_binding_conflict", "binding.provider=" + binding.provider + " ≠ invocation.providerId=" + invocation.providerId)
  }

  // dispatch provider 声明:若 dispatch 层声明了 provider,必须与 binding 一致(审计账本一致)。
  if (input.dispatchProviderId !== undefined && input.dispatchProviderId !== binding.provider) {
    return conflict("dispatch_provider_mismatch", "binding.provider=" + binding.provider + " ≠ dispatch.providerId=" + input.dispatchProviderId)
  }

  // failure domain:binding.providerFailureDomainId 必须等于 resolved failure domain of providerId。
  const resolvedDomain = resolveDomain(invocation.providerId)
  if (binding.providerFailureDomainId !== undefined && binding.providerFailureDomainId !== resolvedDomain) {
    return conflict("provider_failure_domain_conflict", "binding.providerFailureDomainId=" + binding.providerFailureDomainId + " ≠ failureDomainIdOf(" + invocation.providerId + ")=" + resolvedDomain)
  }

  // model:provider-side model selector 必须一致(可验证时);opaque(runtime-default)不猜。
  if (
    input.expectedProviderModelId !== undefined
    && input.expectedProviderModelId !== "runtime-default"
    && invocation.modelId !== undefined
    && invocation.modelId !== "runtime-default"
    && input.expectedProviderModelId !== invocation.modelId
  ) {
    return conflict("model_mismatch", "expected providerModelId=" + input.expectedProviderModelId + " ≠ invocation.modelId=" + invocation.modelId)
  }

  return { ok: true }
}

/** 抛错变体:预检失败即抛(dispatch 边界之前)。 */
export function assertExecutionInvocationBinding(input: ProviderBindingIntegrityCheck): void {
  const result = verifyProviderBinding(input)
  if (!result.ok) {
    const failure: Error & { code?: string; reason?: string } = new Error("provider binding integrity 失败: " + result.reason + " — " + result.detail)
    failure.code = "provider_binding_conflict"
    failure.reason = result.reason
    throw failure
  }
}