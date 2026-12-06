/**
 * DCOS-PROVIDER-PRICING-EVIDENCE-1 unit tests:pricing registry + usage validation + token cost。
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  resolveProviderPricing,
  validatePricingRegistry,
  PROVIDER_PRICING_REGISTRY_V1,
  PRICING_REGISTRY_VERSION,
} from "@/lib/providers/pricing-registry"
import {
  parseHermesUsageFile,
  validateProviderUsageBinding,
  validateTokenCounts,
} from "@/lib/providers/usage"
import { computeTokenCostMicrousd, type ProviderPricingDescriptor } from "@/lib/runtimes/cost"

const DS_FLASH: ProviderPricingDescriptor = {
  providerId: "deepseek",
  providerModelId: "deepseek-v4-flash",
  dcosModelIds: ["deepseek-v4-flash", "hermes-agent-default"],
  currency: "USD",
  inputMicrousdPerMillionTokens: 220_000,
  outputMicrousdPerMillionTokens: 660_000,
  cachedInputMicrousdPerMillionTokens: 7_000,
  pricingVersion: "deepseek-pricing-2026-08-17-v1",
  effectiveFrom: "2026-08-17",
  sourceType: "provider-official",
  sourceRef: "https://api-docs.deepseek.com/quick_start/pricing",
}

describe("Pricing registry", () => {
  it("1. registry 有效(无重复/无非法 rate)", () => {
    expect(validatePricingRegistry(PROVIDER_PRICING_REGISTRY_V1).ok).toBe(true)
    expect(PRICING_REGISTRY_VERSION).toBe("provider-pricing-registry-v1")
  })

  it("2. provider/model 绑定:DeepSeek alias → 官方 billing model", () => {
    const pricing = resolveProviderPricing({ providerId: "deepseek", modelId: "deepseek-v4-flash", at: "2026-08-17T12:00:00Z" })
    expect(pricing).not.toBeNull()
    expect(pricing?.providerModelId).toBe("deepseek-v4-flash")
    expect(pricing?.pricingVersion).toBe("deepseek-pricing-2026-08-17-v1")
  })

  it("3. wrong provider pricing 拒绝(OpenRouter model 不能套 DeepSeek)", () => {
    const pricing = resolveProviderPricing({ providerId: "openrouter", modelId: "deepseek-v4-flash", at: "2026-08-17T12:00:00Z" })
    expect(pricing?.providerId).toBe("openrouter")
    expect(pricing?.inputMicrousdPerMillionTokens).toBe(79_800)
  })

  it("4. 未知 model → null(unknown,不猜)", () => {
    expect(resolveProviderPricing({ providerId: "deepseek", modelId: "no-such-model", at: "2026-08-17T12:00:00Z" })).toBeNull()
  })

  it("5. effectiveFrom 未来 → 不适用", () => {
    expect(resolveProviderPricing({ providerId: "deepseek", modelId: "deepseek-v4-flash", at: "2026-08-16T00:00:00Z" })).toBeNull()
  })

  it("6. 重复 pricing → registry 校验失败", () => {
    const dup = [...PROVIDER_PRICING_REGISTRY_V1, { ...DS_FLASH }]
    const result = validatePricingRegistry(dup)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("duplicate")
  })

  it("7. 负 rate → 校验失败", () => {
    const bad = [{ ...DS_FLASH, outputMicrousdPerMillionTokens: -1 }]
    expect(validatePricingRegistry(bad).ok).toBe(false)
  })
})

describe("Token cost calculation", () => {
  it("8. input+output 整数 microUSD", () => {
    const cost = computeTokenCostMicrousd({ inputTokens: 1000, outputTokens: 100, pricing: DS_FLASH })
    expect(cost).toBe(Math.round((1000 / 1e6) * 220_000) + Math.round((100 / 1e6) * 660_000))
    expect(Number.isInteger(cost)).toBe(true)
  })

  it("9. cached tokens 不双计费(input 里 cache hit 部分按 cached 价)", () => {
    const cost = computeTokenCostMicrousd({ inputTokens: 2000, outputTokens: 0, cachedInputTokens: 1000, pricing: DS_FLASH })
    // 1000 normal × 0.22 + 1000 cached × 0.007 → 227 microUSD
    expect(cost).toBe(Math.round((1000 / 1e6) * 220_000) + Math.round((1000 / 1e6) * 7_000))
    expect(cost).toBe(227)
  })

  it("10. 无 cached 价 → cached 按 0(不额外收费)", () => {
    const noCache: ProviderPricingDescriptor = { ...DS_FLASH, cachedInputMicrousdPerMillionTokens: undefined }
    const cost = computeTokenCostMicrousd({ inputTokens: 2000, outputTokens: 0, cachedInputTokens: 1000, pricing: noCache })
    // cachedRate undefined → pricePerM=0;normalInput = 2000-1000 = 1000
    expect(cost).toBe(Math.round((1000 / 1e6) * 220_000))
  })

  it("11. 全部按 miss 价是 conservative ceiling(cache 语义不确定时不高估也不双计)", () => {
    // cached 语义:若 usage 未区分 cache,输入全按 miss 价(ceiling)
    const cost = computeTokenCostMicrousd({ inputTokens: 1000, outputTokens: 0, pricing: DS_FLASH })
    expect(cost).toBe(220)
  })
})

describe("Usage validation", () => {
  it("12. Hermes usage-file 解析(structured,非字符估算)", () => {
    const usage = parseHermesUsageFile({
      raw: { input_tokens: 1580, output_tokens: 190, cache_read_tokens: 27392, total_tokens: 29162, model: "deepseek-v4-flash", provider: "deepseek" },
      executionId: "e1",
      runtimeId: "hermes-agent",
      providerId: "deepseek",
      dcosModelId: "deepseek-v4-flash",
    })
    expect(usage).not.toBeNull()
    expect(usage?.inputTokens).toBe(1580)
    expect(usage?.outputTokens).toBe(190)
    expect(usage?.cachedInputTokens).toBe(27392)
    expect(usage?.sourceType).toBe("runtime-structured-metadata")
    expect(usage?.trust).toBe("runtime-reported")
  })

  it("13. 缺 input/output → null(unknown,不猜)", () => {
    expect(
      parseHermesUsageFile({ raw: { total_tokens: 100 }, executionId: "e2", runtimeId: "r", providerId: "p", dcosModelId: "m" }),
    ).toBeNull()
  })

  it("14. 负 token → 拒绝", () => {
    expect(validateTokenCounts({ inputTokens: -1 })).toMatchObject({ ok: false })
  })

  it("15. 非整数 token → 拒绝", () => {
    expect(validateTokenCounts({ outputTokens: 10.5 })).toMatchObject({ ok: false })
  })

  it("16. 超大 token → 拒绝(safe range)", () => {
    expect(validateTokenCounts({ inputTokens: 10_000_000_001 })).toMatchObject({ ok: false })
  })

  it("17. usage binding 冲突(provider 不匹配)→ evidence 失败", () => {
    const usage = parseHermesUsageFile({
      raw: { input_tokens: 10, output_tokens: 5 },
      executionId: "e3",
      runtimeId: "hermes-agent",
      providerId: "openrouter",
      dcosModelId: "m",
    })!
    const result = validateProviderUsageBinding({ usage, boundProviderId: "deepseek", boundModelId: "deepseek-v4-flash" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("provider_usage_binding_conflict")
  })

  it("18. usage binding 匹配 → ok", () => {
    const usage = parseHermesUsageFile({
      raw: { input_tokens: 10, output_tokens: 5 },
      executionId: "e4",
      runtimeId: "hermes-agent",
      providerId: "deepseek",
      dcosModelId: "deepseek-v4-flash",
    })!
    expect(validateProviderUsageBinding({ usage, boundProviderId: "deepseek", boundModelId: "deepseek-v4-flash" }).ok).toBe(true)
  })

  it("19. prompt/reasoning 不进入 usage evidence(只 allowlisted 字段)", () => {
    const parsed = parseHermesUsageFile({
      raw: { input_tokens: 10, output_tokens: 5 },
      executionId: "e5",
      runtimeId: "r",
      providerId: "p",
      dcosModelId: "m",
    })
    const json = JSON.stringify(parsed)
    expect(json).not.toContain("prompt")
    expect(json).not.toContain("reasoning_text")
  })
})
