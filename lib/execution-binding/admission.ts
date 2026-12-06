/**
 * DCOS-AUTHORITY-EXECUTION-BINDING-PHASE-A-1
 * Authority admission evaluation (foundation layer).
 *
 * Pure decision over a derived ExecutionAuthorityContext:
 *   context structural guard → expiry → capability non-empty →
 *   Lease coordination (injected, read-only) → provider binding exists → ALLOW.
 *
 * Lease is consulted ONLY as a coordination check (ownership/concurrency).
 * This module does NOT import workspace-lease authority semantics.
 */
import type { ExecutionAuthorityContext } from "@/lib/authority/types"
import type {
  AuthorityDecisionEvidenceStore,
} from "./evidence"
import type { AuthorityDecisionEvidence, ExecutionBindingIdentity, GrantAdmissionDecision, LeaseCoordinationCheck } from "./types"
import type { DeriveContextInput, DeriveContextResult } from "./context"
import { deriveCurrentExecutionAuthorityContext } from "./context"
import { enforceAuthorityAdmissionConstitution } from "@/lib/constitution/enforcement-wiring"
import type { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"

export type GrantAdmissionInput = {
  context: ExecutionAuthorityContext
  now?: Date
  bindingExists: boolean
  leaseCoordination?: LeaseCoordinationCheck
}

function deny(code: Extract<GrantAdmissionDecision, { outcome: "DENIED" }>["code"], detail: string): GrantAdmissionDecision {
  return { outcome: "DENIED", code, detail }
}

/**
 * Deterministic admission decision over an already-derived context.
 * Empty/malformed inputs fail closed; no request can become AUTHORIZED by omission.
 */
export async function evaluateGrantAdmission(input: GrantAdmissionInput): Promise<GrantAdmissionDecision> {
  const context = input.context
  if (!context || typeof context !== "object" || context.version !== 1) {
    return deny("EMPTY_REQUEST", "ExecutionAuthorityContext 缺失或 version 非法")
  }
  if (typeof context.grantId !== "string" || context.grantId.length === 0 ||
      typeof context.authorityDigest !== "string" || context.authorityDigest.length === 0 ||
      typeof context.executionId !== "string" || context.executionId.length === 0) {
    return deny("EMPTY_REQUEST", "context 缺少 grantId/authorityDigest/executionId")
  }
  const now = input.now ?? new Date()
  if (!Number.isFinite(now.getTime())) return deny("INVALID_NOW", "authorization time 无法解析")

  const expiresAtMs = Date.parse(context.expiresAt)
  if (!Number.isFinite(expiresAtMs)) return deny("GRANT_TAMPERED", "context.expiresAt 无法解析")
  if (expiresAtMs <= now.getTime()) return deny("GRANT_EXPIRED", "authority grant 已过期")

  if (!Array.isArray(context.effectiveCapabilities) || context.effectiveCapabilities.length === 0) {
    return deny("NO_CAPABILITY", "context 无 effective capability(NONE 不得进入执行边界)")
  }

  if (input.leaseCoordination) {
    const lease = await input.leaseCoordination()
    if (!lease.ok) {
      return deny("LEASE_COORDINATION_DENIED", "workspace lease coordination 拒绝: " + lease.detail)
    }
  }

  if (input.bindingExists !== true) {
    return deny("PROVIDER_BINDING_REQUIRED", "governed execution 需要 provider binding")
  }

  return {
    outcome: "AUTHORIZED",
    grantId: context.grantId,
    authorityDigest: context.authorityDigest,
    context,
  }
}

export type CheckGrantAdmissionInput = DeriveContextInput & {
  bindingExists: boolean
  leaseCoordination?: LeaseCoordinationCheck
  evidence?: AuthorityDecisionEvidenceStore
  /** DCOS-CONSTITUTION-GUARD-WIRING-1:constitution violation evidence store (CI-01). */
  constitutionEvidence?: ConstitutionViolationEvidenceStore
  constitutionActor?: string
  now?: Date
}

export type CheckAuthorityBindingPreflightInput = DeriveContextInput & {
  constitutionEvidence?: ConstitutionViolationEvidenceStore
  constitutionActor?: string
}

/**
 * Durable grant + CI-01 preflight for the execution creation boundary.
 * It does not consult provider/lease policy and creates no execution state.
 */
export async function checkAuthorityBindingPreflight(
  input: CheckAuthorityBindingPreflightInput,
): Promise<DeriveContextResult> {
  const derived = await deriveCurrentExecutionAuthorityContext(input)
  await enforceAuthorityAdmissionConstitution({
    grantId: input.grantId,
    authorityDigest: derived.ok ? derived.context.authorityDigest : "",
    bindingValid: derived.ok,
    context: {
      actor: input.constitutionActor ?? "dcos-control-plane:admission",
      executionId: input.executionId,
      runtimeId: input.runtimeId,
      store: input.constitutionEvidence,
      now: input.now,
    },
  })
  return derived
}

/**
 * End-to-end Phase-A admission: durable reload + re-validation → context →
 * decision → (optional) decision evidence. Never returns success before every
 * authority check passes.
 */
export async function checkGrantAdmission(input: CheckGrantAdmissionInput): Promise<GrantAdmissionDecision> {
  const derived = await checkAuthorityBindingPreflight(input)
  if (!derived.ok) {
    const decision: GrantAdmissionDecision = { outcome: "DENIED", code: derived.code, detail: derived.detail }
    if (input.evidence) {
      await input.evidence.append(evidenceFromDecision(decision, input.executionId, input.grantId, input.expectedIdentity, input.now))
    }
    return decision
  }
  const decision = await evaluateGrantAdmission({
    context: derived.context,
    now: input.now,
    bindingExists: input.bindingExists,
    leaseCoordination: input.leaseCoordination,
  })
  if (input.evidence) {
    await input.evidence.append(evidenceFromDecision(decision, input.executionId, input.grantId, input.expectedIdentity, input.now))
  }
  return decision
}

function evidenceFromDecision(
  decision: GrantAdmissionDecision,
  executionId: string,
  requestedGrantId: string,
  expectedIdentity: ExecutionBindingIdentity,
  now?: Date,
): Omit<AuthorityDecisionEvidence, "evidenceId"> {
  const context = decision.outcome === "AUTHORIZED" ? decision.context : null
  const at = (now ?? new Date()).toISOString()
  return {
    version: 1,
    outcome: decision.outcome,
    ...(decision.outcome === "DENIED" ? { code: decision.code, detail: decision.detail } : {}),
    grantId: decision.outcome === "AUTHORIZED" ? decision.grantId : requestedGrantId,
    authorityDigest: decision.outcome === "AUTHORIZED" ? decision.authorityDigest : context?.authorityDigest ?? "",
    executionId,
    principalId: context?.principalId ?? expectedIdentity.principalId,
    actorId: context?.actorId ?? expectedIdentity.actorId,
    repositoryId: context?.repository.repositoryId ?? expectedIdentity.repositoryId,
    worktreeId: context?.worktree.worktreeId ?? expectedIdentity.worktreeId,
    at,
  }
}
