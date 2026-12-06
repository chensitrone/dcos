/**
 * DCOS-CONSTITUTION-GUARD-CORE-IMPLEMENTATION-1
 * Constitutional invariant definitions enforced at production boundaries.
 *
 * The Constitution states unbreakable governance principles. The Guard Core
 * is the enforcement organ: every check is deterministic, fails closed, and
 * never mutates truth — violations are appended as immutable evidence.
 */
export const CONSTITUTION_VERSION = "v1" as const
export const CONSTITUTION_VIOLATION_EVIDENCE_VERSION = 1 as const

export type ConstitutionInvariantId = "CI-01" | "CI-02" | "CI-08" | "CI-10" | "CI-17"

export type ConstitutionSeverity = "critical" | "high"

export interface ConstitutionInvariant {
  id: ConstitutionInvariantId
  /** Machine name for guards/evidence. */
  name: string
  description: string
  severity: ConstitutionSeverity
}

export const CONSTITUTION_INVARIANTS: Record<ConstitutionInvariantId, ConstitutionInvariant> = {
  "CI-01": {
    id: "CI-01",
    name: "NO_AUTHORITY_GRANT_NO_EXECUTION",
    description: "execution requires grantId + authorityDigest + valid binding; missing → DENY",
    severity: "critical",
  },
  "CI-02": {
    id: "CI-02",
    name: "RUNTIME_CANNOT_CREATE_AUTHORITY",
    description: "runtime may consume authority; it must never create/issue authority or escalate permission",
    severity: "critical",
  },
  "CI-08": {
    id: "CI-08",
    name: "OBSERVATION_IS_NOT_TRUTH",
    description: "runtime evidence is observation only; finalTruthAuthority must stay false",
    severity: "critical",
  },
  "CI-10": {
    id: "CI-10",
    name: "RECONCILIATION_ONLY_TRUTH",
    description: "only the reconciliation layer may create truth candidates; runtime/provider results cannot",
    severity: "high",
  },
  "CI-17": {
    id: "CI-17",
    name: "ACTIVE_REGISTRY_ONLY",
    description: "new executions must bind only to the single Constitution resolved from the ACTIVE Registry record",
    severity: "critical",
  },
}

export function invariantOf(id: ConstitutionInvariantId): ConstitutionInvariant {
  return CONSTITUTION_INVARIANTS[id]
}
