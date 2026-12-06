import { createHash } from "node:crypto"

import type { PublicExternalBridgeRecord } from "@/lib/external-bridge/types"
import type {
  ExternalActionAdmissionDecision,
  ExternalActionAdmissionRequest,
  ExternalActionAdmissionDenialCode,
  TrustedExternalActionPolicy,
} from "@/lib/external-bridge/action-admission-types"

function deny(code: ExternalActionAdmissionDenialCode, detail: string): ExternalActionAdmissionDecision {
  return { allowed: false, code, detail }
}

function nonEmpty(value: string): boolean {
  return typeof value === "string" && value.trim().length > 0
}

function validTimestamp(value: string): boolean {
  return nonEmpty(value) && Number.isFinite(Date.parse(value))
}

function canonicalPolicy(policy: TrustedExternalActionPolicy): string {
  return JSON.stringify({
    version: policy.version,
    policyRef: policy.policyRef,
    state: policy.state,
    approvedBy: policy.approvedBy,
    source: policy.source,
    ticketId: policy.ticketId,
    actorId: policy.actorId,
    bridgeId: policy.bridgeId,
    effect: policy.effect,
    resourceRef: policy.resourceRef,
    approvedAt: policy.approvedAt,
    expiresAt: policy.expiresAt,
    provenanceRefs: [...policy.provenanceRefs],
  })
}

export function externalActionPolicyDigest(policy: TrustedExternalActionPolicy): string {
  return createHash("sha256").update(canonicalPolicy(policy)).digest("hex")
}

function admissionRefFor(
  request: ExternalActionAdmissionRequest,
  policyDigest: string,
): string {
  const digest = createHash("sha256").update(JSON.stringify({
    requestId: request.requestId,
    ticketId: request.ticketId,
    actorId: request.actorId,
    bridgeId: request.bridgeId,
    effect: request.effect,
    resourceRef: request.resourceRef,
    approvedPolicyRef: request.approvedPolicyRef,
    policyDigest,
  })).digest("hex")
  return `P4-EAA-${digest}`
}

export function evaluateExternalActionAdmission(input: {
  request: ExternalActionAdmissionRequest
  bridge: PublicExternalBridgeRecord | null
  policy: TrustedExternalActionPolicy | null
  now?: () => Date
}): ExternalActionAdmissionDecision {
  const { request, bridge, policy } = input
  if (!request || ![
    request.requestId,
    request.ticketId,
    request.actorId,
    request.bridgeId,
    request.effect,
    request.resourceRef,
    request.approvedPolicyRef,
  ].every(nonEmpty)) {
    return deny("INVALID_REQUEST", "external action admission request is incomplete")
  }

  if (!bridge) return deny("BRIDGE_NOT_FOUND", `bridge ${request.bridgeId} is not registered`)
  if (bridge.plane !== "p4_external_bridge") {
    return deny("BRIDGE_NOT_P4", `bridge ${request.bridgeId} belongs to ${bridge.plane}, not P4 external bridge plane`)
  }
  if (!bridge.sideEffectCapable) {
    return deny("BRIDGE_NOT_SIDE_EFFECT_CAPABLE", `bridge ${request.bridgeId} has no side-effect capability`)
  }
  if (bridge.technicalEffect !== request.effect) {
    return deny("EFFECT_MISMATCH", `requested effect ${request.effect} does not match bridge effect ${bridge.technicalEffect}`)
  }
  if (!policy) return deny("POLICY_NOT_FOUND", "no trusted approved external-action policy resolved")

  if (
    policy.version !== 1
    || policy.source !== "trusted_policy_resolver"
    || policy.approvedBy !== "human"
    || !nonEmpty(policy.policyRef)
    || !validTimestamp(policy.approvedAt)
    || !validTimestamp(policy.expiresAt)
    || !Array.isArray(policy.provenanceRefs)
    || policy.provenanceRefs.length === 0
    || policy.provenanceRefs.some((ref) => !nonEmpty(ref))
  ) {
    return deny("POLICY_INVALID", "trusted resolver returned an invalid external-action policy")
  }
  if (policy.state !== "approved") {
    return deny("POLICY_NOT_APPROVED", `policy ${policy.policyRef} is ${policy.state}`)
  }

  const now = (input.now ?? (() => new Date()))()
  if (!Number.isFinite(now.getTime())) return deny("POLICY_INVALID", "server clock returned invalid time")
  const approvedAt = Date.parse(policy.approvedAt)
  const expiresAt = Date.parse(policy.expiresAt)
  if (approvedAt > expiresAt || approvedAt > now.getTime()) {
    return deny("POLICY_INVALID", "policy approval timestamps are inconsistent")
  }
  if (expiresAt <= now.getTime()) {
    return deny("POLICY_EXPIRED", `policy ${policy.policyRef} is expired`)
  }

  if (
    policy.policyRef !== request.approvedPolicyRef
    || policy.ticketId !== request.ticketId
    || policy.actorId !== request.actorId
    || policy.bridgeId !== request.bridgeId
    || policy.effect !== request.effect
    || policy.resourceRef !== request.resourceRef
  ) {
    return deny("POLICY_BINDING_MISMATCH", "policy is not bound to the exact ticket/actor/bridge/effect/resource request")
  }

  const policyDigest = externalActionPolicyDigest(policy)
  return {
    allowed: true,
    admissionRef: admissionRefFor(request, policyDigest),
    policyDigest,
    policyRef: policy.policyRef,
    ticketId: request.ticketId,
    actorId: request.actorId,
    bridgeId: request.bridgeId,
    effect: request.effect,
    resourceRef: request.resourceRef,
    authority: {
      canPerformRequestedEffect: true,
      canCreateExecution: false,
      canChangeBoardStatus: false,
      canFinalize: false,
      canInvokeProvider: false,
      canRunReviewer: false,
      canMutateScheduler: false,
      finalTruthAuthority: false,
    },
  }
}
