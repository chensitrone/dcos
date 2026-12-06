import { VOL_PACKAGE_VERSION, type VolRuntimeEvidence } from "@/lib/runtime-adapter/vol/types"
import { volDigest } from "@/lib/runtime-adapter/vol/canonical"
import type { HarnessExecutionResult } from "@/lib/harness/types"
import { createRuntimeEvidenceFacet, validateRuntimeEvidenceFacet, RuntimeEvidenceFacetError } from "./receipt"
import type { RuntimeEvidenceFacet, RuntimeLifecycleState } from "./types"

function lifecycleStateForVol(evidenceType: VolRuntimeEvidence["evidenceType"]): RuntimeLifecycleState {
  if (evidenceType === "agent_start") return "started"
  if (evidenceType === "agent_complete") return "completed"
  if (evidenceType === "agent_aborted") return "failed"
  if (evidenceType === "submit_ack") return "invoked"
  return "unknown"
}

function validateLegacyVolEvidence(evidence: VolRuntimeEvidence): void {
  const expectedId = volDigest({
    executionId: evidence.executionId,
    evidenceType: evidence.evidenceType,
    nativeEvidenceDigest: evidence.nativeEvidenceDigest,
    observedAt: evidence.observedAt,
  })
  if (evidence.evidenceId !== expectedId) {
    throw new RuntimeEvidenceFacetError("legacy vol runtime evidence deterministic id mismatch")
  }
}

/** Thin migration normalization: legacy Vol evidence becomes a Facet record. */
export function volEvidenceToFacet(
  evidence: VolRuntimeEvidence,
  options: { providerId: string; runtimeVersion?: string } = { providerId: "vol" },
): RuntimeEvidenceFacet {
  validateLegacyVolEvidence(evidence)
  return createRuntimeEvidenceFacet({
    executionId: evidence.executionId,
    dispatchId: evidence.dispatchId,
    runtimeId: evidence.runtimeId,
    runtimeVersion: options.runtimeVersion ?? VOL_PACKAGE_VERSION,
    providerId: options.providerId,
    sessionRef: evidence.volSessionId,
    lifecycleState: lifecycleStateForVol(evidence.evidenceType),
    observedAt: evidence.observedAt,
    sourceEvidenceRef: evidence.evidenceId,
    adapterExtension: {
      vol: {
        evidenceType: evidence.evidenceType,
        nodeId: evidence.nodeId,
        agentId: evidence.agentId,
        volRunId: evidence.volRunId,
        volSessionId: evidence.volSessionId,
        source: evidence.source,
        nativeEvidenceDigest: evidence.nativeEvidenceDigest,
      },
    },
  })
}

export function normalizeRuntimeEvidenceRecord(
  value: RuntimeEvidenceFacet | VolRuntimeEvidence,
  options: { providerId: string },
): RuntimeEvidenceFacet {
  if (value && typeof value === "object" && "facetId" in value) return validateRuntimeEvidenceFacet(value)
  return volEvidenceToFacet(value as VolRuntimeEvidence, options)
}

/**
 * DeepSeek Harness native observation -> runtime-neutral Facet.
 *
 * This adapter is intentionally usable after a lost-result / outcome_uncertain
 * transition: the Harness process/session observation remains supporting
 * evidence, while reconciliation retains exclusive truth authority.
 */
export function harnessResultToFacet(input: {
  dispatchId: string
  providerId: string
  result: HarnessExecutionResult
}): RuntimeEvidenceFacet {
  const binding = input.result.sessionBinding
  if (!binding) throw new RuntimeEvidenceFacetError("harness runtime evidence requires sessionBinding")
  if (!input.result.finishedAt) throw new RuntimeEvidenceFacetError("harness runtime evidence requires finishedAt")
  if (!input.result.rawReference) throw new RuntimeEvidenceFacetError("harness runtime evidence requires rawReference")

  const sessionRef = input.result.session?.sessionId ?? binding.sessionRoot
  if (!sessionRef.trim()) throw new RuntimeEvidenceFacetError("harness runtime evidence requires sessionRef")

  return createRuntimeEvidenceFacet({
    executionId: input.result.executionId,
    dispatchId: input.dispatchId,
    runtimeId: "deepseek-harness",
    runtimeVersion: binding.dshVersion,
    providerId: input.providerId,
    sessionRef,
    lifecycleState: input.result.status === "succeeded"
      ? "completed"
      : input.result.status === "failed"
        ? "failed"
        : "unknown",
    observedAt: input.result.finishedAt,
    sourceEvidenceRef: input.result.rawReference,
    adapterExtension: {
      harness: {
        profile: "headless",
        sessionRoot: binding.sessionRoot,
        sessionStatus: input.result.session?.status ?? "unavailable",
        artifactCount: input.result.session?.artifactCount ?? 0,
      },
    },
  })
}
