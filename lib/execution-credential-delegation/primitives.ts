import { createHash } from "node:crypto"
import { isIP } from "node:net"
import { canonicalStringify } from "@/lib/authority/canonical"
import {
  CREDENTIAL_DELEGATION_DELIVERY_MODES,
  CREDENTIAL_DELEGATION_LIFECYCLE_SCHEMA_VERSION,
  CREDENTIAL_DELEGATION_RECEIPT_SCHEMA_VERSION,
  EXECUTION_CREDENTIAL_DELEGATION_SCHEMA_VERSION,
  type CredentialDelegationAudienceV1,
  type CredentialDelegationDeliveryMode,
  type CredentialDelegationLifecycleTransitionInput,
  type CredentialDelegationLifecycleV1,
  type CredentialDelegationReceiptInput,
  type CredentialDelegationReceiptV1,
  type CredentialDelegationState,
  type CredentialDelegationSubstrateV1,
  type ExecutionCredentialDelegationInput,
  type ExecutionCredentialDelegationV1,
} from "./types"

const HEX_64 = /^[a-f0-9]{64}$/
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/
const OPAQUE_REF = /^[a-z][a-z0-9-]{1,63}:[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const SECRET_LIKE = /(authorization|bearer|api[-_]?key|password|refresh[-_]?token|session[-_]?cookie|secret|credential[-_]?home|auth[-_]?header)/i
const JWT_LIKE = /^[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}$/
const DELIVERY_MODES = new Set<string>(CREDENTIAL_DELEGATION_DELIVERY_MODES)
const STATES = new Set<CredentialDelegationState>([
  "issued",
  "redemption_claimed",
  "redeemed",
  "redemption_uncertain",
  "expired",
  "revoked",
  "invalidated",
])

const DELEGATION_KEYS = new Set([
  "schemaVersion", "delegationId", "delegationDigest", "executionId", "dispatchId", "executionBindingRef", "grantId", "authorityDigest",
  "runtimeId", "providerId", "providerFailureDomainId", "credentialProfileRef", "substrateBindingMode", "substrate", "consumerBindingRef", "audience",
  "credentialScopes", "deliveryMode", "redemptionMax", "issuedAt", "notBefore", "expiresAt", "policyVersion", "issuerRef", "provenanceRefs",
])
const AUDIENCE_KEYS = new Set(["providerId", "service", "networkOrigins"])
const SUBSTRATE_KEYS = new Set(["manifestDigest", "substrateBindingDigest", "substrateInstanceRef", "issuanceObservationRef"])
const LIFECYCLE_KEYS = new Set([
  "schemaVersion", "delegationId", "delegationDigest", "state", "revision", "claimId", "claimOwnerRef", "claimedAt", "redeemedAt", "stateChangedAt",
])
const TRANSITION_KEYS = new Set([
  "expectedRevision", "toState", "stateChangedAt", "claimId", "claimOwnerRef", "claimedAt", "redeemedAt", "recoveryEvidenceRef",
])
const RECEIPT_KEYS = new Set([
  "schemaVersion", "delegationId", "delegationDigest", "executionId", "dispatchId", "executionBindingRef", "grantId", "authorityDigest", "runtimeId", "providerId",
  "consumerBindingRef", "audienceDigest", "scopeDigest", "substrateBindingMode", "manifestDigest", "substrateBindingDigest", "substrateInstanceRef", "claimId",
  "deliveryMode", "deliveryEvidenceRef", "credentialMaterialVersionRef", "claimedAt", "redeemedAt", "receiptDigest", "trustLevel", "finalTruthAuthority",
])

export class CredentialDelegationPrimitivesError extends Error {
  constructor(message: string, readonly code = "credential-delegation-invalid") {
    super(message)
    this.name = "CredentialDelegationPrimitivesError"
  }
}

function fail(message: string, code?: string): never {
  throw new CredentialDelegationPrimitivesError(message, code)
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalStringify(value), "utf8").digest("hex")
}

function exactPlainRecord(value: unknown, allowedKeys: Set<string>, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be a plain object`)
  if (Object.getPrototypeOf(value) !== Object.prototype) fail(`${label} must use Object.prototype exactly`)
  const record = value as Record<string, unknown>
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string") fail(`${label} contains symbol field`)
    if (!allowedKeys.has(key)) fail(`${label} unknown field ${key}`)
    const descriptor = Object.getOwnPropertyDescriptor(record, key)
    if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) {
      fail(`${label} field ${key} must be an enumerable own data property`)
    }
  }
  return record
}

function exactDenseArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) fail(`${label} must be an array`)
  if (Object.getPrototypeOf(value) !== Array.prototype) fail(`${label} must use Array.prototype exactly`)
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue
    if (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key)) fail(`${label} contains decorated field`)
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) fail(`${label}[${key}] must be an enumerable own data property`)
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) fail(`${label} must be dense`)
  }
  return value
}

function nonEmptyString(value: unknown, label: string, maxLength = 512): string {
  if (typeof value !== "string") fail(`${label} must be a string`)
  const result = value.trim()
  if (!result || result.length > maxLength || /[\u0000-\u001f\u007f]/.test(result)) fail(`${label} must be a bounded non-empty string`)
  return result
}

function safeRef(value: unknown, label: string): string {
  const result = nonEmptyString(value, label)
  if (!SAFE_REF.test(result) || SECRET_LIKE.test(result) || JWT_LIKE.test(result)) fail(`${label} must be a safe non-secret reference`)
  return result
}

function opaqueRef(value: unknown, label: string): string {
  const result = nonEmptyString(value, label, 320)
  if (!OPAQUE_REF.test(result) || SECRET_LIKE.test(result) || JWT_LIKE.test(result) || result.includes("://")) {
    fail(`${label} must use broker-controlled opaque reference grammar`)
  }
  return result
}

function digest(value: unknown, label: string): string {
  const result = nonEmptyString(value, label, 64).toLowerCase()
  if (!HEX_64.test(result)) fail(`${label} must be a SHA-256 hex digest`)
  return result
}

function timestamp(value: unknown, label: string): string {
  const result = nonEmptyString(value, label, 128)
  const milliseconds = Date.parse(result)
  if (Number.isNaN(milliseconds)) fail(`${label} must be a valid timestamp`)
  return new Date(milliseconds).toISOString()
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) fail(`${label} must be a safe integer >= ${minimum}`)
  return value as number
}

function canonicalSet(value: unknown, label: string, normalizeItem: (item: unknown, label: string) => string, requireNonEmpty = false): string[] {
  const array = exactDenseArray(value, label)
  if (requireNonEmpty && array.length === 0) fail(`${label} must be non-empty`)
  const normalized = array.map((item, index) => normalizeItem(item, `${label}[${index}]`))
  if (new Set(normalized).size !== normalized.length) fail(`${label} contains duplicate semantic entries`)
  return [...normalized].sort()
}

function validateDnsHost(host: string): string {
  let normalized = host.toLowerCase()
  if (normalized.endsWith(".")) normalized = normalized.slice(0, -1)
  if (!normalized || normalized === "*" || normalized.includes("*")) fail("credential delegation network origin wildcard host is forbidden")
  const ipCandidate = normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized
  if (isIP(ipCandidate) !== 0) return normalized.startsWith("[") ? normalized : ipCandidate
  if (normalized.length > 253) fail("credential delegation network origin hostname is too long")
  const labels = normalized.split(".")
  if (labels.some((label) => !DNS_LABEL.test(label))) fail("credential delegation network origin hostname is invalid")
  return normalized
}

export function canonicalizeCredentialNetworkOrigin(value: unknown): string {
  const raw = nonEmptyString(value, "credential delegation network origin", 2048)
  if (!raw.startsWith("https://")) fail("credential delegation network origin scheme must be canonical lowercase https")
  const authorityText = raw.slice("https://".length)
  if (authorityText.includes("/")) fail("credential delegation network origin path is forbidden")
  if (raw.includes("*")) fail("credential delegation network origin wildcard is forbidden")
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    fail("credential delegation network origin is invalid")
  }
  if (url.protocol !== "https:") fail("credential delegation network origin must use https")
  if (url.username || url.password) fail("credential delegation network origin userinfo is forbidden")
  if (url.search || url.hash) fail("credential delegation network origin query/fragment is forbidden")
  if (url.pathname !== "/") fail("credential delegation network origin path is forbidden")
  const host = validateDnsHost(url.hostname)
  const port = url.port || "443"
  const portNumber = Number(port)
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) fail("credential delegation network origin port is invalid")
  return `https://${host}:${portNumber}`
}

export function canonicalizeCredentialNetworkOrigins(value: unknown): string[] {
  return canonicalSet(value, "credential delegation networkOrigins", canonicalizeCredentialNetworkOrigin, true)
}

function canonicalScopes(value: unknown): string[] {
  return canonicalSet(value, "credential delegation credentialScopes", (item, label) => nonEmptyString(item, label, 256))
}

function canonicalProvenanceRefs(value: unknown): string[] {
  return canonicalSet(value, "credential delegation provenanceRefs", opaqueRef)
}

function normalizeAudience(value: unknown, providerId: string): CredentialDelegationAudienceV1 {
  const record = exactPlainRecord(value, AUDIENCE_KEYS, "credential delegation audience")
  const audienceProvider = safeRef(record.providerId, "credential delegation audience providerId")
  if (audienceProvider !== providerId) fail("credential delegation audience providerId must equal delegation providerId")
  return {
    providerId: audienceProvider,
    service: nonEmptyString(record.service, "credential delegation audience service", 256),
    networkOrigins: canonicalizeCredentialNetworkOrigins(record.networkOrigins),
  }
}

function normalizeSubstrate(value: unknown): CredentialDelegationSubstrateV1 {
  const record = exactPlainRecord(value, SUBSTRATE_KEYS, "credential delegation substrate")
  return {
    manifestDigest: digest(record.manifestDigest, "credential delegation substrate manifestDigest"),
    substrateBindingDigest: digest(record.substrateBindingDigest, "credential delegation substrate substrateBindingDigest"),
    substrateInstanceRef: safeRef(record.substrateInstanceRef, "credential delegation substrate substrateInstanceRef"),
    issuanceObservationRef: opaqueRef(record.issuanceObservationRef, "credential delegation substrate issuanceObservationRef"),
  }
}

function delegationFacts(input: ExecutionCredentialDelegationInput): Omit<ExecutionCredentialDelegationV1, "schemaVersion" | "delegationId" | "delegationDigest"> {
  const providerId = safeRef(input.providerId, "credential delegation providerId")
  const substrateBindingMode = input.substrateBindingMode
  if (substrateBindingMode !== "required" && substrateBindingMode !== "not_required") fail("credential delegation substrateBindingMode is invalid")
  let substrate: CredentialDelegationSubstrateV1 | undefined
  if (substrateBindingMode === "required") {
    if (input.substrate === undefined) fail("credential delegation required substrate is missing")
    substrate = normalizeSubstrate(input.substrate)
  } else if (input.substrate !== undefined) {
    fail("credential delegation not_required substrate must be absent")
  }

  const deliveryMode = input.deliveryMode
  if (!DELIVERY_MODES.has(deliveryMode)) fail("credential delegation deliveryMode is invalid")
  if (input.redemptionMax !== 1) fail("credential delegation redemptionMax must equal 1")

  const issuedAt = timestamp(input.issuedAt, "credential delegation issuedAt")
  const notBefore = timestamp(input.notBefore, "credential delegation notBefore")
  const expiresAt = timestamp(input.expiresAt, "credential delegation expiresAt")
  if (Date.parse(issuedAt) > Date.parse(notBefore) || Date.parse(notBefore) >= Date.parse(expiresAt)) {
    fail("credential delegation requires issuedAt <= notBefore < expiresAt")
  }

  return {
    executionId: safeRef(input.executionId, "credential delegation executionId"),
    dispatchId: safeRef(input.dispatchId, "credential delegation dispatchId"),
    executionBindingRef: safeRef(input.executionBindingRef, "credential delegation executionBindingRef"),
    grantId: safeRef(input.grantId, "credential delegation grantId"),
    authorityDigest: digest(input.authorityDigest, "credential delegation authorityDigest"),
    runtimeId: safeRef(input.runtimeId, "credential delegation runtimeId"),
    providerId,
    ...(input.providerFailureDomainId !== undefined ? { providerFailureDomainId: safeRef(input.providerFailureDomainId, "credential delegation providerFailureDomainId") } : {}),
    credentialProfileRef: safeRef(input.credentialProfileRef, "credential delegation credentialProfileRef"),
    substrateBindingMode,
    ...(substrate !== undefined ? { substrate } : {}),
    consumerBindingRef: safeRef(input.consumerBindingRef, "credential delegation consumerBindingRef"),
    audience: normalizeAudience(input.audience, providerId),
    credentialScopes: canonicalScopes(input.credentialScopes),
    deliveryMode: deliveryMode as CredentialDelegationDeliveryMode,
    redemptionMax: 1,
    issuedAt,
    notBefore,
    expiresAt,
    policyVersion: safeRef(input.policyVersion, "credential delegation policyVersion"),
    issuerRef: opaqueRef(input.issuerRef, "credential delegation issuerRef"),
    provenanceRefs: canonicalProvenanceRefs(input.provenanceRefs),
  }
}

export function executionCredentialDelegationDigest(input: ExecutionCredentialDelegationInput): string {
  return sha256(delegationFacts(input))
}

export function createExecutionCredentialDelegation(input: ExecutionCredentialDelegationInput): ExecutionCredentialDelegationV1 {
  const facts = delegationFacts(input)
  return {
    schemaVersion: EXECUTION_CREDENTIAL_DELEGATION_SCHEMA_VERSION,
    delegationId: safeRef(input.delegationId, "credential delegation delegationId"),
    delegationDigest: sha256(facts),
    ...facts,
  }
}

export function validateExecutionCredentialDelegation(value: unknown): ExecutionCredentialDelegationV1 {
  const record = exactPlainRecord(value, DELEGATION_KEYS, "credential delegation")
  if (record.schemaVersion !== EXECUTION_CREDENTIAL_DELEGATION_SCHEMA_VERSION) fail("credential delegation schemaVersion mismatch")
  const input: ExecutionCredentialDelegationInput = {
    delegationId: safeRef(record.delegationId, "credential delegation delegationId"),
    executionId: safeRef(record.executionId, "credential delegation executionId"),
    dispatchId: safeRef(record.dispatchId, "credential delegation dispatchId"),
    executionBindingRef: safeRef(record.executionBindingRef, "credential delegation executionBindingRef"),
    grantId: safeRef(record.grantId, "credential delegation grantId"),
    authorityDigest: digest(record.authorityDigest, "credential delegation authorityDigest"),
    runtimeId: safeRef(record.runtimeId, "credential delegation runtimeId"),
    providerId: safeRef(record.providerId, "credential delegation providerId"),
    ...(record.providerFailureDomainId !== undefined ? { providerFailureDomainId: safeRef(record.providerFailureDomainId, "credential delegation providerFailureDomainId") } : {}),
    credentialProfileRef: safeRef(record.credentialProfileRef, "credential delegation credentialProfileRef"),
    substrateBindingMode: record.substrateBindingMode as ExecutionCredentialDelegationInput["substrateBindingMode"],
    ...(record.substrate !== undefined ? { substrate: normalizeSubstrate(record.substrate) } : {}),
    consumerBindingRef: safeRef(record.consumerBindingRef, "credential delegation consumerBindingRef"),
    audience: record.audience as CredentialDelegationAudienceV1,
    credentialScopes: record.credentialScopes as string[],
    deliveryMode: record.deliveryMode as CredentialDelegationDeliveryMode,
    redemptionMax: record.redemptionMax as 1,
    issuedAt: timestamp(record.issuedAt, "credential delegation issuedAt"),
    notBefore: timestamp(record.notBefore, "credential delegation notBefore"),
    expiresAt: timestamp(record.expiresAt, "credential delegation expiresAt"),
    policyVersion: safeRef(record.policyVersion, "credential delegation policyVersion"),
    issuerRef: opaqueRef(record.issuerRef, "credential delegation issuerRef"),
    provenanceRefs: record.provenanceRefs as string[],
  }
  const candidate = createExecutionCredentialDelegation(input)
  if (digest(record.delegationDigest, "credential delegation delegationDigest") !== candidate.delegationDigest) fail("credential delegation digest mismatch")
  return candidate
}

export function assertCredentialDelegationExpiryWithin(value: ExecutionCredentialDelegationV1, upstreamExpiresAt: string): ExecutionCredentialDelegationV1 {
  const delegation = validateExecutionCredentialDelegation(value)
  const upstream = timestamp(upstreamExpiresAt, "credential delegation upstreamExpiresAt")
  if (Date.parse(delegation.expiresAt) > Date.parse(upstream)) fail("credential delegation expiresAt exceeds upstream bound")
  return delegation
}

function lifecycleInvariant(record: CredentialDelegationLifecycleV1): void {
  const hasClaimId = record.claimId !== undefined
  const hasClaimOwner = record.claimOwnerRef !== undefined
  const hasClaimedAt = record.claimedAt !== undefined
  const hasAnyClaim = hasClaimId || hasClaimOwner || hasClaimedAt
  if (hasAnyClaim && !(hasClaimId && hasClaimOwner && hasClaimedAt)) fail("credential delegation lifecycle claim fields must be all present or all absent")
  if (record.redeemedAt !== undefined && !hasAnyClaim) fail("credential delegation lifecycle redeemedAt requires claim lineage")

  if (record.state === "issued" || record.state === "invalidated") {
    if (hasAnyClaim || record.redeemedAt !== undefined) fail(`credential delegation lifecycle ${record.state} cannot contain claim/redeem fields`)
  }
  if (record.state === "redemption_claimed" || record.state === "redemption_uncertain") {
    if (!hasAnyClaim || record.redeemedAt !== undefined) fail(`credential delegation lifecycle ${record.state} requires claim lineage and no redeemedAt`)
  }
  if (record.state === "redeemed") {
    if (!hasAnyClaim || record.redeemedAt === undefined) fail("credential delegation lifecycle redeemed requires claim lineage and redeemedAt")
  }
  if (record.state === "issued" && record.revision !== 0) fail("credential delegation lifecycle issued revision must be 0")
  if (record.state === "redemption_claimed" && record.revision < 1) fail("credential delegation lifecycle redemption_claimed revision must be >= 1")
  if ((record.state === "redemption_uncertain" || record.state === "redeemed") && record.revision < 2) fail(`credential delegation lifecycle ${record.state} revision must be >= 2`)
  if (record.state === "invalidated" && record.revision !== 1) fail("credential delegation lifecycle invalidated revision must be 1")
  if ((record.state === "revoked" || record.state === "expired") && record.revision < 1) fail(`credential delegation lifecycle ${record.state} revision must be >= 1`)
  if (record.claimedAt !== undefined && Date.parse(record.claimedAt) > Date.parse(record.stateChangedAt)) fail("credential delegation lifecycle claimedAt cannot follow stateChangedAt")
  if (record.redeemedAt !== undefined) {
    if (Date.parse(record.redeemedAt) < Date.parse(record.claimedAt!)) fail("credential delegation lifecycle redeemedAt cannot precede claimedAt")
    if (Date.parse(record.redeemedAt) > Date.parse(record.stateChangedAt)) fail("credential delegation lifecycle redeemedAt cannot follow stateChangedAt")
  }
}

export function createCredentialDelegationLifecycle(delegationValue: ExecutionCredentialDelegationV1, stateChangedAt = delegationValue.issuedAt): CredentialDelegationLifecycleV1 {
  const delegation = validateExecutionCredentialDelegation(delegationValue)
  const changedAt = timestamp(stateChangedAt, "credential delegation lifecycle stateChangedAt")
  if (Date.parse(changedAt) < Date.parse(delegation.issuedAt)) fail("credential delegation lifecycle cannot precede delegation issuance")
  return {
    schemaVersion: CREDENTIAL_DELEGATION_LIFECYCLE_SCHEMA_VERSION,
    delegationId: delegation.delegationId,
    delegationDigest: delegation.delegationDigest,
    state: "issued",
    revision: 0,
    stateChangedAt: changedAt,
  }
}

export function validateCredentialDelegationLifecycle(value: unknown): CredentialDelegationLifecycleV1 {
  const record = exactPlainRecord(value, LIFECYCLE_KEYS, "credential delegation lifecycle")
  if (record.schemaVersion !== CREDENTIAL_DELEGATION_LIFECYCLE_SCHEMA_VERSION) fail("credential delegation lifecycle schemaVersion mismatch")
  const state = nonEmptyString(record.state, "credential delegation lifecycle state", 64) as CredentialDelegationState
  if (!STATES.has(state)) fail("credential delegation lifecycle state is invalid")
  const candidate: CredentialDelegationLifecycleV1 = {
    schemaVersion: CREDENTIAL_DELEGATION_LIFECYCLE_SCHEMA_VERSION,
    delegationId: safeRef(record.delegationId, "credential delegation lifecycle delegationId"),
    delegationDigest: digest(record.delegationDigest, "credential delegation lifecycle delegationDigest"),
    state,
    revision: integer(record.revision, "credential delegation lifecycle revision"),
    ...(record.claimId !== undefined ? { claimId: safeRef(record.claimId, "credential delegation lifecycle claimId") } : {}),
    ...(record.claimOwnerRef !== undefined ? { claimOwnerRef: safeRef(record.claimOwnerRef, "credential delegation lifecycle claimOwnerRef") } : {}),
    ...(record.claimedAt !== undefined ? { claimedAt: timestamp(record.claimedAt, "credential delegation lifecycle claimedAt") } : {}),
    ...(record.redeemedAt !== undefined ? { redeemedAt: timestamp(record.redeemedAt, "credential delegation lifecycle redeemedAt") } : {}),
    stateChangedAt: timestamp(record.stateChangedAt, "credential delegation lifecycle stateChangedAt"),
  }
  lifecycleInvariant(candidate)
  return candidate
}

const LEGAL_TRANSITIONS: Record<CredentialDelegationState, ReadonlySet<CredentialDelegationState>> = {
  issued: new Set(["redemption_claimed", "expired", "revoked", "invalidated"]),
  redemption_claimed: new Set(["redeemed", "redemption_uncertain", "revoked", "expired"]),
  redemption_uncertain: new Set(["redeemed", "revoked", "expired"]),
  redeemed: new Set(["revoked", "expired"]),
  expired: new Set(),
  revoked: new Set(),
  invalidated: new Set(),
}

export function transitionCredentialDelegationLifecycle(
  lifecycleValue: CredentialDelegationLifecycleV1,
  transitionValue: CredentialDelegationLifecycleTransitionInput,
): CredentialDelegationLifecycleV1 {
  const lifecycle = validateCredentialDelegationLifecycle(lifecycleValue)
  const transition = exactPlainRecord(transitionValue, TRANSITION_KEYS, "credential delegation lifecycle transition")
  const expectedRevision = integer(transition.expectedRevision, "credential delegation lifecycle expectedRevision")
  if (expectedRevision !== lifecycle.revision) fail("credential delegation lifecycle revision conflict", "credential-delegation-revision-conflict")
  const toState = nonEmptyString(transition.toState, "credential delegation lifecycle toState", 64) as CredentialDelegationState
  if (toState === "issued" || !STATES.has(toState) || !LEGAL_TRANSITIONS[lifecycle.state].has(toState)) {
    fail(`credential delegation lifecycle illegal transition ${lifecycle.state} -> ${toState}`)
  }
  const stateChangedAt = timestamp(transition.stateChangedAt, "credential delegation lifecycle transition stateChangedAt")
  if (Date.parse(stateChangedAt) < Date.parse(lifecycle.stateChangedAt)) fail("credential delegation lifecycle stateChangedAt cannot move backward")

  const forbiddenClaimInput = toState !== "redemption_claimed" && (transition.claimId !== undefined || transition.claimOwnerRef !== undefined || transition.claimedAt !== undefined)
  if (forbiddenClaimInput) fail("credential delegation lifecycle claim fields are only accepted for issued -> redemption_claimed")
  if (toState !== "redeemed" && transition.redeemedAt !== undefined) fail("credential delegation lifecycle redeemedAt is only accepted for redeemed transition")
  if (transition.recoveryEvidenceRef !== undefined && !(lifecycle.state === "redemption_uncertain" && toState === "redeemed")) {
    fail("credential delegation recoveryEvidenceRef is only accepted for redemption_uncertain -> redeemed")
  }

  let candidate: CredentialDelegationLifecycleV1 = {
    ...lifecycle,
    state: toState,
    revision: lifecycle.revision + 1,
    stateChangedAt,
  }

  if (toState === "redemption_claimed") {
    if (lifecycle.state !== "issued") fail("credential delegation claim transition requires issued state")
    const claimId = safeRef(transition.claimId, "credential delegation lifecycle transition claimId")
    const claimOwnerRef = safeRef(transition.claimOwnerRef, "credential delegation lifecycle transition claimOwnerRef")
    const claimedAt = timestamp(transition.claimedAt, "credential delegation lifecycle transition claimedAt")
    if (Date.parse(claimedAt) < Date.parse(lifecycle.stateChangedAt) || Date.parse(claimedAt) > Date.parse(stateChangedAt)) {
      fail("credential delegation lifecycle claimedAt is outside prior/current state bounds")
    }
    candidate = { ...candidate, claimId, claimOwnerRef, claimedAt }
  }

  if (toState === "redeemed") {
    if (!lifecycle.claimId || !lifecycle.claimOwnerRef || !lifecycle.claimedAt) fail("credential delegation redeemed transition requires existing claim lineage")
    if (lifecycle.state === "redemption_uncertain") {
      opaqueRef(transition.recoveryEvidenceRef, "credential delegation lifecycle recoveryEvidenceRef")
    } else if (transition.recoveryEvidenceRef !== undefined) {
      fail("credential delegation lifecycle recoveryEvidenceRef is unexpected")
    }
    const redeemedAt = timestamp(transition.redeemedAt, "credential delegation lifecycle transition redeemedAt")
    if (Date.parse(redeemedAt) < Date.parse(lifecycle.stateChangedAt) || Date.parse(redeemedAt) < Date.parse(lifecycle.claimedAt) || Date.parse(redeemedAt) > Date.parse(stateChangedAt)) {
      fail("credential delegation lifecycle redeemedAt is outside claim/state bounds")
    }
    candidate = { ...candidate, redeemedAt }
  }

  lifecycleInvariant(candidate)
  return candidate
}

export function credentialDelegationAudienceDigest(audienceValue: CredentialDelegationAudienceV1): string {
  const providerId = safeRef(audienceValue.providerId, "credential delegation audience providerId")
  return sha256(normalizeAudience(audienceValue, providerId))
}

export function credentialDelegationScopeDigest(scopesValue: string[]): string {
  return sha256(canonicalScopes(scopesValue))
}

function receiptFacts(input: CredentialDelegationReceiptInput): Omit<CredentialDelegationReceiptV1, "receiptDigest"> {
  const delegation = validateExecutionCredentialDelegation(input.delegation)
  const lifecycle = validateCredentialDelegationLifecycle(input.lifecycle)
  if (lifecycle.delegationId !== delegation.delegationId || lifecycle.delegationDigest !== delegation.delegationDigest) {
    fail("credential delegation receipt lifecycle/delegation mismatch")
  }
  if (lifecycle.state !== "redeemed" || !lifecycle.claimId || !lifecycle.claimedAt || !lifecycle.redeemedAt) {
    fail("credential delegation receipt requires redeemed lifecycle with claim lineage")
  }
  return {
    schemaVersion: CREDENTIAL_DELEGATION_RECEIPT_SCHEMA_VERSION,
    delegationId: delegation.delegationId,
    delegationDigest: delegation.delegationDigest,
    executionId: delegation.executionId,
    dispatchId: delegation.dispatchId,
    executionBindingRef: delegation.executionBindingRef,
    grantId: delegation.grantId,
    authorityDigest: delegation.authorityDigest,
    runtimeId: delegation.runtimeId,
    providerId: delegation.providerId,
    consumerBindingRef: delegation.consumerBindingRef,
    audienceDigest: sha256(delegation.audience),
    scopeDigest: sha256(delegation.credentialScopes),
    substrateBindingMode: delegation.substrateBindingMode,
    ...(delegation.substrate !== undefined ? {
      manifestDigest: delegation.substrate.manifestDigest,
      substrateBindingDigest: delegation.substrate.substrateBindingDigest,
      substrateInstanceRef: delegation.substrate.substrateInstanceRef,
    } : {}),
    claimId: lifecycle.claimId,
    deliveryMode: delegation.deliveryMode,
    deliveryEvidenceRef: opaqueRef(input.deliveryEvidenceRef, "credential delegation receipt deliveryEvidenceRef"),
    ...(input.credentialMaterialVersionRef !== undefined ? {
      credentialMaterialVersionRef: opaqueRef(input.credentialMaterialVersionRef, "credential delegation receipt credentialMaterialVersionRef"),
    } : {}),
    claimedAt: lifecycle.claimedAt,
    redeemedAt: lifecycle.redeemedAt,
    trustLevel: "observed",
    finalTruthAuthority: false,
  }
}

export function credentialDelegationReceiptDigest(input: CredentialDelegationReceiptInput): string {
  return sha256(receiptFacts(input))
}

export function createCredentialDelegationReceipt(input: CredentialDelegationReceiptInput): CredentialDelegationReceiptV1 {
  const facts = receiptFacts(input)
  return { ...facts, receiptDigest: sha256(facts) }
}

export function validateCredentialDelegationReceipt(value: unknown): CredentialDelegationReceiptV1 {
  const record = exactPlainRecord(value, RECEIPT_KEYS, "credential delegation receipt")
  if (record.schemaVersion !== CREDENTIAL_DELEGATION_RECEIPT_SCHEMA_VERSION) fail("credential delegation receipt schemaVersion mismatch")
  if (record.trustLevel !== "observed" || record.finalTruthAuthority !== false) fail("credential delegation receipt authority/trust mismatch")
  const substrateBindingMode = record.substrateBindingMode
  if (substrateBindingMode !== "required" && substrateBindingMode !== "not_required") fail("credential delegation receipt substrateBindingMode is invalid")
  const hasAnySubstrate = record.manifestDigest !== undefined || record.substrateBindingDigest !== undefined || record.substrateInstanceRef !== undefined
  if (substrateBindingMode === "required" && !(record.manifestDigest !== undefined && record.substrateBindingDigest !== undefined && record.substrateInstanceRef !== undefined)) {
    fail("credential delegation receipt required substrate lineage is incomplete")
  }
  if (substrateBindingMode === "not_required" && hasAnySubstrate) fail("credential delegation receipt not_required substrate lineage must be absent")
  const deliveryMode = nonEmptyString(record.deliveryMode, "credential delegation receipt deliveryMode", 64)
  if (!DELIVERY_MODES.has(deliveryMode)) fail("credential delegation receipt deliveryMode is invalid")
  const facts: Omit<CredentialDelegationReceiptV1, "receiptDigest"> = {
    schemaVersion: CREDENTIAL_DELEGATION_RECEIPT_SCHEMA_VERSION,
    delegationId: safeRef(record.delegationId, "credential delegation receipt delegationId"),
    delegationDigest: digest(record.delegationDigest, "credential delegation receipt delegationDigest"),
    executionId: safeRef(record.executionId, "credential delegation receipt executionId"),
    dispatchId: safeRef(record.dispatchId, "credential delegation receipt dispatchId"),
    executionBindingRef: safeRef(record.executionBindingRef, "credential delegation receipt executionBindingRef"),
    grantId: safeRef(record.grantId, "credential delegation receipt grantId"),
    authorityDigest: digest(record.authorityDigest, "credential delegation receipt authorityDigest"),
    runtimeId: safeRef(record.runtimeId, "credential delegation receipt runtimeId"),
    providerId: safeRef(record.providerId, "credential delegation receipt providerId"),
    consumerBindingRef: safeRef(record.consumerBindingRef, "credential delegation receipt consumerBindingRef"),
    audienceDigest: digest(record.audienceDigest, "credential delegation receipt audienceDigest"),
    scopeDigest: digest(record.scopeDigest, "credential delegation receipt scopeDigest"),
    substrateBindingMode,
    ...(record.manifestDigest !== undefined ? { manifestDigest: digest(record.manifestDigest, "credential delegation receipt manifestDigest") } : {}),
    ...(record.substrateBindingDigest !== undefined ? { substrateBindingDigest: digest(record.substrateBindingDigest, "credential delegation receipt substrateBindingDigest") } : {}),
    ...(record.substrateInstanceRef !== undefined ? { substrateInstanceRef: safeRef(record.substrateInstanceRef, "credential delegation receipt substrateInstanceRef") } : {}),
    claimId: safeRef(record.claimId, "credential delegation receipt claimId"),
    deliveryMode: deliveryMode as CredentialDelegationDeliveryMode,
    deliveryEvidenceRef: opaqueRef(record.deliveryEvidenceRef, "credential delegation receipt deliveryEvidenceRef"),
    ...(record.credentialMaterialVersionRef !== undefined ? {
      credentialMaterialVersionRef: opaqueRef(record.credentialMaterialVersionRef, "credential delegation receipt credentialMaterialVersionRef"),
    } : {}),
    claimedAt: timestamp(record.claimedAt, "credential delegation receipt claimedAt"),
    redeemedAt: timestamp(record.redeemedAt, "credential delegation receipt redeemedAt"),
    trustLevel: "observed",
    finalTruthAuthority: false,
  }
  if (Date.parse(facts.redeemedAt) < Date.parse(facts.claimedAt)) fail("credential delegation receipt redeemedAt cannot precede claimedAt")
  const expected = sha256(facts)
  if (digest(record.receiptDigest, "credential delegation receipt receiptDigest") !== expected) fail("credential delegation receipt digest mismatch")
  return { ...facts, receiptDigest: expected }
}
