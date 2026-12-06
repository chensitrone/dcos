import type { ExternalBridgeTechnicalEffect } from "@/lib/external-bridge/types"

export const EXTERNAL_ACTION_ADMISSION_POLICY_VERSION = "external-action-admission/v1" as const

export type ExternalActionEffect = Extract<ExternalBridgeTechnicalEffect, "local_json_mutation" | "external_publish">

export type ExternalActionAdmissionRequest = {
  requestId: string
  ticketId: string
  actorId: string
  bridgeId: string
  effect: ExternalActionEffect
  resourceRef: string
  approvedPolicyRef: string
}

export type TrustedExternalActionPolicy = {
  version: 1
  policyRef: string
  state: "approved" | "revoked"
  approvedBy: "human"
  source: "trusted_policy_resolver"
  ticketId: string
  actorId: string
  bridgeId: string
  effect: ExternalActionEffect
  resourceRef: string
  approvedAt: string
  expiresAt: string
  provenanceRefs: readonly string[]
}

export type ExternalActionAdmissionDenialCode =
  | "INVALID_REQUEST"
  | "BRIDGE_NOT_FOUND"
  | "BRIDGE_NOT_P4"
  | "BRIDGE_NOT_SIDE_EFFECT_CAPABLE"
  | "EFFECT_MISMATCH"
  | "POLICY_NOT_FOUND"
  | "POLICY_RESOLUTION_FAILED"
  | "POLICY_INVALID"
  | "POLICY_NOT_APPROVED"
  | "POLICY_EXPIRED"
  | "POLICY_BINDING_MISMATCH"

export type ExternalActionAdmissionDecision =
  | {
      allowed: true
      admissionRef: string
      policyDigest: string
      policyRef: string
      ticketId: string
      actorId: string
      bridgeId: string
      effect: ExternalActionEffect
      resourceRef: string
      authority: {
        canPerformRequestedEffect: true
        canCreateExecution: false
        canChangeBoardStatus: false
        canFinalize: false
        canInvokeProvider: false
        canRunReviewer: false
        canMutateScheduler: false
        finalTruthAuthority: false
      }
    }
  | {
      allowed: false
      code: ExternalActionAdmissionDenialCode
      detail: string
    }

export interface ExternalActionPolicyResolver {
  resolvePolicy(policyRef: string): Promise<TrustedExternalActionPolicy | null>
}

export interface ExternalActionAdmissionService {
  admit(request: ExternalActionAdmissionRequest): Promise<ExternalActionAdmissionDecision>
}
