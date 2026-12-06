/**
 * DCOS-CONSTITUTION-GUARD-CORE-IMPLEMENTATION-1
 * Constitution Guard Core (CI-01 / CI-02 / CI-08 / CI-10).
 *
 * Contract:
 * - deterministic, fail closed
 * - never mutates truth; violations are appended as immutable evidence
 * - guards only ADD a boundary — they do not redesign authority, dispatch,
 *   reconciliation, or runtime semantics
 */
import {
  createConstitutionViolationEvidence,
  type ConstitutionViolationEvidence,
  type ConstitutionViolationEvidenceStore,
} from "./evidence"
import type { ConstitutionInvariantId } from "./types"

export interface ConstitutionGuardResult {
  allowed: boolean
  invariantId: ConstitutionInvariantId
  reason?: string
  evidenceId?: string
}

export interface ConstitutionGuardContext {
  actor: string
  executionId?: string
  runtimeId?: string
  store?: ConstitutionViolationEvidenceStore
  now?: Date
}

/** Deterministic guard base: records a violation and returns the DENY result. */
export async function constitutionDeny(
  invariantId: ConstitutionInvariantId,
  reason: string,
  context: ConstitutionGuardContext,
): Promise<ConstitutionGuardResult> {
  // invalid/ambiguous timestamps must not crash the guard (fail closed, record with server time)
  const now = context.now && Number.isFinite(context.now.getTime()) ? context.now : new Date()
  const at = now.toISOString()
  const evidence: ConstitutionViolationEvidence = createConstitutionViolationEvidence({
    invariantId,
    ...(context.executionId !== undefined ? { executionId: context.executionId } : {}),
    ...(context.runtimeId !== undefined ? { runtimeId: context.runtimeId } : {}),
    actor: context.actor,
    reason,
    at,
  })
  if (context.store) await context.store.append(evidence)
  return { allowed: false, invariantId, reason, evidenceId: evidence.evidenceId }
}

// ---------------------------------------------------------------------------
// CI-01 — NO_AUTHORITY_GRANT_NO_EXECUTION
// ---------------------------------------------------------------------------

export async function guardNoExecutionWithoutAuthority(input: {
  grantId?: string
  authorityDigest?: string
  /** Dispatch-level binding validity (e.g. validator result). */
  bindingValid: boolean
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  const hasGrant = typeof input.grantId === "string" && input.grantId.length > 0
  const hasDigest = typeof input.authorityDigest === "string" && input.authorityDigest.length > 0
  if (!hasGrant || !hasDigest || input.bindingValid !== true) {
    return constitutionDeny(
      "CI-01",
      "execution 缺少 grantId/authorityDigest 或 binding 无效(NO_AUTHORITY_GRANT_NO_EXECUTION)",
      input.context,
    )
  }
  return { allowed: true, invariantId: "CI-01" }
}

// ---------------------------------------------------------------------------
// CI-02 — RUNTIME_CANNOT_CREATE_AUTHORITY
// ---------------------------------------------------------------------------

/** Keys that, if present in a runtime result payload, indicate authority creation. */
const RUNTIME_AUTHORITY_KEYS = ["grant", "authorityGrant", "authority", "permission", "escalation", "grantId", "authorityDigest"] as const

function hasAuthorityShape(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  for (const key of RUNTIME_AUTHORITY_KEYS) {
    if (key in record) {
      const v = record[key]
      if (v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v as Record<string, unknown>).length > 0) {
        return true
      }
    }
  }
  return false
}

export async function guardRuntimeCannotCreateAuthority(input: {
  /** Runtime result/payload that must NOT create authority. */
  result: unknown
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  if (hasAuthorityShape(input.result)) {
    return constitutionDeny(
      "CI-02",
      "runtime 输出包含 authority/grant/permission 结构(RUNTIME_CANNOT_CREATE_AUTHORITY)",
      input.context,
    )
  }
  return { allowed: true, invariantId: "CI-02" }
}

// ---------------------------------------------------------------------------
// CI-08 — OBSERVATION_IS_NOT_TRUTH
// ---------------------------------------------------------------------------

function evidenceClaimsTruth(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false
  const record = item as Record<string, unknown>
  if (record.finalTruthAuthority === true) return true
  if (record.trustLevel === "verified" || record.trustLevel === "confirmed") return true
  if (record.evidenceType === "verified_dispatch_receipt" || record.type === "verified_dispatch_receipt") return true
  return false
}

export async function guardObservationNotTruth(input: {
  /** Single evidence item or array of items produced by runtime/provider. */
  evidence: unknown
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  const items = Array.isArray(input.evidence) ? input.evidence : [input.evidence]
  if (items.some(evidenceClaimsTruth)) {
    return constitutionDeny(
      "CI-08",
      "runtime evidence 声明 finalTruthAuthority/verified truth(OBSERVATION_IS_NOT_TRUTH)",
      input.context,
    )
  }
  return { allowed: true, invariantId: "CI-08" }
}

// ---------------------------------------------------------------------------
// CI-10 — RECONCILIATION_ONLY_TRUTH
// ---------------------------------------------------------------------------

const RECONCILIATION_TRUTH_VERDICTS = new Set(["confirmed_succeeded", "confirmed_failed"])

export async function guardReconciliationOnlyTruth(input: {
  /** Where the truth claim originates. */
  source: "runtime" | "provider" | "reconciliation"
  verdict?: string
  /** Evidence references supporting the truth candidate (required for reconciliation). */
  evidenceRefs: string[]
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  const fromReconciliation = input.source === "reconciliation"
  const hasVerdict = typeof input.verdict === "string" && RECONCILIATION_TRUTH_VERDICTS.has(input.verdict)
  const hasEvidence = Array.isArray(input.evidenceRefs) && input.evidenceRefs.length > 0
  if (!fromReconciliation || !hasVerdict || !hasEvidence) {
    return constitutionDeny(
      "CI-10",
      "truth 候选只能由 reconciliation(confirmed verdict + evidence)创建(RECONCILIATION_ONLY_TRUTH)",
      input.context,
    )
  }
  return { allowed: true, invariantId: "CI-10" }
}

// ---------------------------------------------------------------------------
// CI-17 — ACTIVE_REGISTRY_ONLY
// ---------------------------------------------------------------------------

export async function guardActiveRegistryOnly(input: {
  /** Opaque caller field; it is compared only and never used as authority. */
  requestedConstitutionVersion?: unknown
  /** Opaque caller field; it is compared only and never used as authority. */
  requestedInvariantProfile?: unknown
  activeConstitutionVersion?: string
  activeInvariantProfile?: readonly string[]
  resolutionFailureCode?: string
  context: ConstitutionGuardContext
}): Promise<ConstitutionGuardResult> {
  if (!input.activeConstitutionVersion) {
    return constitutionDeny(
      "CI-17",
      `${input.resolutionFailureCode ?? "NO_ACTIVE_CONSTITUTION"}: Registry 未解析出唯一 ACTIVE Constitution(ACTIVE_REGISTRY_ONLY)`,
      input.context,
    )
  }
  const versionConflict = input.requestedConstitutionVersion !== undefined
    && input.requestedConstitutionVersion !== input.activeConstitutionVersion
  const requestedProfile = Array.isArray(input.requestedInvariantProfile)
    && input.requestedInvariantProfile.every((item) => typeof item === "string")
    ? [...input.requestedInvariantProfile].sort()
    : null
  const activeProfile = input.activeInvariantProfile === undefined
    ? undefined
    : [...input.activeInvariantProfile].sort()
  const profileConflict = input.requestedInvariantProfile !== undefined
    && (
      requestedProfile === null
      || activeProfile === undefined
      || requestedProfile.length !== activeProfile.length
      || requestedProfile.some((item, index) => item !== activeProfile[index])
    )
  if (versionConflict || profileConflict) {
    return constitutionDeny(
      "CI-17",
      "CONSTITUTION_BINDING_CONFLICT: caller 指定 Constitution 与 ACTIVE Registry 不一致(ACTIVE_REGISTRY_ONLY)",
      input.context,
    )
  }
  return { allowed: true, invariantId: "CI-17" }
}
