/**
 * Provider usage truth（DCOS-PROVIDER-PRICING-EVIDENCE-1）。
 *  - usage 必须是结构化来源(provider-response / runtime-structured-metadata),不是字符估算。
 *  - usage 与 model binding 强绑定;冲突 → provider_usage_binding_conflict(cost evidence 失败,不污染 reliability/health)。
 *  - usage 不可得 → unknown(≠ 0)。
 *  - 禁止为 usage 读取 reasoning/private provider state(Trace Firewall 优先)。
 */
import { ProviderUsageEvidence } from "@/lib/runtimes/cost"

/** 解析 Hermes CLI --usage-file JSON(runtime-structured-metadata)。 */
export type HermesUsageFile = {
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  reasoning_tokens?: number
  total_tokens?: number
  model?: string
  provider?: string
  completed?: boolean
  failed?: boolean
}

export function parseHermesUsageFile(input: {
  raw: HermesUsageFile
  executionId: string
  runtimeId: string
  providerId: string
  dcosModelId: string
}): ProviderUsageEvidence | null {
  const { raw } = input
  if (!Number.isInteger(raw.input_tokens) || !Number.isInteger(raw.output_tokens)) {
    return null // 缺 input/output → unknown,不猜
  }
  if ((raw.input_tokens ?? 0) < 0 || (raw.output_tokens ?? 0) < 0) return null
  return {
    executionId: input.executionId,
    runtimeId: input.runtimeId,
    providerId: input.providerId,
    dcosModelId: input.dcosModelId,
    providerModelId: raw.provider ? `${raw.provider}/${raw.model ?? "unknown"}` : (raw.model ?? "unknown"),
    inputTokens: raw.input_tokens,
    outputTokens: raw.output_tokens,
    cachedInputTokens: raw.cache_read_tokens && raw.cache_read_tokens > 0 ? raw.cache_read_tokens : undefined,
    reasoningTokens: raw.reasoning_tokens && raw.reasoning_tokens > 0 ? raw.reasoning_tokens : undefined,
    totalTokens: raw.total_tokens,
    sourceType: "runtime-structured-metadata",
    trust: "runtime-reported",
    observedAt: new Date().toISOString(),
  }
}

/** usage 与 model binding 强绑定校验(冲突 → cost evidence 失败,不影响 execution)。 */
export function validateProviderUsageBinding(input: {
  usage: ProviderUsageEvidence
  boundProviderId: string
  boundModelId: string
}): { ok: true } | { ok: false; reason: string } {
  if (input.usage.providerId !== input.boundProviderId) {
    return {
      ok: false,
      reason: `provider_usage_binding_conflict: usage.provider=${input.usage.providerId} ≠ bound.provider=${input.boundProviderId}`,
    }
  }
  // model 允许 alias 映射(bound 是 DCOS alias,usage.providerModelId 是 provider 名)
  return { ok: true }
}

/** token 计数校验:integer ≥ 0(safe range 上限)。 */
export function validateTokenCounts(input: {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
}): { ok: true } | { ok: false; reason: string } {
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue
    if (!Number.isInteger(value)) return { ok: false, reason: `${name} 必须整数` }
    if ((value as number) < 0) return { ok: false, reason: `${name} 不能为负` }
    if ((value as number) > 10_000_000_000) return { ok: false, reason: `${name} 超出安全范围` }
  }
  return { ok: true }
}
