export const RUNTIME_ARTIFACT_MANIFEST_VERSION = 1 as const
export const RUNTIME_SUBSTRATE_BINDING_VERSION = 1 as const
export const RUNTIME_SUBSTRATE_OBSERVATION_VERSION = 1 as const

export const RUNTIME_ARTIFACT_TYPES = [
  "oci_image",
  "executable_binary",
  "runnable_bundle",
  "package_artifact",
  "model_blob",
  "source_inventory",
] as const

/**
 * Artifact classes that can carry the immutable identity of the runtime target
 * itself. `source_inventory` is provenance/supporting evidence only: source or
 * Git identity must never substitute for the bytes/blob actually used at run
 * time.
 */
export const RUNTIME_EXECUTION_ARTIFACT_TYPES = [
  "oci_image",
  "executable_binary",
  "runnable_bundle",
  "package_artifact",
  "model_blob",
] as const

export type RuntimeArtifactType = (typeof RUNTIME_ARTIFACT_TYPES)[number]
export type RuntimeExecutionArtifactType = (typeof RUNTIME_EXECUTION_ARTIFACT_TYPES)[number]
export type RuntimeOwnershipState = "dcos_managed" | "foreign" | "unknown"

export type RuntimeArtifactIdentityV1 = {
  role: string
  artifactType: RuntimeArtifactType
  digestAlgorithm: "sha256"
  digest: string
  immutableRef?: string
  provenanceRefs: string[]
}

export type RuntimeArtifactManifestV1 = {
  schemaVersion: 1
  runtimeId: string
  runtimeKind: string
  adapterId?: string
  artifacts: RuntimeArtifactIdentityV1[]
  protocolVersion?: string
  adapterVersion?: string
  manifestDigest: string
}

export type RuntimeArtifactManifestV1Input = Omit<
  RuntimeArtifactManifestV1,
  "schemaVersion" | "manifestDigest"
>

export type RuntimeSubstrateBindingV1 = {
  schemaVersion: 1
  manifestDigest: string
  executionId: string
  dispatchId: string
  runtimeId: string
  executionBindingRef: string
  grantId: string
  authorityDigest: string
  leaseId?: string
  bindingDigest: string
}

export type RuntimeSubstrateBindingV1Input = Omit<
  RuntimeSubstrateBindingV1,
  "schemaVersion" | "bindingDigest"
>

export type RuntimeObservedArtifactV1 = {
  role: string
  digestAlgorithm: "sha256"
  digest: string
  sourceEvidenceRef: string
}

export type RuntimeSubstrateObservationV1 = {
  schemaVersion: 1
  executionId: string
  dispatchId?: string
  runtimeId: string
  providerId?: string
  manifestDigest: string
  substrateInstanceRef: string
  observedArtifacts: RuntimeObservedArtifactV1[]
  ownershipState: RuntimeOwnershipState
  ownershipEvidenceRef: string
  observedAt: string
  validUntil: string
  observationDigest: string
  trustLevel: "observed"
  finalTruthAuthority: false
}

export type RuntimeSubstrateObservationV1Input = Omit<
  RuntimeSubstrateObservationV1,
  "schemaVersion" | "observationDigest" | "trustLevel" | "finalTruthAuthority"
>

export type RuntimeSubstrateExpectedLineage = {
  manifestDigest: string
  executionId: string
  dispatchId: string
  runtimeId: string
  executionBindingRef: string
  grantId: string
  authorityDigest: string
  leaseId?: string
}
