import type { TrustedExternalActionPolicy } from "@/lib/external-bridge/action-admission-types"

export const PRODUCTION_EXTERNAL_ACTION_AUTHORITY_VERSION = 1 as const
export const PRODUCTION_EXTERNAL_ACTION_AUTHORITY_POLICY_VERSION = "production-external-action-authority/v1" as const

export type ProductionExternalActionAuthorityLimits = {
  canPerformRequestedEffect: true
  canCreateExecution: false
  canChangeBoardStatus: false
  canFinalize: false
  canInvokeProvider: false
  canRunReviewer: false
  canMutateScheduler: false
  canActivateCanary: false
  finalTruthAuthority: false
}

export type ProductionExternalActionAuthorityArtifact = {
  version: typeof PRODUCTION_EXTERNAL_ACTION_AUTHORITY_VERSION
  policyVersion: typeof PRODUCTION_EXTERNAL_ACTION_AUTHORITY_POLICY_VERSION
  authorityRef: string
  approvalDecisionId: string
  policy: TrustedExternalActionPolicy
  policyDigest: string
  issuedAt: string
  expiresAt: string
  provenanceRefs: readonly string[]
  authority: ProductionExternalActionAuthorityLimits
  authorityDigest: string
}

export type ProductionExternalActionAuthorityDecisionState = "approved" | "revoked"
