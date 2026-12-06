/**
 * Provider Diversity Policy:失败域元数据 + 窄 provider 失败类。
 * 第一版 failureDomainId = providerId;只有确认属于 Provider 级失败(provider_unavailable)才要求换 Provider。
 */
import { PROVIDER_DESCRIPTOR_VERSION, type ProviderDescriptor } from "@/lib/provider-diversity/types"

export function createDeepseekProviderDescriptor(options?: { enabled?: boolean }): ProviderDescriptor {
  return { descriptorVersion: 1, id: "deepseek", origin: "real", failureDomainId: "deepseek", enabled: options?.enabled ?? true, credentialProfileRef: "deepseek", capabilities: { explicitModelSelection: false } }
}

export function createOpenRouterProviderDescriptor(options?: { enabled?: boolean }): ProviderDescriptor {
  return { descriptorVersion: 1, id: "openrouter", origin: "real", failureDomainId: "openrouter", enabled: options?.enabled ?? true, credentialProfileRef: "openrouter", capabilities: { explicitModelSelection: true } }
}

export function parseProviderDescriptor(value: unknown): ProviderDescriptor {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("provider descriptor 必须是对象")
  const record = value as Record<string, unknown>
  const allowed = new Set(["descriptorVersion", "id", "origin", "failureDomainId", "enabled", "credentialProfileRef", "capabilities"])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error("provider descriptor 含未授权字段: " + key)
  }
  if (record.descriptorVersion !== PROVIDER_DESCRIPTOR_VERSION) throw new Error("provider descriptor version 未知")
  if (typeof record.id !== "string" || !record.id) throw new Error("provider descriptor.id 非法")
  if (record.origin !== "real" && record.origin !== "mock") throw new Error("provider descriptor.origin 非法")
  if (typeof record.failureDomainId !== "string" || !record.failureDomainId) throw new Error("provider descriptor.failureDomainId 非法")
  if (typeof record.enabled !== "boolean") throw new Error("provider descriptor.enabled 非法")
  return record as unknown as ProviderDescriptor
}

export function failureDomainIdOf(providerId: string): string { return providerId }

export function isProviderLevelFailure(failureClass: string): boolean {
  return failureClass === "provider_unavailable"
}

export function defaultProviderOfRuntime(runtimeId: string): string | undefined {
  if (runtimeId === "deepseek-harness") return "deepseek"
  if (runtimeId === "hermes-agent") return "deepseek"
  return undefined
}
