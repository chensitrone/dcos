/**
 * DCOS-PROVIDER-DIVERSITY-1 真实 Provider 级冗余与跨故障域接力。
 * Provider identity 来自 DCOS trusted config / model binding / runtime invocation config,
 * 不是 provider/runtime 输出自报。Runtime diversity != Provider diversity。
 */

export const PROVIDER_DESCRIPTOR_VERSION = 1

export type ProviderDescriptor = {
  descriptorVersion: 1
  id: string
  origin: "real" | "mock"
  failureDomainId: string
  enabled: boolean
  credentialProfileRef?: string
  capabilities?: { explicitModelSelection?: boolean }
}

export type ProviderDiversityAuditRecord = {
  executionId: string
  runtimeId: string
  providerId: string
  modelId: string
  providerFailureDomainId: string
  failureClass: string
  fallbackRequiredDifferentProvider: boolean
  selectedProviderId?: string
  timestamp: string
}
