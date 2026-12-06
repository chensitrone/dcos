/**
 * DCOS-AUTHORITY-EXECUTION-PRODUCTION-WIRING-ADMISSION-1 (C2)
 * Production admission wiring: /api/executions admission switches from
 * Lease-v2 authority semantics to Authority Grant admission.
 *
 * Chain (server-side only):
 *   grantId (authority credential)
 *     → ProductionIdentityResolvers (principal/actor/repository/worktree)
 *     → Lease coordination check (ownership ONLY — never capability authority)
 *     → checkGrantAdmission (durable reload + lifecycle + digest + expiry +
 *       identity binding + capability + provider binding)
 *     → AuthorityDecisionEvidenceStore (decision evidence)
 *
 * body.actorId is NOT an input anywhere; the agent actorId is the
 * server-selected officialId supplied by the caller of this helper.
 */
import type { WorkspaceLease } from "@/lib/workspace-lease/types"
import type { CallerIdentityClaim } from "@/lib/authority/types"
import type { TrustedAuthorityIdentityResolver } from "@/lib/authority/issuance-types"
import { checkGrantAdmission } from "./admission"
import type { GrantStoreLike } from "./context"
import type { AuthorityDecisionEvidenceStore } from "./evidence"
import type { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"
import { IdentityResolutionError } from "./resolvers"
import type { ExecutionBindingIdentity, GrantAdmissionDecision, LeaseCoordinationCheck } from "./types"

export type ResolvedExecutionAuthority = {
  expectedIdentity: ExecutionBindingIdentity
  principal: { principalId: string; actorId: string }
  repository: { repositoryId: string; repositoryPath: string }
  worktree: { worktreeId: string; worktreePath: string; baseCommit: string }
}

export type ExecutionAdmissionWiringInput = {
  /** Durable authority grant store. */
  store: GrantStoreLike
  /** Server-side identity resolvers (ProductionIdentityResolvers in production). */
  resolvers: Pick<TrustedAuthorityIdentityResolver, "resolvePrincipal" | "resolveRepository" | "resolveWorktree">
  /** Read-only lease record lookup (coordination identity). */
  readLease: (leaseId: string) => Promise<WorkspaceLease | null>
  /** Authority credential. */
  grantId: string
  /** Coordination identity (lease). Required for governed executions. */
  leaseId?: string
  executionId: string
  runtimeId: string
  taskId: string
  /** Provider/model binding already exists (governed). */
  bindingExists: boolean
  /** Server-truth repository path claim (validated against resolver config). */
  repositoryPathClaim?: string
  /** Optional worktree claim; defaults to the repository root (single worktree). */
  worktreePathClaim?: string
  /** Pre-resolved identity (avoids resolving twice for admission + dispatch). */
  resolvedIdentity?: ResolvedExecutionAuthority
  evidence?: AuthorityDecisionEvidenceStore
  constitutionEvidence?: ConstitutionViolationEvidenceStore
  now?: Date
}

function denied(code: Extract<GrantAdmissionDecision, { outcome: "DENIED" }>["code"], detail: string): GrantAdmissionDecision {
  return { outcome: "DENIED", code, detail }
}

/**
 * Lease coordination gate — ownership/concurrency ONLY. It never produces
 * capability authority; it only requires the lease to exist, be active, and
 * bind the same actor/ticket/repository as the authority grant.
 */
export function buildLeaseCoordinationCheck(input: {
  readLease: (leaseId: string) => Promise<WorkspaceLease | null>
  leaseId?: string
  actorId: string
  taskId: string
  repositoryId: string
}): LeaseCoordinationCheck {
  return async () => {
    if (!input.leaseId || input.leaseId.trim() === "") {
      return { ok: false, code: "LEASE_MISSING", detail: "workspaceLeaseId 是必填项(协调身份)" }
    }
    const lease = await input.readLease(input.leaseId)
    if (!lease) return { ok: false, code: "LEASE_NOT_FOUND", detail: "lease 不存在: " + input.leaseId }
    if (lease.status !== "active") return { ok: false, code: "LEASE_NOT_ACTIVE", detail: "lease 状态 " + lease.status + " 不能协调新工作" }
    if (lease.actorId !== input.actorId) return { ok: false, code: "LEASE_ACTOR_MISMATCH", detail: "lease 属于其他 actor" }
    if (lease.ticketId !== input.taskId) return { ok: false, code: "LEASE_TICKET_MISMATCH", detail: "lease 属于其他 ticket" }
    if (lease.workspace.repositoryId !== input.repositoryId) return { ok: false, code: "LEASE_REPOSITORY_MISMATCH", detail: "lease 属于其他 repository" }
    return { ok: true }
  }
}

/**
 * Resolves the trusted execution authority identity (principal/actor/
 * repository/worktree) — shared by admission and dispatch so identity is
 * resolved exactly once per request. Resolver failures throw (fail closed).
 */
export async function resolveExecutionAuthorityIdentity(
  input: Pick<ExecutionAdmissionWiringInput, "resolvers" | "repositoryPathClaim" | "worktreePathClaim" | "now">,
): Promise<ResolvedExecutionAuthority> {
  if (!input.repositoryPathClaim || input.repositoryPathClaim.trim() === "") {
    throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "repositoryPathClaim 缺失(server 必须提供可信 repository root)")
  }
  const resolvedPrincipal = await input.resolvers.resolvePrincipal({} as CallerIdentityClaim)
  const resolvedRepository = await input.resolvers.resolveRepository({ repositoryPath: input.repositoryPathClaim })
  const resolvedWorktree = await input.resolvers.resolveWorktree(
    { worktreePath: input.worktreePathClaim ?? resolvedRepository.repositoryPath },
    resolvedRepository,
  )
  const expectedIdentity: ExecutionBindingIdentity = {
    principalId: resolvedPrincipal.principal.principalId,
    actorId: resolvedPrincipal.actorId,
    repositoryId: resolvedRepository.repositoryId,
    repositoryPath: resolvedRepository.repositoryPath,
    worktreeId: resolvedWorktree.worktreeId,
    worktreePath: resolvedWorktree.worktreePath,
    baseCommit: resolvedWorktree.baseCommit,
  }
  return {
    expectedIdentity,
    principal: { principalId: resolvedPrincipal.principal.principalId, actorId: resolvedPrincipal.actorId },
    repository: { repositoryId: resolvedRepository.repositoryId, repositoryPath: resolvedRepository.repositoryPath },
    worktree: { worktreeId: resolvedWorktree.worktreeId, worktreePath: resolvedWorktree.worktreePath, baseCommit: resolvedWorktree.baseCommit },
  }
}

/**
 * Production admission: resolves trusted identities (or accepts a
 * pre-resolved identity), runs the lease coordination gate, then the grant
 * admission gate. Any resolver failure or identity mismatch fails closed.
 */
export async function admitExecutionAuthority(input: ExecutionAdmissionWiringInput): Promise<GrantAdmissionDecision> {
  if (!input.grantId || input.grantId.trim() === "") {
    return denied("EMPTY_REQUEST", "grantId 是必填项(authority credential)")
  }
  if (!input.executionId || !input.runtimeId) {
    return denied("EMPTY_REQUEST", "executionId/runtimeId 必填")
  }

  let resolved: ResolvedExecutionAuthority
  if (input.resolvedIdentity) {
    resolved = input.resolvedIdentity
  } else {
    try {
      resolved = await resolveExecutionAuthorityIdentity(input)
    } catch (error) {
      const detail = error instanceof IdentityResolutionError ? error.message : String((error as Error).message)
      return denied("IDENTITY_RESOLUTION_FAILED", "可信身份解析失败: " + detail)
    }
  }

  return checkGrantAdmission({
    store: input.store,
    grantId: input.grantId,
    executionId: input.executionId,
    runtimeId: input.runtimeId,
    enforcementClass: "admission",
    expectedIdentity: resolved.expectedIdentity,
    bindingExists: input.bindingExists,
    leaseCoordination: buildLeaseCoordinationCheck({
      readLease: input.readLease,
      leaseId: input.leaseId,
      actorId: resolved.principal.actorId,
      taskId: input.taskId,
      repositoryId: resolved.repository.repositoryId,
    }),
    evidence: input.evidence,
    constitutionEvidence: input.constitutionEvidence,
    now: input.now,
  })
}
