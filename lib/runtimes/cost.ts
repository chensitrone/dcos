/**
 * Runtime Cost Evidence（DCOS-RUNTIME-COST-EVIDENCE-1）。
 *
 * 核心原则:
 *  - Cost never buys permission(便宜 ≠ 绕过 capability/security/health/provider exclusion/minimum-sufficient)。
 *  - Observed cost ≠ estimated cost。
 *  - Unknown cost ≠ zero cost。Local compute ≠ free。
 *  - Runtime cost ≠ Provider cost ≠ Infrastructure cost。
 *  - monetary(USD) 与 relative(资源单位) 不同 domain,不得直接数值比较。
 *  - 旧 Execution 的 cost snapshot immutable(新 pricing 不重写历史)。
 */
import { createHash } from "node:crypto"

export const RUNTIME_COST_POLICY_VERSION = "runtime-cost-policy-v1"

export type CostKnowledge = "known" | "estimated" | "partial" | "unknown"
export type RuntimeCostClass = "low" | "medium" | "high" | "unknown"
export type CostDomain = "provider-monetary-usd" | "local-relative-resource" | "unknown"

/** Pricing descriptor(versioned;provider/model 绑定;无可靠价格 → unknown)。 */
export type ProviderPricingDescriptor = {
  providerId: string
  /** provider billing model id(官方计费名)。 */
  providerModelId: string
  /** DCOS model aliases 映射到该 billing model。 */
  dcosModelIds: readonly string[]
  currency: "USD"
  /** USD per 1M tokens(微美元整数,避免浮点漂移)。 */
  inputMicrousdPerMillionTokens?: number
  outputMicrousdPerMillionTokens?: number
  cachedInputMicrousdPerMillionTokens?: number
  reasoningMicrousdPerMillionTokens?: number
  /** 兼容旧字段(直接 USD per 1M;新代码用 microusd)。 */
  inputPerMillionTokens?: number
  outputPerMillionTokens?: number
  pricingVersion: string
  effectiveFrom?: string
  sourceType: "provider-official" | "configured-static" | "provider-reported" | "unknown"
  sourceRef?: string
}

/**
 * Pricing v1:仅登记有可信公开价的 provider/model。
 * 注意:deepseek-v4-flash / hermes 的可靠公开价当前未在 DCOS 知识内 → 不猜,标 unknown。
 * Rakazo 内部 provider opaque → unknown。本地 Docker 资源无真实 rate → local-relative。
 */
export const PROVIDER_PRICING_V1: Record<string, ProviderPricingDescriptor> = {}

/** Pricing digest:绑定 provider/model/version/rates(防"同一 usage + 换便宜价格表"篡改)。 */
export function pricingDigest(pricing: ProviderPricingDescriptor): string {
  return createHash("sha256")
    .update(
      [
        pricing.providerId,
        pricing.providerModelId,
        pricing.pricingVersion,
        String(pricing.inputMicrousdPerMillionTokens ?? pricing.inputPerMillionTokens ?? ""),
        String(pricing.outputMicrousdPerMillionTokens ?? pricing.outputPerMillionTokens ?? ""),
        String(pricing.cachedInputMicrousdPerMillionTokens ?? ""),
      ].join("|"),
    )
    .digest("hex")
}

/** microUSD 整数计算(避免浮点漂移);pricing 缺失 → null(unknown,非 0)。
 *  缓存语义:cachedInputTokens 是 input 的子集,cache hit 部分按 cached 价,其余 input 按普通价(不双计费)。
 *  rounding:最近 microUSD(整数,无浮点)。 */
export function computeTokenCostMicrousd(input: {
  inputTokens: number
  outputTokens: number
  cachedInputTokens?: number
  pricing: ProviderPricingDescriptor
}): number | null {
  const pricePerM = (rate: number | undefined, tokens: number): number =>
    rate === undefined ? 0 : Math.round((tokens / 1_000_000) * rate)
  const inRate = input.pricing.inputMicrousdPerMillionTokens ?? input.pricing.inputPerMillionTokens
  const outRate = input.pricing.outputMicrousdPerMillionTokens ?? input.pricing.outputPerMillionTokens
  if (inRate === undefined || outRate === undefined) return null

  const cached = input.cachedInputTokens ?? 0
  const cachedRate = input.pricing.cachedInputMicrousdPerMillionTokens
  const normalInput = Math.max(0, input.inputTokens - cached)
  const total = pricePerM(inRate, normalInput) + pricePerM(cachedRate, cached) + pricePerM(outRate, input.outputTokens)
  return total
}

/** Token usage evidence(runtime-reported ≠ provider-verified billing)。 */
export type ProviderUsageEvidence = {
  executionId: string
  runtimeId?: string
  providerId: string
  /** DCOS 侧 model alias。 */
  dcosModelId: string
  /** provider billing model(provider/model 名;alias 已解析)。 */
  providerModelId: string
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  reasoningTokens?: number
  totalTokens?: number
  sourceType: "provider-response" | "runtime-structured-metadata" | "session-structured-metadata" | "unknown"
  trust: "provider-reported" | "runtime-reported" | "verified" | "unknown"
  observedAt?: string
}

/** 执行后 cost evidence(immutable snapshot;allowlist 仅 usage/pricing/resource 事实)。 */
export type ExecutionCostEvidence = {
  version: 1
  executionId: string
  runtimeId: string
  providerId?: string
  modelId?: string
  durationMs?: number
  usage?: ProviderUsageEvidence
  resourceUsage?: {
    resourceClass?: string
    environmentClass?: string
    memoryBytes?: number
    nanoCpus?: number
  }
  /** 仅当 pricing known 时存在;unknown ≠ 0(无此字段 = 未定价,不是免费)。 */
  monetaryMicrousd?: number
  pricingVersion?: string
  costPolicyVersion: string
  createdAt: string
}

/** Derived cost snapshot(从 execution cost evidence 派生;reliability 类似)。 */
export type RuntimeCostSnapshot = {
  runtimeId: string
  sampleCount: number
  monetary: { known: boolean; averageMicrousd?: number; pricingVersion?: string } | { known: false }
  relativeCostClass: RuntimeCostClass
  costDomain: CostDomain
  calculatedAt: string
  policyVersion: string
}

/** 静态相对资源单位(非美元;仅同 domain 比较)。 */
export const RELATIVE_RESOURCE_UNITS: Record<string, number> = {
  light: 1,
  standard: 2,
  high: 4,
}

export function deriveCostSnapshots(input: {
  evidences: ExecutionCostEvidence[]
  runtimeIds: string[]
  now?: () => Date
}): Record<string, RuntimeCostSnapshot> {
  const result: Record<string, RuntimeCostSnapshot> = {}
  for (const runtimeId of input.runtimeIds) {
    const own = input.evidences.filter((e) => e.runtimeId === runtimeId).slice(-20)
    const withMonetary = own.filter((e) => typeof e.monetaryMicrousd === "number")
    const monetary =
      withMonetary.length > 0
        ? {
            known: true,
            averageMicrousd: Math.round(withMonetary.reduce((s, e) => s + (e.monetaryMicrousd ?? 0), 0) / withMonetary.length),
            pricingVersion: withMonetary[withMonetary.length - 1]?.pricingVersion,
          }
        : { known: false }
    // costDomain:有 monetary → provider-monetary;否则 local-relative(本地资源证据)/unknown
    const hasResource = own.some((e) => e.resourceUsage)
    const costDomain: CostDomain = withMonetary.length > 0 ? "provider-monetary-usd" : hasResource ? "local-relative-resource" : "unknown"
    const relativeCostClass: RuntimeCostClass =
      costDomain === "local-relative-resource" ? "medium" : costDomain === "unknown" ? "unknown" : "medium"
    result[runtimeId] = {
      runtimeId,
      sampleCount: own.length,
      monetary,
      relativeCostClass,
      costDomain,
      calculatedAt: (input.now ?? (() => new Date()))().toISOString(),
      policyVersion: RUNTIME_COST_POLICY_VERSION,
    }
  }
  return result
}

/** Cost soft points(保守;unknown → 0 非惩罚,也不冒充 low)。 */
export function costClassPoints(costClass: RuntimeCostClass): number {
  switch (costClass) {
    case "low":
      return 2
    case "medium":
      return 1
    case "high":
      return 0
    case "unknown":
      return 0
  }
}
