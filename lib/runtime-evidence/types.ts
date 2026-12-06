export const RUNTIME_EVIDENCE_FACET_VERSION = 1 as const

export const RUNTIME_EVIDENCE_ADAPTER_IDS = [
  "vol",
  "harness",
  "hermes",
  "rakazo",
  "edge",
] as const

export type RuntimeEvidenceAdapterId = (typeof RUNTIME_EVIDENCE_ADAPTER_IDS)[number]

/** Adapter/control-plane supplied metadata used to capture one runtime observation. */
export type RuntimeEvidenceCaptureMetadata = {
  runtimeVersion: string
  sessionRef: string
  adapterId: RuntimeEvidenceAdapterId
  sourceEvidenceRef?: string
  adapterExtension?: unknown
}

export type RuntimeLifecycleState =
  | "invoked"
  | "started"
  | "completed"
  | "failed"
  | "unknown"

/**
 * Runtime-neutral linkage to independently validated substrate evidence.
 * These are observation references only and carry no capability/final-truth
 * semantics.
 */
export type RuntimeSubstrateEvidenceLink = {
  manifestDigest: string
  bindingDigest: string
  observationDigest: string
  substrateInstanceRef: string
}

/**
 * DCOS-EVIDENCE-RUNTIME-FACET-1
 * Runtime-neutral observation boundary.
 *
 * Runtime evidence is observation only: trustLevel is always "observed" and
 * finalTruthAuthority is always false. Reconciliation remains the only source
 * that may confirm execution truth.
 */
export type RuntimeEvidenceFacet = {
  version: 1
  facetId: string
  executionId: string
  dispatchId: string
  runtimeId: string
  runtimeVersion: string
  providerId: string
  sessionRef: string
  lifecycleState: RuntimeLifecycleState
  observedAt: string
  outputRef?: string
  sourceEvidenceRef?: string
  substrateEvidence?: RuntimeSubstrateEvidenceLink
  adapterExtension?: Partial<Record<RuntimeEvidenceAdapterId, unknown>>
  digest: string
  trustLevel: "observed"
  finalTruthAuthority: false
}

export type RuntimeEvidenceFacetInput = Omit<
  RuntimeEvidenceFacet,
  "version" | "facetId" | "digest" | "trustLevel" | "finalTruthAuthority"
>
