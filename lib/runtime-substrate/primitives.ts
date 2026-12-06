import { createHash } from "node:crypto"
import { canonicalStringify } from "@/lib/authority/canonical"
import {
  RUNTIME_ARTIFACT_MANIFEST_VERSION,
  RUNTIME_ARTIFACT_TYPES,
  RUNTIME_EXECUTION_ARTIFACT_TYPES,
  RUNTIME_SUBSTRATE_BINDING_VERSION,
  RUNTIME_SUBSTRATE_OBSERVATION_VERSION,
  type RuntimeArtifactIdentityV1,
  type RuntimeArtifactManifestV1,
  type RuntimeArtifactManifestV1Input,
  type RuntimeObservedArtifactV1,
  type RuntimeOwnershipState,
  type RuntimeSubstrateBindingV1,
  type RuntimeSubstrateBindingV1Input,
  type RuntimeSubstrateExpectedLineage,
  type RuntimeSubstrateObservationV1,
  type RuntimeSubstrateObservationV1Input,
} from "./types"

const HEX_64 = /^[a-f0-9]{64}$/
const ARTIFACT_TYPES = new Set<string>(RUNTIME_ARTIFACT_TYPES)
const EXECUTION_ARTIFACT_TYPES = new Set<string>(RUNTIME_EXECUTION_ARTIFACT_TYPES)
const OWNERSHIP_STATES = new Set<RuntimeOwnershipState>(["dcos_managed", "foreign", "unknown"])

const ARTIFACT_KEYS = new Set(["role", "artifactType", "digestAlgorithm", "digest", "immutableRef", "provenanceRefs"])
const MANIFEST_KEYS = new Set([
  "schemaVersion", "runtimeId", "runtimeKind", "adapterId", "artifacts", "protocolVersion", "adapterVersion", "manifestDigest",
])
const BINDING_KEYS = new Set([
  "schemaVersion", "manifestDigest", "executionId", "dispatchId", "runtimeId", "executionBindingRef", "grantId", "authorityDigest", "leaseId", "bindingDigest",
])
const OBSERVED_ARTIFACT_KEYS = new Set(["role", "digestAlgorithm", "digest", "sourceEvidenceRef"])
const OBSERVATION_KEYS = new Set([
  "schemaVersion", "executionId", "dispatchId", "runtimeId", "providerId", "manifestDigest", "substrateInstanceRef", "observedArtifacts",
  "ownershipState", "ownershipEvidenceRef", "observedAt", "validUntil", "observationDigest", "trustLevel", "finalTruthAuthority",
])

export class RuntimeSubstrateIdentityError extends Error {
  constructor(message: string, readonly code = "runtime-substrate-invalid") {
    super(message)
    this.name = "RuntimeSubstrateIdentityError"
  }
}

function fail(message: string): never {
  throw new RuntimeSubstrateIdentityError(message)
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalStringify(value), "utf8").digest("hex")
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`)
  return value as Record<string, unknown>
}

function assertKnownKeys(record: Record<string, unknown>, keys: Set<string>, label: string): void {
  for (const key of Object.keys(record)) if (!keys.has(key)) fail(`${label} unknown field ${key}`)
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${label} must be a non-empty string`)
  return value.trim()
}

function digest(value: unknown, label: string): string {
  const normalized = nonEmptyString(value, label).toLowerCase()
  if (!HEX_64.test(normalized)) fail(`${label} must be a SHA-256 hex digest`)
  return normalized
}

function stringSet(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) fail(`${label} must be an array`)
  const normalized = value.map((item, index) => nonEmptyString(item, `${label}[${index}]`))
  return [...new Set(normalized)].sort()
}

function timestamp(value: unknown, label: string): string {
  const result = nonEmptyString(value, label)
  if (Number.isNaN(Date.parse(result))) fail(`${label} must be a valid timestamp`)
  return result
}

function normalizeArtifact(value: unknown): RuntimeArtifactIdentityV1 {
  const record = recordOf(value, "runtime substrate artifact")
  assertKnownKeys(record, ARTIFACT_KEYS, "runtime substrate artifact")
  const role = nonEmptyString(record.role, "runtime substrate artifact role")
  const artifactType = nonEmptyString(record.artifactType, "runtime substrate artifactType")
  if (!ARTIFACT_TYPES.has(artifactType)) fail(`runtime substrate unsupported artifactType ${artifactType}`)
  if (record.digestAlgorithm !== "sha256") fail("runtime substrate artifact digestAlgorithm must be sha256")
  return {
    role,
    artifactType: artifactType as RuntimeArtifactIdentityV1["artifactType"],
    digestAlgorithm: "sha256",
    digest: digest(record.digest, "runtime substrate artifact digest"),
    ...(record.immutableRef !== undefined ? { immutableRef: nonEmptyString(record.immutableRef, "runtime substrate artifact immutableRef") } : {}),
    provenanceRefs: stringSet(record.provenanceRefs, "runtime substrate artifact provenanceRefs"),
  }
}

function artifactIdentityKey(artifact: RuntimeArtifactIdentityV1): string {
  return canonicalStringify({
    role: artifact.role,
    artifactType: artifact.artifactType,
    digestAlgorithm: artifact.digestAlgorithm,
    digest: artifact.digest,
    ...(artifact.immutableRef !== undefined ? { immutableRef: artifact.immutableRef } : {}),
  })
}

/**
 * Domain-level set canonicalization required by the P6 design review.
 * Roles are unique semantic slots. Exact duplicate identities merge provenance
 * refs; same-role conflicting identities fail closed. Output order is stable.
 */
export function canonicalizeRuntimeArtifacts(value: unknown): RuntimeArtifactIdentityV1[] {
  if (!Array.isArray(value) || value.length === 0) fail("runtime substrate artifacts must be a non-empty array")
  const byRole = new Map<string, RuntimeArtifactIdentityV1>()
  for (const raw of value) {
    const artifact = normalizeArtifact(raw)
    const existing = byRole.get(artifact.role)
    if (!existing) {
      byRole.set(artifact.role, artifact)
      continue
    }
    if (artifactIdentityKey(existing) !== artifactIdentityKey(artifact)) {
      fail(`runtime substrate conflicting duplicate artifact role ${artifact.role}`)
    }
    byRole.set(artifact.role, {
      ...existing,
      provenanceRefs: [...new Set([...existing.provenanceRefs, ...artifact.provenanceRefs])].sort(),
    })
  }
  return [...byRole.values()].sort((a, b) => {
    if (a.role < b.role) return -1
    if (a.role > b.role) return 1
    const aKey = artifactIdentityKey(a)
    const bKey = artifactIdentityKey(b)
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0
  })
}

function manifestFacts(input: RuntimeArtifactManifestV1Input): Omit<RuntimeArtifactManifestV1, "manifestDigest"> {
  const artifacts = canonicalizeRuntimeArtifacts(input.artifacts)
  if (!artifacts.some((artifact) => EXECUTION_ARTIFACT_TYPES.has(artifact.artifactType))) {
    fail("runtime substrate manifest requires at least one execution artifact identity; source_inventory is provenance only")
  }
  return {
    schemaVersion: RUNTIME_ARTIFACT_MANIFEST_VERSION,
    runtimeId: nonEmptyString(input.runtimeId, "runtime substrate manifest runtimeId"),
    runtimeKind: nonEmptyString(input.runtimeKind, "runtime substrate manifest runtimeKind"),
    ...(input.adapterId !== undefined ? { adapterId: nonEmptyString(input.adapterId, "runtime substrate manifest adapterId") } : {}),
    artifacts,
    ...(input.protocolVersion !== undefined ? { protocolVersion: nonEmptyString(input.protocolVersion, "runtime substrate manifest protocolVersion") } : {}),
    ...(input.adapterVersion !== undefined ? { adapterVersion: nonEmptyString(input.adapterVersion, "runtime substrate manifest adapterVersion") } : {}),
  }
}

export function runtimeArtifactManifestDigest(input: RuntimeArtifactManifestV1Input): string {
  return sha256(manifestFacts(input))
}

export function createRuntimeArtifactManifest(input: RuntimeArtifactManifestV1Input): RuntimeArtifactManifestV1 {
  const facts = manifestFacts(input)
  return { ...facts, manifestDigest: sha256(facts) }
}

export function validateRuntimeArtifactManifest(value: unknown): RuntimeArtifactManifestV1 {
  const record = recordOf(value, "runtime substrate manifest")
  assertKnownKeys(record, MANIFEST_KEYS, "runtime substrate manifest")
  if (record.schemaVersion !== RUNTIME_ARTIFACT_MANIFEST_VERSION) fail("runtime substrate manifest schemaVersion mismatch")
  const input: RuntimeArtifactManifestV1Input = {
    runtimeId: nonEmptyString(record.runtimeId, "runtime substrate manifest runtimeId"),
    runtimeKind: nonEmptyString(record.runtimeKind, "runtime substrate manifest runtimeKind"),
    ...(record.adapterId !== undefined ? { adapterId: nonEmptyString(record.adapterId, "runtime substrate manifest adapterId") } : {}),
    artifacts: canonicalizeRuntimeArtifacts(record.artifacts),
    ...(record.protocolVersion !== undefined ? { protocolVersion: nonEmptyString(record.protocolVersion, "runtime substrate manifest protocolVersion") } : {}),
    ...(record.adapterVersion !== undefined ? { adapterVersion: nonEmptyString(record.adapterVersion, "runtime substrate manifest adapterVersion") } : {}),
  }
  const candidate = createRuntimeArtifactManifest(input)
  if (digest(record.manifestDigest, "runtime substrate manifest manifestDigest") !== candidate.manifestDigest) {
    fail("runtime substrate manifest digest mismatch")
  }
  return candidate
}

function bindingFacts(input: RuntimeSubstrateBindingV1Input): Omit<RuntimeSubstrateBindingV1, "bindingDigest"> {
  return {
    schemaVersion: RUNTIME_SUBSTRATE_BINDING_VERSION,
    manifestDigest: digest(input.manifestDigest, "runtime substrate binding manifestDigest"),
    executionId: nonEmptyString(input.executionId, "runtime substrate binding executionId"),
    dispatchId: nonEmptyString(input.dispatchId, "runtime substrate binding dispatchId"),
    runtimeId: nonEmptyString(input.runtimeId, "runtime substrate binding runtimeId"),
    executionBindingRef: nonEmptyString(input.executionBindingRef, "runtime substrate binding executionBindingRef"),
    grantId: nonEmptyString(input.grantId, "runtime substrate binding grantId"),
    authorityDigest: digest(input.authorityDigest, "runtime substrate binding authorityDigest"),
    ...(input.leaseId !== undefined ? { leaseId: nonEmptyString(input.leaseId, "runtime substrate binding leaseId") } : {}),
  }
}

export function runtimeSubstrateBindingDigest(input: RuntimeSubstrateBindingV1Input): string {
  return sha256(bindingFacts(input))
}

export function createRuntimeSubstrateBinding(input: RuntimeSubstrateBindingV1Input): RuntimeSubstrateBindingV1 {
  const facts = bindingFacts(input)
  return { ...facts, bindingDigest: sha256(facts) }
}

export function validateRuntimeSubstrateBinding(value: unknown): RuntimeSubstrateBindingV1 {
  const record = recordOf(value, "runtime substrate binding")
  assertKnownKeys(record, BINDING_KEYS, "runtime substrate binding")
  if (record.schemaVersion !== RUNTIME_SUBSTRATE_BINDING_VERSION) fail("runtime substrate binding schemaVersion mismatch")
  const input: RuntimeSubstrateBindingV1Input = {
    manifestDigest: digest(record.manifestDigest, "runtime substrate binding manifestDigest"),
    executionId: nonEmptyString(record.executionId, "runtime substrate binding executionId"),
    dispatchId: nonEmptyString(record.dispatchId, "runtime substrate binding dispatchId"),
    runtimeId: nonEmptyString(record.runtimeId, "runtime substrate binding runtimeId"),
    executionBindingRef: nonEmptyString(record.executionBindingRef, "runtime substrate binding executionBindingRef"),
    grantId: nonEmptyString(record.grantId, "runtime substrate binding grantId"),
    authorityDigest: digest(record.authorityDigest, "runtime substrate binding authorityDigest"),
    ...(record.leaseId !== undefined ? { leaseId: nonEmptyString(record.leaseId, "runtime substrate binding leaseId") } : {}),
  }
  const candidate = createRuntimeSubstrateBinding(input)
  if (digest(record.bindingDigest, "runtime substrate binding bindingDigest") !== candidate.bindingDigest) {
    fail("runtime substrate binding digest mismatch")
  }
  return candidate
}

function normalizeObservedArtifacts(value: unknown): RuntimeObservedArtifactV1[] {
  if (!Array.isArray(value) || value.length === 0) fail("runtime substrate observedArtifacts must be a non-empty array")
  const byRole = new Map<string, RuntimeObservedArtifactV1>()
  for (const raw of value) {
    const record = recordOf(raw, "runtime substrate observed artifact")
    assertKnownKeys(record, OBSERVED_ARTIFACT_KEYS, "runtime substrate observed artifact")
    if (record.digestAlgorithm !== "sha256") fail("runtime substrate observed artifact digestAlgorithm must be sha256")
    const artifact: RuntimeObservedArtifactV1 = {
      role: nonEmptyString(record.role, "runtime substrate observed artifact role"),
      digestAlgorithm: "sha256",
      digest: digest(record.digest, "runtime substrate observed artifact digest"),
      sourceEvidenceRef: nonEmptyString(record.sourceEvidenceRef, "runtime substrate observed artifact sourceEvidenceRef"),
    }
    const existing = byRole.get(artifact.role)
    if (existing && canonicalStringify(existing) !== canonicalStringify(artifact)) {
      fail(`runtime substrate conflicting duplicate observed artifact role ${artifact.role}`)
    }
    byRole.set(artifact.role, artifact)
  }
  return [...byRole.values()].sort((a, b) => a.role < b.role ? -1 : a.role > b.role ? 1 : 0)
}

function observationFacts(input: RuntimeSubstrateObservationV1Input): Omit<RuntimeSubstrateObservationV1, "observationDigest"> {
  const ownershipState = input.ownershipState
  if (!OWNERSHIP_STATES.has(ownershipState)) fail(`runtime substrate invalid ownershipState ${String(ownershipState)}`)
  const observedAt = timestamp(input.observedAt, "runtime substrate observation observedAt")
  const validUntil = timestamp(input.validUntil, "runtime substrate observation validUntil")
  if (Date.parse(validUntil) <= Date.parse(observedAt)) fail("runtime substrate observation validUntil must be after observedAt")
  const dispatchId = input.dispatchId === undefined ? undefined : nonEmptyString(input.dispatchId, "runtime substrate observation dispatchId")
  if (ownershipState === "dcos_managed" && dispatchId === undefined) {
    fail("runtime substrate dcos_managed ownership requires execution-scoped dispatchId")
  }
  return {
    schemaVersion: RUNTIME_SUBSTRATE_OBSERVATION_VERSION,
    executionId: nonEmptyString(input.executionId, "runtime substrate observation executionId"),
    ...(dispatchId !== undefined ? { dispatchId } : {}),
    runtimeId: nonEmptyString(input.runtimeId, "runtime substrate observation runtimeId"),
    ...(input.providerId !== undefined ? { providerId: nonEmptyString(input.providerId, "runtime substrate observation providerId") } : {}),
    manifestDigest: digest(input.manifestDigest, "runtime substrate observation manifestDigest"),
    substrateInstanceRef: nonEmptyString(input.substrateInstanceRef, "runtime substrate observation substrateInstanceRef"),
    observedArtifacts: normalizeObservedArtifacts(input.observedArtifacts),
    ownershipState,
    ownershipEvidenceRef: nonEmptyString(input.ownershipEvidenceRef, "runtime substrate observation ownershipEvidenceRef"),
    observedAt,
    validUntil,
    trustLevel: "observed",
    finalTruthAuthority: false,
  }
}

export function runtimeSubstrateObservationDigest(input: RuntimeSubstrateObservationV1Input): string {
  return sha256(observationFacts(input))
}

export function createRuntimeSubstrateObservation(input: RuntimeSubstrateObservationV1Input): RuntimeSubstrateObservationV1 {
  const facts = observationFacts(input)
  return { ...facts, observationDigest: sha256(facts) }
}

export function validateRuntimeSubstrateObservation(value: unknown): RuntimeSubstrateObservationV1 {
  const record = recordOf(value, "runtime substrate observation")
  assertKnownKeys(record, OBSERVATION_KEYS, "runtime substrate observation")
  if (record.schemaVersion !== RUNTIME_SUBSTRATE_OBSERVATION_VERSION) fail("runtime substrate observation schemaVersion mismatch")
  if (record.trustLevel !== "observed") fail("runtime substrate observation trustLevel must be observed")
  if (record.finalTruthAuthority !== false) fail("runtime substrate observation finalTruthAuthority must be false")
  const ownershipState = nonEmptyString(record.ownershipState, "runtime substrate observation ownershipState") as RuntimeOwnershipState
  if (!OWNERSHIP_STATES.has(ownershipState)) fail(`runtime substrate invalid ownershipState ${ownershipState}`)
  const input: RuntimeSubstrateObservationV1Input = {
    executionId: nonEmptyString(record.executionId, "runtime substrate observation executionId"),
    ...(record.dispatchId !== undefined ? { dispatchId: nonEmptyString(record.dispatchId, "runtime substrate observation dispatchId") } : {}),
    runtimeId: nonEmptyString(record.runtimeId, "runtime substrate observation runtimeId"),
    ...(record.providerId !== undefined ? { providerId: nonEmptyString(record.providerId, "runtime substrate observation providerId") } : {}),
    manifestDigest: digest(record.manifestDigest, "runtime substrate observation manifestDigest"),
    substrateInstanceRef: nonEmptyString(record.substrateInstanceRef, "runtime substrate observation substrateInstanceRef"),
    observedArtifacts: normalizeObservedArtifacts(record.observedArtifacts),
    ownershipState,
    ownershipEvidenceRef: nonEmptyString(record.ownershipEvidenceRef, "runtime substrate observation ownershipEvidenceRef"),
    observedAt: timestamp(record.observedAt, "runtime substrate observation observedAt"),
    validUntil: timestamp(record.validUntil, "runtime substrate observation validUntil"),
  }
  const candidate = createRuntimeSubstrateObservation(input)
  if (digest(record.observationDigest, "runtime substrate observation observationDigest") !== candidate.observationDigest) {
    fail("runtime substrate observation digest mismatch")
  }
  return candidate
}

function instant(value: string | Date, label: string): number {
  const millis = value instanceof Date ? value.getTime() : Date.parse(value)
  if (Number.isNaN(millis)) fail(`${label} must be a valid timestamp`)
  return millis
}

export function validateRuntimeSubstrateObservationFreshness(
  value: unknown,
  now: string | Date,
): RuntimeSubstrateObservationV1 {
  const observation = validateRuntimeSubstrateObservation(value)
  const nowMillis = instant(now, "runtime substrate freshness now")
  if (Date.parse(observation.observedAt) > nowMillis) fail("runtime substrate observation is future-dated")
  if (Date.parse(observation.validUntil) < nowMillis) fail("runtime substrate observation is stale")
  return observation
}

export function validateRuntimeSubstrateBindingLineage(
  value: unknown,
  expected: RuntimeSubstrateExpectedLineage,
): RuntimeSubstrateBindingV1 {
  const binding = validateRuntimeSubstrateBinding(value)
  const expectedFacts = bindingFacts(expected)
  for (const key of [
    "manifestDigest", "executionId", "dispatchId", "runtimeId", "executionBindingRef", "grantId", "authorityDigest", "leaseId",
  ] as const) {
    if (binding[key] !== expectedFacts[key]) fail(`runtime substrate binding lineage mismatch: ${key}`)
  }
  return binding
}

export function validateRuntimeSubstratePackage(input: {
  manifest: unknown
  binding: unknown
  observation: unknown
  expectedLineage?: RuntimeSubstrateExpectedLineage
  expectedSubstrateInstanceRef?: string
  now?: string | Date
  requireManagedOwnership?: boolean
}): {
  manifest: RuntimeArtifactManifestV1
  binding: RuntimeSubstrateBindingV1
  observation: RuntimeSubstrateObservationV1
} {
  const manifest = validateRuntimeArtifactManifest(input.manifest)
  const binding = input.expectedLineage
    ? validateRuntimeSubstrateBindingLineage(input.binding, input.expectedLineage)
    : validateRuntimeSubstrateBinding(input.binding)
  const observation = input.now === undefined
    ? validateRuntimeSubstrateObservation(input.observation)
    : validateRuntimeSubstrateObservationFreshness(input.observation, input.now)

  if (binding.manifestDigest !== manifest.manifestDigest) fail("runtime substrate package manifest/binding mismatch")
  if (binding.runtimeId !== manifest.runtimeId) fail("runtime substrate package manifest/binding runtime mismatch")
  if (observation.manifestDigest !== manifest.manifestDigest) fail("runtime substrate package manifest/observation mismatch")
  if (observation.executionId !== binding.executionId) fail("runtime substrate package execution mismatch")
  if (observation.dispatchId !== undefined && observation.dispatchId !== binding.dispatchId) fail("runtime substrate package dispatch mismatch")
  if (observation.runtimeId !== binding.runtimeId) fail("runtime substrate package runtime mismatch")
  if (input.expectedSubstrateInstanceRef !== undefined && observation.substrateInstanceRef !== nonEmptyString(input.expectedSubstrateInstanceRef, "runtime substrate expectedSubstrateInstanceRef")) {
    fail("runtime substrate package substrate instance mismatch")
  }
  if (observation.ownershipState === "dcos_managed" && observation.dispatchId !== binding.dispatchId) {
    fail("runtime substrate dcos_managed ownership requires exact execution-scoped lineage")
  }
  if (input.requireManagedOwnership && observation.ownershipState !== "dcos_managed") {
    fail(`runtime substrate managed ownership required, got ${observation.ownershipState}`)
  }

  const expectedByRole = new Map(manifest.artifacts.map((artifact) => [artifact.role, artifact]))
  const observedByRole = new Map(observation.observedArtifacts.map((artifact) => [artifact.role, artifact]))
  if (expectedByRole.size !== observedByRole.size) fail("runtime substrate observed artifact set mismatch")
  for (const [role, expected] of expectedByRole) {
    const observed = observedByRole.get(role)
    if (!observed) fail(`runtime substrate missing observed artifact role ${role}`)
    if (observed.digestAlgorithm !== expected.digestAlgorithm || observed.digest !== expected.digest) {
      fail(`runtime substrate observed artifact digest mismatch: ${role}`)
    }
  }
  for (const role of observedByRole.keys()) {
    if (!expectedByRole.has(role)) fail(`runtime substrate unexpected observed artifact role ${role}`)
  }

  return { manifest, binding, observation }
}
