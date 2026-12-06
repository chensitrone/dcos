/**
 * DCOS-CONSTITUTION-DISPATCH-BINDING-1
 * Dispatch → ExecutionConstitutionBinding reference binding.
 *
 * - dispatch record carries ONLY a constitutionBindingRef (no copied
 *   version/digest); the referenced execution constitution binding is the
 *   authority for version+digest.
 * - creation/start boundary validation: ref exists + referenced binding digest
 *   valid → fail closed (provider invocation count = 0).
 * - emits DispatchConstitutionBindingEvidence (deterministic id, append-only,
 *   tamper detection via content digest, finalTruthAuthority=false).
 */
import { createHash } from "node:crypto"
import type { ConstitutionBindingEvidence, DispatchConstitutionBindingEvidence, DispatchConstitutionBindingEvidenceStore, ConstitutionBindingEvidenceStore } from "./binding-evidence"
import { dispatchConstitutionBindingDigest } from "./binding-evidence"
import { constitutionDigestFor } from "./execution-binding"

export type DispatchConstitutionValidationResult =
  | { ok: true; constitutionDigest: string; constitutionVersion: string; registryEvidenceRef?: string }
  | { ok: false; reason: "binding_not_found" | "binding_invalid"; detail: string }

export type DispatchConstitutionValidator = (ref: string) => Promise<DispatchConstitutionValidationResult>

/**
 * Validator: resolves the referenced ExecutionConstitutionBinding evidence.
 * Fails closed on: missing evidence (binding_not_found), corrupt evidence
 * (binding_invalid), and semantic tamper — a digest that does not match the
 * referenced binding's version + invariant profile (binding_invalid).
 */
export function createDispatchConstitutionValidator(input: {
  executionBindingEvidence: ConstitutionBindingEvidenceStore
}): DispatchConstitutionValidator {
  return async (ref) => {
    let evidence: ConstitutionBindingEvidence | null
    try {
      evidence = await input.executionBindingEvidence.load(ref)
    } catch (error) {
      return { ok: false, reason: "binding_invalid", detail: "constitutionBindingRef 证据损坏: " + String((error as Error).message) }
    }
    if (!evidence) return { ok: false, reason: "binding_not_found", detail: "constitutionBindingRef 不存在: " + ref }
    // Semantic integrity: evidence-store schema validation alone does not catch
    // a swapped constitutionVersion/digest — recompute the digest from the
    // referenced binding's version + invariant profile and fail closed on
    // mismatch (tamper).
    const expectedDigest = constitutionDigestFor({
      constitutionVersion: evidence.constitutionVersion,
      invariantProfile: evidence.invariantProfile,
    })
    if (evidence.constitutionDigest !== expectedDigest) {
      return { ok: false, reason: "binding_invalid", detail: "constitutionBindingRef 内容与 constitutionDigest 不一致(tamper): " + ref }
    }
    return {
      ok: true,
      constitutionDigest: evidence.constitutionDigest,
      constitutionVersion: evidence.constitutionVersion,
      ...(evidence.registryEvidenceRef !== undefined ? { registryEvidenceRef: evidence.registryEvidenceRef } : {}),
    }
  }
}

export type EmitDispatchBindingInput = {
  executionId: string
  dispatchId: string
  constitutionBindingRef: string
  constitutionDigest: string
  /** DCOS-DISPATCH-EVIDENCE-HARDENING-1:Registry activation evidence ref from the execution binding. */
  registryEvidenceRef?: string
  store?: DispatchConstitutionBindingEvidenceStore
  now?: Date
}

/** Deterministic evidenceId over the linked facts + timestamp. */
export function dispatchConstitutionBindingEvidenceId(input: {
  executionId: string
  dispatchId: string
  constitutionBindingRef: string
  constitutionDigest: string
  registryEvidenceRef?: string
  at: string
}): string {
  return createHash("sha256").update(JSON.stringify({
    executionId: input.executionId,
    dispatchId: input.dispatchId,
    constitutionBindingRef: input.constitutionBindingRef,
    constitutionDigest: input.constitutionDigest,
    ...(input.registryEvidenceRef !== undefined ? { registryEvidenceRef: input.registryEvidenceRef } : {}),
    at: input.at,
  }), "utf8").digest("hex")
}

export async function emitDispatchConstitutionBindingEvidence(input: EmitDispatchBindingInput): Promise<DispatchConstitutionBindingEvidence> {
  const at = (input.now ?? new Date()).toISOString()
  const evidence: DispatchConstitutionBindingEvidence = {
    version: 1,
    evidenceId: dispatchConstitutionBindingEvidenceId({
      executionId: input.executionId,
      dispatchId: input.dispatchId,
      constitutionBindingRef: input.constitutionBindingRef,
      constitutionDigest: input.constitutionDigest,
      ...(input.registryEvidenceRef !== undefined ? { registryEvidenceRef: input.registryEvidenceRef } : {}),
      at,
    }),
    executionId: input.executionId,
    dispatchId: input.dispatchId,
    constitutionBindingRef: input.constitutionBindingRef,
    constitutionDigest: input.constitutionDigest,
    ...(input.registryEvidenceRef !== undefined ? { registryEvidenceRef: input.registryEvidenceRef } : {}),
    digest: dispatchConstitutionBindingDigest({
      executionId: input.executionId,
      dispatchId: input.dispatchId,
      constitutionBindingRef: input.constitutionBindingRef,
      constitutionDigest: input.constitutionDigest,
      ...(input.registryEvidenceRef !== undefined ? { registryEvidenceRef: input.registryEvidenceRef } : {}),
    }),
    boundAt: at,
    nodeType: "dispatch_constitution_binding",
    finalTruthAuthority: false,
  }
  if (input.store) await input.store.append(evidence)
  return evidence
}

export type DispatchConstitutionChain = {
  executionId: string
  constitutionBindingRef: string
  constitutionVersion: string
  constitutionDigest: string
  boundAt: string
}

/** Lineage query: dispatch record → execution constitution binding → version/digest. */
export async function resolveDispatchConstitutionChain(input: {
  dispatchId: string
  constitutionBindingRef?: string
  executionBindingEvidence: ConstitutionBindingEvidenceStore
}): Promise<{ ok: true; chain: DispatchConstitutionChain } | { ok: false; reason: "ref_missing" | "binding_not_found"; detail: string }> {
  if (!input.constitutionBindingRef) return { ok: false, reason: "ref_missing", detail: "dispatch record 缺少 constitutionBindingRef" }
  const evidence = await input.executionBindingEvidence.load(input.constitutionBindingRef).catch(() => null)
  if (!evidence) return { ok: false, reason: "binding_not_found", detail: "constitutionBindingRef 不存在" }
  return {
    ok: true,
    chain: {
      executionId: evidence.executionId,
      constitutionBindingRef: input.constitutionBindingRef,
      constitutionVersion: evidence.constitutionVersion,
      constitutionDigest: evidence.constitutionDigest,
      boundAt: evidence.boundAt,
    },
  }
}