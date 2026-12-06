export const EXECUTION_CREDENTIAL_DELEGATION_SCHEMA_VERSION = 1 as const
export const CREDENTIAL_DELEGATION_LIFECYCLE_SCHEMA_VERSION = 1 as const
export const CREDENTIAL_DELEGATION_RECEIPT_SCHEMA_VERSION = 1 as const

export const CREDENTIAL_DELEGATION_DELIVERY_MODES = [
  "provider_proxy",
  "provider_native_ephemeral_token",
  "ephemeral_fd",
  "ephemeral_file",
  "process_env_ephemeral",
] as const

export type CredentialDelegationDeliveryMode = typeof CREDENTIAL_DELEGATION_DELIVERY_MODES[number]
export type CredentialDelegationSubstrateBindingMode = "required" | "not_required"
export type CredentialDelegationState =
  | "issued"
  | "redemption_claimed"
  | "redeemed"
  | "redemption_uncertain"
  | "expired"
  | "revoked"
  | "invalidated"

export interface CredentialDelegationSubstrateV1 {
  manifestDigest: string
  substrateBindingDigest: string
  substrateInstanceRef: string
  issuanceObservationRef: string
}

export interface CredentialDelegationAudienceV1 {
  providerId: string
  service: string
  networkOrigins: string[]
}

export interface ExecutionCredentialDelegationV1 {
  schemaVersion: 1
  delegationId: string
  delegationDigest: string
  executionId: string
  dispatchId: string
  executionBindingRef: string
  grantId: string
  authorityDigest: string
  runtimeId: string
  providerId: string
  providerFailureDomainId?: string
  credentialProfileRef: string
  substrateBindingMode: CredentialDelegationSubstrateBindingMode
  substrate?: CredentialDelegationSubstrateV1
  consumerBindingRef: string
  audience: CredentialDelegationAudienceV1
  credentialScopes: string[]
  deliveryMode: CredentialDelegationDeliveryMode
  redemptionMax: 1
  issuedAt: string
  notBefore: string
  expiresAt: string
  policyVersion: string
  issuerRef: string
  provenanceRefs: string[]
}

export interface ExecutionCredentialDelegationInput {
  delegationId: string
  executionId: string
  dispatchId: string
  executionBindingRef: string
  grantId: string
  authorityDigest: string
  runtimeId: string
  providerId: string
  providerFailureDomainId?: string
  credentialProfileRef: string
  substrateBindingMode: CredentialDelegationSubstrateBindingMode
  substrate?: CredentialDelegationSubstrateV1
  consumerBindingRef: string
  audience: CredentialDelegationAudienceV1
  credentialScopes: string[]
  deliveryMode: CredentialDelegationDeliveryMode
  redemptionMax: 1
  issuedAt: string
  notBefore: string
  expiresAt: string
  policyVersion: string
  issuerRef: string
  provenanceRefs: string[]
}

export interface CredentialDelegationLifecycleV1 {
  schemaVersion: 1
  delegationId: string
  delegationDigest: string
  state: CredentialDelegationState
  revision: number
  claimId?: string
  claimOwnerRef?: string
  claimedAt?: string
  redeemedAt?: string
  stateChangedAt: string
}

export interface CredentialDelegationLifecycleTransitionInput {
  expectedRevision: number
  toState: Exclude<CredentialDelegationState, "issued">
  stateChangedAt: string
  claimId?: string
  claimOwnerRef?: string
  claimedAt?: string
  redeemedAt?: string
  recoveryEvidenceRef?: string
}

export interface CredentialDelegationReceiptV1 {
  schemaVersion: 1
  delegationId: string
  delegationDigest: string
  executionId: string
  dispatchId: string
  executionBindingRef: string
  grantId: string
  authorityDigest: string
  runtimeId: string
  providerId: string
  consumerBindingRef: string
  audienceDigest: string
  scopeDigest: string
  substrateBindingMode: CredentialDelegationSubstrateBindingMode
  manifestDigest?: string
  substrateBindingDigest?: string
  substrateInstanceRef?: string
  claimId: string
  deliveryMode: CredentialDelegationDeliveryMode
  deliveryEvidenceRef: string
  credentialMaterialVersionRef?: string
  claimedAt: string
  redeemedAt: string
  receiptDigest: string
  trustLevel: "observed"
  finalTruthAuthority: false
}

export interface CredentialDelegationReceiptInput {
  delegation: ExecutionCredentialDelegationV1
  lifecycle: CredentialDelegationLifecycleV1
  deliveryEvidenceRef: string
  credentialMaterialVersionRef?: string
}
