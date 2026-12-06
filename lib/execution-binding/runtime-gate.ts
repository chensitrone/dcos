/**
 * DCOS-AUTHORITY-EXECUTION-BINDING-PHASE-C-1
 * Runtime projection gate — the adapter-boundary wrapper.
 *
 * Pipeline:
 *   ExecutionAuthorityContext
 *     → buildCapabilityProjection (narrowing-only)
 *     → EMPTY_PROJECTION ⇒ DENY (providerInvocationCount = 0, no invoke)
 *     → invoke(projection) — runtime receives ONLY the projection
 *     → evidence normalized to supporting_runtime_receipt (never execution truth)
 *     → unknown/throw ⇒ outcome_uncertain, autoRetryAllowed = false
 */
import type { ExecutionAuthorityContext } from "@/lib/authority/types"
import {
  buildCapabilityProjection,
  type CapabilityProjection,
  type ProjectionNarrowingInput,
} from "./projection"
import {
  enforceRuntimeEvidenceConstitution,
  enforceRuntimeResultConstitution,
} from "@/lib/constitution/enforcement-wiring"
import type { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"

export type RuntimeInvocationOutcome =
  | { outcome: "succeeded" | "failed"; evidence?: readonly unknown[]; result?: unknown }
  | { outcome: "unknown" }

/**
 * Supporting runtime receipt. trustLevel=observed, finalTruthAuthority=false:
 * it can never become a verified execution truth on its own.
 */
export type RuntimeReceiptEvidence = {
  kind: "supporting_runtime_receipt"
  trustLevel: "observed"
  finalTruthAuthority: false
  summary: string
  rawRef?: string
}

export type RuntimeGateResult =
  | {
      ok: true
      outcome: "succeeded" | "failed"
      executionId: string
      evidence: readonly RuntimeReceiptEvidence[]
      projection: CapabilityProjection
      result?: unknown
    }
  | {
      ok: false
      kind: "denied"
      reasonCode: string
      detail: string
      providerInvocationCount: 0 | 1
      autoRetryAllowed: false
      projection: CapabilityProjection | null
    }
  | {
      ok: false
      kind: "outcome_uncertain"
      detail: string
      providerInvocationCount: 1
      autoRetryAllowed: false
    }

export type ExecuteUnderProjectionInput = {
  context: ExecutionAuthorityContext
  narrowing?: ProjectionNarrowingInput
  reason?: string
  invoke: (projection: CapabilityProjection) => Promise<RuntimeInvocationOutcome>
  constitutionEvidence?: ConstitutionViolationEvidenceStore
}

/**
 * Normalizes runtime evidence into supporting receipts.
 * Any item that claims verified execution truth (finalTruthAuthority === true)
 * FAILS CLOSED — evidence can never be upgraded here.
 */
export function classifyRuntimeEvidence(raw: readonly unknown[]):
  | { ok: true; evidence: RuntimeReceiptEvidence[] }
  | { ok: false; detail: string } {
  const evidence: RuntimeReceiptEvidence[] = []
  for (const item of raw) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>
      if (record.finalTruthAuthority === true) {
        return { ok: false, detail: "runtime evidence 声明 finalTruthAuthority=true;拒绝升级为 execution truth" }
      }
      if (record.trustLevel === "verified" || record.trustLevel === "confirmed") {
        return { ok: false, detail: "runtime evidence 声明 " + String(record.trustLevel) + ";拒绝升级为 execution truth" }
      }
      const summary = typeof record.summary === "string" ? record.summary : JSON.stringify(item)
      const rawRef = typeof record.rawRef === "string" ? record.rawRef : undefined
      evidence.push({ kind: "supporting_runtime_receipt", trustLevel: "observed", finalTruthAuthority: false, summary, ...(rawRef !== undefined ? { rawRef } : {}) })
    } else {
      evidence.push({ kind: "supporting_runtime_receipt", trustLevel: "observed", finalTruthAuthority: false, summary: String(item) })
    }
  }
  return { ok: true, evidence }
}

/**
 * Executes the runtime under an authority projection only.
 * - empty projection / denied capabilities ⇒ provider invocation count = 0
 * - runtime truth-claim evidence ⇒ denied (evidence_truth_escalation)
 * - throw / unknown ⇒ outcome_uncertain, no auto retry
 */
export async function executeUnderProjection(input: ExecuteUnderProjectionInput): Promise<RuntimeGateResult> {
  const projected = buildCapabilityProjection({
    context: input.context,
    narrowing: input.narrowing,
    reason: input.reason,
  })
  if (!projected.ok) {
    return {
      ok: false,
      kind: "denied",
      reasonCode: projected.code,
      detail: projected.detail,
      providerInvocationCount: 0,
      autoRetryAllowed: false,
      projection: null,
    }
  }

  let outcome: RuntimeInvocationOutcome
  try {
    outcome = await input.invoke(projected.projection)
  } catch (error) {
    return {
      ok: false,
      kind: "outcome_uncertain",
      detail: "runtime invoke threw without result: " + String((error as Error).message),
      providerInvocationCount: 1,
      autoRetryAllowed: false,
    }
  }
  if (!outcome || outcome.outcome === "unknown") {
    return {
      ok: false,
      kind: "outcome_uncertain",
      detail: "runtime 未返回终态结果(outcome_uncertain,不自动重试)",
      providerInvocationCount: 1,
      autoRetryAllowed: false,
    }
  }

  const guardContext = {
    actor: "dcos-control-plane:runtime-gate",
    executionId: input.context.executionId,
    runtimeId: input.context.runtimeId,
    store: input.constitutionEvidence,
  }
  const authority = await enforceRuntimeResultConstitution({
    result: outcome.result ?? outcome,
    context: guardContext,
  })
  if (!authority.allowed) {
    return {
      ok: false,
      kind: "denied",
      reasonCode: "constitution_ci_02",
      detail: authority.reason ?? "runtime result attempted to create authority",
      providerInvocationCount: 1,
      autoRetryAllowed: false,
      projection: projected.projection,
    }
  }
  const observation = await enforceRuntimeEvidenceConstitution({
    evidence: outcome.evidence ?? [],
    context: guardContext,
  })
  if (!observation.allowed) {
    return {
      ok: false,
      kind: "denied",
      reasonCode: "evidence_truth_escalation",
      detail: observation.reason ?? "runtime evidence attempted truth escalation",
      providerInvocationCount: 1,
      autoRetryAllowed: false,
      projection: projected.projection,
    }
  }

  const evidence = classifyRuntimeEvidence(outcome.evidence ?? [])
  if (!evidence.ok) {
    return {
      ok: false,
      kind: "denied",
      reasonCode: "evidence_truth_escalation",
      detail: evidence.detail,
      providerInvocationCount: 1,
      autoRetryAllowed: false,
      projection: projected.projection,
    }
  }

  return {
    ok: true,
    outcome: outcome.outcome,
    executionId: input.context.executionId,
    evidence: evidence.evidence,
    projection: projected.projection,
    ...(outcome.result !== undefined ? { result: outcome.result } : {}),
  }
}
