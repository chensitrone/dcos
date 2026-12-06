/**
 * DCOS-CONSTITUTION-ENFORCEMENT-WIRING-1
 * Thin, store-aware wrappers around the approved CI Guard Core.
 *
 * This module adds no invariant and owns no lifecycle state. Production
 * boundaries call it immediately before their existing side effect.
 */
import {
  guardNoExecutionWithoutAuthority,
  guardObservationNotTruth,
  guardReconciliationOnlyTruth,
  guardRuntimeCannotCreateAuthority,
  type ConstitutionGuardContext,
  type ConstitutionGuardResult,
} from "./guard"

export function enforceAuthorityAdmissionConstitution(input: {
  grantId?: string
  authorityDigest?: string
  bindingValid: boolean
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  return guardNoExecutionWithoutAuthority(input)
}

/** Last control-plane check before dispatch may enter started/provider invoke. */
export async function enforceDispatchConstitution(input: {
  grantId?: string
  authorityDigest?: string
  bindingValid: boolean
  runtimeInvocation: unknown
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  const authority = await guardNoExecutionWithoutAuthority({
    grantId: input.grantId,
    authorityDigest: input.authorityDigest,
    bindingValid: input.bindingValid,
    context: input.context,
  })
  if (!authority.allowed) return authority
  return guardRuntimeCannotCreateAuthority({ result: input.runtimeInvocation, context: input.context })
}

/** Raw candidate check: must run before an evidence schema validator rejects it. */
export function enforceRuntimeEvidenceConstitution(input: {
  evidence: unknown
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  return guardObservationNotTruth(input)
}

/** Runtime output can be rejected after invocation, but can never be promoted. */
export function enforceRuntimeResultConstitution(input: {
  result: unknown
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  return guardRuntimeCannotCreateAuthority(input)
}

export function enforceReconciliationConstitution(input: {
  source: "runtime" | "provider" | "reconciliation"
  verdict?: string
  evidenceRefs: string[]
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  return guardReconciliationOnlyTruth(input)
}

