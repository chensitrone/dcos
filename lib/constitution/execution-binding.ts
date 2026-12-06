/**
 * DCOS-CONSTITUTION-EXECUTION-BINDING-1
 * Binds every execution to the Constitution it was created under.
 *
 * - deterministic constitutionDigest over (version + active invariant profile)
 * - immutable binding fields (strict validator; tamper → fail closed)
 * - append-only constitution_binding evidence (deterministic id,
 *   finalTruthAuthority=false, references executionId + constitutionDigest)
 *
 * This module does NOT modify authority semantics, dispatch lifecycle,
 * runtime adapters, reconciliation, or Board. It only adds the binding
 * contract + evidence; lifecycle-level started-record enforcement is provided
 * as a standalone validator (wiring decision belongs to a follow-up ticket).
 */
import { createHash } from "node:crypto"
import { canonicalStringify } from "@/lib/authority/canonical"
import { isValidTimestamp } from "@/lib/authority/validators"
import {
  constitutionBindingEvidenceDigest,
  constitutionBindingEvidenceId,
  ConstitutionBindingEvidenceStore,
  type ConstitutionBindingEvidence,
} from "./binding-evidence"

export const CONSTITUTION_EXECUTION_BINDING_VERSION = "v1" as const
export const CONSTITUTION_DIGEST_VERSION = "v1" as const

export type ConstitutionExecutionBinding = {
  version: "v1"
  constitutionVersion: string
  constitutionDigest: string
  /** Constitution invariant profile identifiers (e.g. "CI-01".."CI-16"). */
  invariantProfile: string[]
  /** Source Registry evidence; absent only on historical pre-Registry bindings. */
  registryEvidenceRef?: string
  boundAt: string
}

export type BindConstitutionInput = {
  executionId: string
  grantId?: string
  actor: string
  constitutionVersion: string
  constitutionDigest?: string
  invariantProfile: string[]
  registryEvidenceRef?: string
  store?: ConstitutionBindingEvidenceStore
  now?: Date
}

export type BindConstitutionResult =
  | { ok: true; binding: ConstitutionExecutionBinding; evidence: ConstitutionBindingEvidence }
  | { ok: false; code: "MISSING_CONSTITUTION" | "MALFORMED_BINDING"; detail: string }

/** Deterministic digest over (version + active invariant profile). */
export function constitutionDigestFor(input: {
  constitutionVersion: string
  invariantProfile: readonly string[]
}): string {
  return createHash("sha256")
    .update(canonicalStringify({
      digestVersion: CONSTITUTION_DIGEST_VERSION,
      constitutionVersion: input.constitutionVersion,
      invariantProfile: [...input.invariantProfile].sort(),
    }), "utf8")
    .digest("hex")
}

export function validateConstitutionExecutionBinding(value: unknown): { ok: true; binding: ConstitutionExecutionBinding } | { ok: false; code: "MALFORMED_BINDING"; detail: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, code: "MALFORMED_BINDING", detail: "binding 必须是对象" }
  }
  const b = value as Record<string, unknown>
  if (b.version !== "v1") return { ok: false, code: "MALFORMED_BINDING", detail: "binding version 未知" }
  if (typeof b.constitutionVersion !== "string" || !b.constitutionVersion) return { ok: false, code: "MALFORMED_BINDING", detail: "constitutionVersion 缺失" }
  if (typeof b.constitutionDigest !== "string" || !/^[0-9a-f]{64}$/.test(String(b.constitutionDigest))) return { ok: false, code: "MALFORMED_BINDING", detail: "constitutionDigest 非法" }
  if (!Array.isArray(b.invariantProfile) || (b.invariantProfile as unknown[]).some((i) => typeof i !== "string")) {
    return { ok: false, code: "MALFORMED_BINDING", detail: "invariantProfile 必须是字符串数组" }
  }
  if (b.registryEvidenceRef !== undefined && (typeof b.registryEvidenceRef !== "string" || b.registryEvidenceRef.length === 0)) {
    return { ok: false, code: "MALFORMED_BINDING", detail: "registryEvidenceRef 非法" }
  }
  if (typeof b.boundAt !== "string" || !isValidTimestamp(b.boundAt)) return { ok: false, code: "MALFORMED_BINDING", detail: "boundAt 非法" }
  const binding = b as unknown as ConstitutionExecutionBinding
  const expected = constitutionDigestFor({ constitutionVersion: binding.constitutionVersion, invariantProfile: binding.invariantProfile })
  if (binding.constitutionDigest !== expected) return { ok: false, code: "MALFORMED_BINDING", detail: "constitutionDigest 与内容不一致(tamper)" }
  return { ok: true, binding }
}

/** Fail-closed: missing or wrong constitution digest ⇒ DENY. */
export function verifyConstitutionExecutionBinding(input: {
  binding?: ConstitutionExecutionBinding | null
  expectedDigest?: string
}): { ok: true } | { ok: false; code: "MISSING_CONSTITUTION" | "CONSTITUTION_DIGEST_MISMATCH"; detail: string } {
  if (!input.binding) return { ok: false, code: "MISSING_CONSTITUTION", detail: "execution 未绑定 constitution" }
  const validated = validateConstitutionExecutionBinding(input.binding)
  if (!validated.ok) return { ok: false, code: "CONSTITUTION_DIGEST_MISMATCH", detail: validated.detail }
  if (input.expectedDigest !== undefined && validated.binding.constitutionDigest !== input.expectedDigest) {
    return { ok: false, code: "CONSTITUTION_DIGEST_MISMATCH", detail: "constitutionDigest 与期望不一致" }
  }
  return { ok: true }
}

/** Execution creation boundary: bind + evidence. Missing constitution ⇒ DENY. */
export async function bindConstitutionToExecution(input: BindConstitutionInput): Promise<BindConstitutionResult> {
  if (!input.constitutionVersion || input.constitutionVersion.trim() === "") {
    return { ok: false, code: "MISSING_CONSTITUTION", detail: "constitutionVersion 缺失;execution 不得创建" }
  }
  if (!Array.isArray(input.invariantProfile) || input.invariantProfile.length === 0) {
    return { ok: false, code: "MISSING_CONSTITUTION", detail: "invariantProfile 缺失;execution 不得创建" }
  }
  const derivedDigest = constitutionDigestFor({ constitutionVersion: input.constitutionVersion, invariantProfile: input.invariantProfile })
  if (input.constitutionDigest !== undefined && input.constitutionDigest !== derivedDigest) {
    return { ok: false, code: "MALFORMED_BINDING", detail: "Registry constitutionDigest 与 binding 内容不一致" }
  }
  if (input.registryEvidenceRef !== undefined && input.registryEvidenceRef.length === 0) {
    return { ok: false, code: "MALFORMED_BINDING", detail: "registryEvidenceRef 非法" }
  }
  const boundAt = (input.now ?? new Date()).toISOString()
  const binding: ConstitutionExecutionBinding = {
    version: CONSTITUTION_EXECUTION_BINDING_VERSION,
    constitutionVersion: input.constitutionVersion,
    constitutionDigest: input.constitutionDigest ?? derivedDigest,
    invariantProfile: [...input.invariantProfile],
    ...(input.registryEvidenceRef !== undefined ? { registryEvidenceRef: input.registryEvidenceRef } : {}),
    boundAt,
  }
  const facts = {
    executionId: input.executionId,
    ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
    actor: input.actor,
    constitutionVersion: binding.constitutionVersion,
    constitutionDigest: binding.constitutionDigest,
    invariantProfile: binding.invariantProfile,
    ...(binding.registryEvidenceRef !== undefined ? { registryEvidenceRef: binding.registryEvidenceRef } : {}),
    boundAt,
  } satisfies Parameters<typeof constitutionBindingEvidenceDigest>[0]
  const evidence: ConstitutionBindingEvidence = {
    version: 1,
    evidenceId: constitutionBindingEvidenceId(facts),
    executionId: input.executionId,
    ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
    actor: input.actor,
    constitutionVersion: binding.constitutionVersion,
    constitutionDigest: binding.constitutionDigest,
    invariantProfile: binding.invariantProfile,
    ...(binding.registryEvidenceRef !== undefined ? { registryEvidenceRef: binding.registryEvidenceRef } : {}),
    digest: constitutionBindingEvidenceDigest(facts),
    boundAt,
    nodeType: "constitution_binding",
    finalTruthAuthority: false,
  }
  if (input.store) await input.store.append(evidence)
  return { ok: true, binding, evidence }
}

/** Standalone started-record validation (lifecycle wiring is a follow-up decision). */
export function validateStartedRecordConstitutionBinding(input: {
  record: { state: string; constitutionVersion?: string; constitutionDigest?: string }
  expectedDigest?: string
}): { ok: true } | { ok: false; code: "MISSING_CONSTITUTION" | "CONSTITUTION_DIGEST_MISMATCH"; detail: string } {
  if (!input.record.constitutionVersion || !input.record.constitutionDigest) {
    return { ok: false, code: "MISSING_CONSTITUTION", detail: "started record 缺少 constitution binding;fail closed" }
  }
  if (input.expectedDigest !== undefined && input.record.constitutionDigest !== input.expectedDigest) {
    return { ok: false, code: "CONSTITUTION_DIGEST_MISMATCH", detail: "started record constitutionDigest 与期望不一致" }
  }
  return { ok: true }
}
