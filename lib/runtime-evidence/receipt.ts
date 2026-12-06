import { createHash } from "node:crypto"
import { canonicalStringify } from "@/lib/authority/canonical"
import {
  RUNTIME_EVIDENCE_ADAPTER_IDS,
  RUNTIME_EVIDENCE_FACET_VERSION,
  type RuntimeEvidenceFacet,
  type RuntimeEvidenceFacetInput,
  type RuntimeLifecycleState,
  type RuntimeSubstrateEvidenceLink,
} from "./types"

const ROOT_KEYS = new Set([
  "version",
  "facetId",
  "executionId",
  "dispatchId",
  "runtimeId",
  "runtimeVersion",
  "providerId",
  "sessionRef",
  "lifecycleState",
  "observedAt",
  "outputRef",
  "sourceEvidenceRef",
  "substrateEvidence",
  "adapterExtension",
  "digest",
  "trustLevel",
  "finalTruthAuthority",
])

const LIFECYCLE_STATES = new Set<RuntimeLifecycleState>([
  "invoked",
  "started",
  "completed",
  "failed",
  "unknown",
])

const ADAPTER_IDS = new Set<string>(RUNTIME_EVIDENCE_ADAPTER_IDS)
const FORBIDDEN_EXTENSION_KEY = /(truth|verified|final|authority)/i
const HEX_64 = /^[a-f0-9]{64}$/
const SUBSTRATE_EVIDENCE_KEYS = new Set([
  "manifestDigest",
  "bindingDigest",
  "observationDigest",
  "substrateInstanceRef",
])

export class RuntimeEvidenceFacetError extends Error {
  constructor(message: string, readonly code = "runtime-evidence-invalid") {
    super(message)
    this.name = "RuntimeEvidenceFacetError"
  }
}

function fail(message: string): never {
  throw new RuntimeEvidenceFacetError(message)
}

function requireString(value: unknown, key: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`runtime evidence ${key} must be a non-empty string`)
  return value
}

function requireDigest(value: unknown, key: string): string {
  const result = requireString(value, key).toLowerCase()
  if (!HEX_64.test(result)) fail(`runtime evidence ${key} must be a SHA-256 hex digest`)
  return result
}

function validateSubstrateEvidence(value: unknown): RuntimeSubstrateEvidenceLink | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("runtime evidence substrateEvidence must be an object")
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!SUBSTRATE_EVIDENCE_KEYS.has(key)) fail(`runtime evidence substrateEvidence unknown field ${key}`)
  }
  return {
    manifestDigest: requireDigest(record.manifestDigest, "substrateEvidence.manifestDigest"),
    bindingDigest: requireDigest(record.bindingDigest, "substrateEvidence.bindingDigest"),
    observationDigest: requireDigest(record.observationDigest, "substrateEvidence.observationDigest"),
    substrateInstanceRef: requireString(record.substrateInstanceRef, "substrateEvidence.substrateInstanceRef"),
  }
}

function validateAdapterExtension(value: unknown): RuntimeEvidenceFacet["adapterExtension"] {
  if (value === undefined) return undefined
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("runtime evidence adapterExtension must be an object")
  const extension = value as Record<string, unknown>
  for (const adapterId of Object.keys(extension)) {
    if (!ADAPTER_IDS.has(adapterId)) fail(`runtime evidence unknown adapterExtension namespace ${adapterId}`)
    scanExtensionValue(extension[adapterId], `adapterExtension.${adapterId}`)
  }
  return extension as RuntimeEvidenceFacet["adapterExtension"]
}

function scanExtensionValue(value: unknown, path: string): void {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanExtensionValue(item, `${path}[${index}]`))
    return
  }
  if (typeof value !== "object") fail(`runtime evidence ${path} contains unsupported value type`)
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_EXTENSION_KEY.test(key)) {
      fail(`runtime evidence ${path}.${key} carries forbidden truth/verified/final/authority semantics`)
    }
    scanExtensionValue(nested, `${path}.${key}`)
  }
}

function canonicalFacts(input: RuntimeEvidenceFacetInput): Record<string, unknown> {
  return {
    version: RUNTIME_EVIDENCE_FACET_VERSION,
    executionId: input.executionId,
    dispatchId: input.dispatchId,
    runtimeId: input.runtimeId,
    runtimeVersion: input.runtimeVersion,
    providerId: input.providerId,
    sessionRef: input.sessionRef,
    lifecycleState: input.lifecycleState,
    observedAt: input.observedAt,
    ...(input.outputRef !== undefined ? { outputRef: input.outputRef } : {}),
    ...(input.sourceEvidenceRef !== undefined ? { sourceEvidenceRef: input.sourceEvidenceRef } : {}),
    ...(input.substrateEvidence !== undefined ? { substrateEvidence: input.substrateEvidence } : {}),
    ...(input.adapterExtension !== undefined ? { adapterExtension: input.adapterExtension } : {}),
    trustLevel: "observed",
    finalTruthAuthority: false,
  }
}

export function runtimeEvidenceFacetDigest(input: RuntimeEvidenceFacetInput): string {
  return createHash("sha256").update(canonicalStringify(canonicalFacts(input)), "utf8").digest("hex")
}

export function runtimeEvidenceFacetId(input: RuntimeEvidenceFacetInput): string {
  const digest = runtimeEvidenceFacetDigest(input)
  return createHash("sha256").update(`runtime-evidence-facet-v1|${digest}`, "utf8").digest("hex")
}

export function createRuntimeEvidenceFacet(input: RuntimeEvidenceFacetInput): RuntimeEvidenceFacet {
  const candidate: RuntimeEvidenceFacet = {
    version: RUNTIME_EVIDENCE_FACET_VERSION,
    facetId: runtimeEvidenceFacetId(input),
    ...input,
    digest: runtimeEvidenceFacetDigest(input),
    trustLevel: "observed",
    finalTruthAuthority: false,
  }
  return validateRuntimeEvidenceFacet(candidate)
}

/** Strict validation used both at capture and durable read boundaries. */
export function validateRuntimeEvidenceFacet(value: unknown): RuntimeEvidenceFacet {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("runtime evidence facet must be an object")
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) if (!ROOT_KEYS.has(key)) fail(`runtime evidence unknown field ${key}`)
  if (record.version !== RUNTIME_EVIDENCE_FACET_VERSION) fail("runtime evidence version mismatch")

  const executionId = requireString(record.executionId, "executionId")
  const dispatchId = requireString(record.dispatchId, "dispatchId")
  const runtimeId = requireString(record.runtimeId, "runtimeId")
  const runtimeVersion = requireString(record.runtimeVersion, "runtimeVersion")
  const providerId = requireString(record.providerId, "providerId")
  const sessionRef = requireString(record.sessionRef, "sessionRef")
  const observedAt = requireString(record.observedAt, "observedAt")
  if (Number.isNaN(Date.parse(observedAt))) fail("runtime evidence observedAt must be a valid ISO timestamp")

  const lifecycleState = record.lifecycleState as RuntimeLifecycleState
  if (!LIFECYCLE_STATES.has(lifecycleState)) fail(`runtime evidence lifecycleState invalid: ${String(record.lifecycleState)}`)
  if (record.trustLevel !== "observed") fail("runtime evidence trustLevel must be observed")
  if (record.finalTruthAuthority !== false) fail("runtime evidence finalTruthAuthority must be false")

  const outputRef = record.outputRef === undefined ? undefined : requireString(record.outputRef, "outputRef")
  const sourceEvidenceRef = record.sourceEvidenceRef === undefined ? undefined : requireString(record.sourceEvidenceRef, "sourceEvidenceRef")
  const substrateEvidence = validateSubstrateEvidence(record.substrateEvidence)
  const adapterExtension = validateAdapterExtension(record.adapterExtension)

  const input: RuntimeEvidenceFacetInput = {
    executionId,
    dispatchId,
    runtimeId,
    runtimeVersion,
    providerId,
    sessionRef,
    lifecycleState,
    observedAt,
    ...(outputRef !== undefined ? { outputRef } : {}),
    ...(sourceEvidenceRef !== undefined ? { sourceEvidenceRef } : {}),
    ...(substrateEvidence !== undefined ? { substrateEvidence } : {}),
    ...(adapterExtension !== undefined ? { adapterExtension } : {}),
  }

  const digest = requireString(record.digest, "digest")
  const facetId = requireString(record.facetId, "facetId")
  if (!HEX_64.test(digest) || digest !== runtimeEvidenceFacetDigest(input)) fail("runtime evidence digest mismatch")
  if (!HEX_64.test(facetId) || facetId !== runtimeEvidenceFacetId(input)) fail("runtime evidence facetId mismatch")

  return {
    version: RUNTIME_EVIDENCE_FACET_VERSION,
    facetId,
    ...input,
    digest,
    trustLevel: "observed",
    finalTruthAuthority: false,
  }
}
