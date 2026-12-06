import { createHash } from "node:crypto"
import { join, resolve } from "node:path"

import { canonicalizeCredentialNetworkOrigin } from "./primitives"
import {
  CREDENTIAL_DELEGATION_STORE_VERSION,
  CredentialDelegationStore,
  validateCredentialDelegationStoreState,
  type DurableCredentialDelegationRecordV1,
} from "./store"

export type CredentialDelegationEligibilityReason =
  | "credential_delegation_missing"
  | "credential_delegation_invalid"
  | "credential_delegation_expired"
  | "credential_delegation_revoked"
  | "credential_delegation_invalidated"
  | "credential_delegation_binding_mismatch"
  | "credential_delegation_runtime_mismatch"
  | "credential_delegation_provider_mismatch"
  | "credential_delegation_profile_mismatch"
  | "credential_delegation_consumer_mismatch"
  | "credential_delegation_substrate_mismatch"
  | "credential_delegation_audience_mismatch"
  | "credential_delegation_scope_denied"
  | "credential_delegation_already_claimed"
  | "credential_delegation_already_redeemed"
  | "credential_delegation_redemption_uncertain"
  | "credential_delegation_store_error"

export type CredentialDelegationEligibilityExpected = {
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
  consumerBindingRef: string
  substrate?: {
    manifestDigest: string
    substrateBindingDigest: string
    substrateInstanceRef: string
  }
  expectedAudienceService?: string
  requestedNetworkOrigin?: string
  requestedCredentialScopes?: string[]
  now: Date
}

export type CredentialDelegationEligibilityResult =
  | { ok: true; delegationId: string; delegationDigest: string }
  | { ok: false; reason: CredentialDelegationEligibilityReason; detail: string }

export const CREDENTIAL_DELEGATION_TRUSTED_SOURCE_POLICY_VERSION = "p6-credential-delegation-canonical-source-v1" as const

export type CredentialDelegationTrustedSourceCapability = Readonly<{
  policyVersion: typeof CREDENTIAL_DELEGATION_TRUSTED_SOURCE_POLICY_VERSION
  sourceIdentityDigest: string
  loadRecord(delegationId: string): Promise<DurableCredentialDelegationRecordV1 | null>
}>

const TRUSTED_SOURCE_CAPABILITIES = new WeakSet<object>()
const CANONICAL_PROJECT_ROOT = resolve(process.cwd())
let canonicalTrustedSource: CredentialDelegationTrustedSourceCapability | undefined

function sourceDigest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function registerTrustedSource(
  sourceIdentity: string,
  loadRecord: CredentialDelegationTrustedSourceCapability["loadRecord"],
): CredentialDelegationTrustedSourceCapability {
  const capability = Object.freeze({
    policyVersion: CREDENTIAL_DELEGATION_TRUSTED_SOURCE_POLICY_VERSION,
    sourceIdentityDigest: sourceDigest(`${CREDENTIAL_DELEGATION_TRUSTED_SOURCE_POLICY_VERSION}\n${sourceIdentity}`),
    loadRecord,
  })
  TRUSTED_SOURCE_CAPABILITIES.add(capability)
  return capability
}

/**
 * Release-grade trusted source. The production STORE root is fixed at module
 * initialization and cannot be redirected by dispatch callers.
 */
export function getCanonicalCredentialDelegationTrustedSource(): CredentialDelegationTrustedSourceCapability {
  if (canonicalTrustedSource !== undefined) return canonicalTrustedSource
  const root = join(CANONICAL_PROJECT_ROOT, "data", "execution_credential_delegations")
  const store = new CredentialDelegationStore(root)
  canonicalTrustedSource = registerTrustedSource(
    JSON.stringify({ projectRoot: CANONICAL_PROJECT_ROOT, root }),
    (delegationId) => store.loadRecord(delegationId),
  )
  return canonicalTrustedSource
}

function assertTrustedSourceCapability(
  capability: CredentialDelegationTrustedSourceCapability,
): CredentialDelegationTrustedSourceCapability {
  if (!TRUSTED_SOURCE_CAPABILITIES.has(capability)) {
    throw new Error("credential delegation source capability is not control-plane issued")
  }
  if (capability.policyVersion !== CREDENTIAL_DELEGATION_TRUSTED_SOURCE_POLICY_VERSION) {
    throw new Error("credential delegation source capability policy mismatch")
  }
  return capability
}

/** Test-only source constructor; never available in release runtime. */
export function createCredentialDelegationTestTrustedSource(
  store: Pick<CredentialDelegationStore, "loadRecord">,
): CredentialDelegationTrustedSourceCapability {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("test credential delegation trusted source is unavailable outside NODE_ENV=test")
  }
  return registerTrustedSource(
    "test-only-credential-delegation-store",
    (delegationId) => store.loadRecord(delegationId),
  )
}

export async function verifyCredentialDelegationEligibilityFromTrustedSource(
  capability: CredentialDelegationTrustedSourceCapability,
  expected: CredentialDelegationEligibilityExpected,
): Promise<CredentialDelegationEligibilityResult> {
  let source: CredentialDelegationTrustedSourceCapability
  try {
    source = assertTrustedSourceCapability(capability)
  } catch (error) {
    return denied(
      "credential_delegation_store_error",
      "credential delegation trusted source rejected: " + (error instanceof Error ? error.message : String(error)),
    )
  }

  let record: DurableCredentialDelegationRecordV1 | null
  try {
    record = await source.loadRecord(expected.delegationId)
  } catch (error) {
    return denied(
      "credential_delegation_store_error",
      "credential delegation trusted STORE load failed closed: " + (error instanceof Error ? error.message : String(error)),
    )
  }
  if (!record) {
    return denied("credential_delegation_missing", "trusted credential delegation STORE has no matching record")
  }
  return evaluateCredentialDelegationEligibilityRecord(record, expected)
}

function denied(reason: CredentialDelegationEligibilityReason, detail: string): CredentialDelegationEligibilityResult {
  return { ok: false, reason, detail }
}

function mismatch(label: string, actual: string, expected: string): CredentialDelegationEligibilityResult {
  return denied("credential_delegation_binding_mismatch", `${label}=${actual} does not match trusted expected ${expected}`)
}

/**
 * Pure record evaluator for a record already loaded from a trusted source.
 * This function does not make the record trusted and does not resolve or expose
 * any credential material. It strictly validates STORE shape before comparing
 * trusted dispatch facts.
 */
export function evaluateCredentialDelegationEligibilityRecord(
  recordValue: DurableCredentialDelegationRecordV1,
  expected: CredentialDelegationEligibilityExpected,
): CredentialDelegationEligibilityResult {
  let record: DurableCredentialDelegationRecordV1
  try {
    const state = validateCredentialDelegationStoreState({
      version: CREDENTIAL_DELEGATION_STORE_VERSION,
      revision: recordValue.revision,
      records: [recordValue],
    })
    record = state.records[0]
  } catch (error) {
    return denied(
      "credential_delegation_invalid",
      "durable credential delegation record failed strict validation: " + (error instanceof Error ? error.message : String(error)),
    )
  }

  const delegation = record.delegation
  const lifecycle = record.lifecycle

  if (delegation.delegationId !== expected.delegationId) {
    return mismatch("delegationId", delegation.delegationId, expected.delegationId)
  }
  if (delegation.executionId !== expected.executionId) {
    return mismatch("executionId", delegation.executionId, expected.executionId)
  }
  if (delegation.dispatchId !== expected.dispatchId) {
    return mismatch("dispatchId", delegation.dispatchId, expected.dispatchId)
  }
  if (delegation.executionBindingRef !== expected.executionBindingRef) {
    return mismatch("executionBindingRef", delegation.executionBindingRef, expected.executionBindingRef)
  }
  if (delegation.grantId !== expected.grantId) {
    return mismatch("grantId", delegation.grantId, expected.grantId)
  }
  if (delegation.authorityDigest !== expected.authorityDigest) {
    return mismatch("authorityDigest", delegation.authorityDigest, expected.authorityDigest)
  }
  if (delegation.runtimeId !== expected.runtimeId) {
    return denied(
      "credential_delegation_runtime_mismatch",
      `runtimeId=${delegation.runtimeId} does not match trusted expected ${expected.runtimeId}`,
    )
  }
  if (delegation.providerId !== expected.providerId || delegation.audience.providerId !== expected.providerId) {
    return denied(
      "credential_delegation_provider_mismatch",
      `provider lineage does not match trusted expected ${expected.providerId}`,
    )
  }
  if (
    expected.providerFailureDomainId !== undefined
    && delegation.providerFailureDomainId !== expected.providerFailureDomainId
  ) {
    return denied(
      "credential_delegation_provider_mismatch",
      `providerFailureDomainId=${String(delegation.providerFailureDomainId)} does not match trusted expected ${expected.providerFailureDomainId}`,
    )
  }
  if (delegation.credentialProfileRef !== expected.credentialProfileRef) {
    return denied(
      "credential_delegation_profile_mismatch",
      `credentialProfileRef=${delegation.credentialProfileRef} does not match trusted expected ${expected.credentialProfileRef}`,
    )
  }
  if (delegation.consumerBindingRef !== expected.consumerBindingRef) {
    return denied(
      "credential_delegation_consumer_mismatch",
      "consumerBindingRef does not match trusted presenter binding",
    )
  }

  if (lifecycle.state === "redemption_claimed") {
    return denied("credential_delegation_already_claimed", "credential delegation already has a durable redemption claim")
  }
  if (lifecycle.state === "redeemed") {
    return denied("credential_delegation_already_redeemed", "credential delegation is already redeemed")
  }
  if (lifecycle.state === "redemption_uncertain") {
    return denied("credential_delegation_redemption_uncertain", "credential delegation redemption is uncertain; no redelivery")
  }
  if (lifecycle.state === "revoked") {
    return denied("credential_delegation_revoked", "credential delegation is revoked")
  }
  if (lifecycle.state === "invalidated") {
    return denied("credential_delegation_invalidated", "credential delegation is invalidated")
  }
  if (lifecycle.state === "expired") {
    return denied("credential_delegation_expired", "credential delegation is expired")
  }
  if (lifecycle.state !== "issued") {
    return denied("credential_delegation_invalid", `credential delegation lifecycle state ${lifecycle.state} is not eligible`)
  }

  const nowMs = expected.now.getTime()
  if (!Number.isFinite(nowMs)) {
    return denied("credential_delegation_invalid", "trusted eligibility time is invalid")
  }
  if (nowMs < Date.parse(delegation.notBefore)) {
    return denied("credential_delegation_invalid", "credential delegation is not active yet")
  }
  if (nowMs >= Date.parse(delegation.expiresAt)) {
    return denied("credential_delegation_expired", "credential delegation has expired by trusted current time")
  }

  if (delegation.substrateBindingMode === "required") {
    if (!expected.substrate || !delegation.substrate) {
      return denied("credential_delegation_substrate_mismatch", "required credential substrate lineage is unavailable")
    }
    if (
      delegation.substrate.manifestDigest !== expected.substrate.manifestDigest
      || delegation.substrate.substrateBindingDigest !== expected.substrate.substrateBindingDigest
      || delegation.substrate.substrateInstanceRef !== expected.substrate.substrateInstanceRef
    ) {
      return denied("credential_delegation_substrate_mismatch", "credential delegation substrate lineage does not match the freshly verified substrate")
    }
  }

  if (
    expected.expectedAudienceService !== undefined
    && delegation.audience.service !== expected.expectedAudienceService
  ) {
    return denied(
      "credential_delegation_audience_mismatch",
      `credential audience service=${delegation.audience.service} does not match trusted expected ${expected.expectedAudienceService}`,
    )
  }

  if (expected.requestedNetworkOrigin !== undefined) {
    let origin: string
    try {
      origin = canonicalizeCredentialNetworkOrigin(expected.requestedNetworkOrigin)
    } catch (error) {
      return denied(
        "credential_delegation_audience_mismatch",
        "trusted requested network origin is invalid: " + (error instanceof Error ? error.message : String(error)),
      )
    }
    if (!delegation.audience.networkOrigins.includes(origin)) {
      return denied("credential_delegation_audience_mismatch", `network origin ${origin} is outside the delegation audience`)
    }
  }

  for (const scope of expected.requestedCredentialScopes ?? []) {
    if (!delegation.credentialScopes.includes(scope)) {
      return denied("credential_delegation_scope_denied", `credential scope ${scope} is outside the delegation`)
    }
  }

  return {
    ok: true,
    delegationId: delegation.delegationId,
    delegationDigest: delegation.delegationDigest,
  }
}
