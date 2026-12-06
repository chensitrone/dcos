/**
 * Provider Pricing Registry（DCOS-PROVIDER-PRICING-EVIDENCE-1）。
 *
 * 来源(2026-08-17 官方审计):
 *  - DeepSeek:https://api-docs.deepseek.com/quick_start/pricing(OFF-PEAK regular rates;
 *    deepseek-v4-flash 官方即 DeepSeek-V4-Flash-0731,调用名不变)
 *  - OpenRouter:https://openrouter.ai/api/v1/models(官方 metadata,per-token → per-1M)
 *
 * 原则:pricing authority 是 DCOS registry,不是 Runtime 自报;版本化 + effectiveFrom;
 *       旧 Execution 不重定价;无可靠价格 → unknown(不猜)。
 */
import { ProviderPricingDescriptor } from "@/lib/runtimes/cost"

/** DeepSeek 官方 OFF-PEAK 价(USD per 1M tokens;PEAK 2× 政策 TBA 未生效,不登记)。 */
const DEEPSEEK_FLASH_OFFPEAK: ProviderPricingDescriptor = {
  providerId: "deepseek",
  providerModelId: "deepseek-v4-flash", // 官方 billing model(即 DeepSeek-V4-Flash-0731)
  dcosModelIds: ["deepseek-v4-flash", "hermes-agent-default"],
  currency: "USD",
  inputMicrousdPerMillionTokens: 220_000, // $0.22 cache-miss
  outputMicrousdPerMillionTokens: 660_000, // $0.66
  cachedInputMicrousdPerMillionTokens: 7_000, // $0.007 cache-hit
  pricingVersion: "deepseek-pricing-2026-08-17-v1",
  effectiveFrom: "2026-08-17",
  sourceType: "provider-official",
  sourceRef: "https://api-docs.deepseek.com/quick_start/pricing",
}

/** OpenRouter 官方 metadata 价(deepseek/deepseek-v4-flash;OpenRouter 路由价,与直连不同)。 */
const OPENROUTER_DEEPSEEK_FLASH: ProviderPricingDescriptor = {
  providerId: "openrouter",
  providerModelId: "deepseek/deepseek-v4-flash",
  dcosModelIds: ["hermes-openrouter-gpt4o-mini", "deepseek-v4-flash"],
  currency: "USD",
  inputMicrousdPerMillionTokens: 79_800, // $0.0798(prompt per-token × 1M,官方 metadata)
  outputMicrousdPerMillionTokens: 159_600, // $0.1596
  pricingVersion: "openrouter-pricing-2026-08-17-v1",
  effectiveFrom: "2026-08-17",
  sourceType: "provider-official",
  sourceRef: "https://openrouter.ai/api/v1/models",
}

export const PROVIDER_PRICING_REGISTRY_V1: ProviderPricingDescriptor[] = [
  DEEPSEEK_FLASH_OFFPEAK,
  OPENROUTER_DEEPSEEK_FLASH,
]

export const PRICING_REGISTRY_VERSION = "provider-pricing-registry-v1"

/** 按 provider/model/时间选价(纯函数;effectiveFrom ≤ at 才适用;无适用 → null = unknown)。 */
export function resolveProviderPricing(input: {
  providerId: string
  modelId: string
  at: string
  registry?: ProviderPricingDescriptor[]
}): ProviderPricingDescriptor | null {
  const registry = input.registry ?? PROVIDER_PRICING_REGISTRY_V1
  const atTime = new Date(input.at).getTime()
  const matches = registry.filter(
    (p) =>
      p.providerId === input.providerId &&
      (p.providerModelId === input.modelId || p.dcosModelIds.includes(input.modelId)) &&
      (p.effectiveFrom ? new Date(p.effectiveFrom).getTime() : 0) <= atTime,
  )
  if (matches.length === 0) return null
  // 同 provider/model 多版本 → 取最晚 effectiveFrom(当前生效版)
  matches.sort((a, b) => new Date(b.effectiveFrom ?? "1970-01-01").getTime() - new Date(a.effectiveFrom ?? "1970-01-01").getTime())
  return matches[0]
}

/** registry 校验:同 provider/model/effectiveFrom 重复 → 冲突。 */
export function validatePricingRegistry(registry: ProviderPricingDescriptor[]): { ok: true } | { ok: false; reason: string } {
  const seen = new Set<string>()
  for (const p of registry) {
    const key = `${p.providerId}|${p.providerModelId}|${p.effectiveFrom}`
    if (seen.has(key)) {
      return { ok: false, reason: "duplicate pricing entry: " + key }
    }
    seen.add(key)
    if (p.currency !== "USD") return { ok: false, reason: "unsupported currency: " + p.currency }
    for (const rate of [p.inputMicrousdPerMillionTokens, p.outputMicrousdPerMillionTokens, p.cachedInputMicrousdPerMillionTokens]) {
      if (rate !== undefined && (!Number.isInteger(rate) || rate < 0)) {
        return { ok: false, reason: "invalid rate: " + rate }
      }
    }
  }
  return { ok: true }
}
