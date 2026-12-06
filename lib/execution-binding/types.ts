/**
 * DCOS-AUTHORITY-EXECUTION-BINDING-PHASE-A-1
 * Execution-binding authority admission contracts (foundation layer).
 *
 * Consumes lib/authority (committed primitives) READ-ONLY. No production
 * wiring, no Admission/Dispatch/Runtime integration in this phase.
 *
 * Trust boundary: expectedIdentity is the SERVER-RESOLVED binding for the
 * execution (principal, actor, repository, worktree, baseCommit). The grant
 * identity must match it field-for-field; caller claims can never fill these
 * fields. Lease is consulted ONLY as a coordination check (ownership /
 * concurrency), never as an authority source.
 */
import type { ExecutionAuthorityContext } from "@/lib/authority/types"

export const EXECUTION_BINDING_VERSION = "v1" as const
export const AUTHORITY_DECISION_EVIDENCE_VERSION = 1 as const

/** Server-resolved identity the execution must be bound to. */
export type ExecutionBindingIdentity = {
  principalId: string
  actorId: string
  repositoryId: string
  repositoryPath: string
  worktreeId: string
  worktreePath: string
  baseCommit: string
}

export type ExecutionBindingErrorCode =
  | "EMPTY_REQUEST"
  | "IDENTITY_RESOLUTION_FAILED"
  | "INVALID_NOW"
  | "GRANT_NOT_FOUND"
  | "GRANT_NOT_ACTIVE"
  | "GRANT_EXPIRED"
  | "GRANT_TAMPERED"
  | "GRANT_STORE_INVALID"
  | "GRANT_IDENTITY_MISMATCH"
  | "GRANT_CONTEXT_INVALID"
  | "NO_CAPABILITY"
  | "LEASE_COORDINATION_DENIED"
  | "PROVIDER_BINDING_REQUIRED"

export type GrantAdmissionDecision =
  | {
      outcome: "AUTHORIZED"
      grantId: string
      authorityDigest: string
      context: ExecutionAuthorityContext
    }
  | { outcome: "DENIED"; code: ExecutionBindingErrorCode; detail: string }

/**
 * Lease coordination check (read-only ownership/concurrency gate).
 * The implementing closure owns all Lease reads; this module never imports
 * workspace-lease authority semantics.
 */
export type LeaseCoordinationCheck = () => Promise<
  { ok: true } | { ok: false; code: string; detail: string }
>

/**
 * Minimal authority decision evidence (append-only by content-derived id).
 * Records WHO was granted/denied under WHICH grant for WHICH execution.
 */
export type AuthorityDecisionEvidence = {
  version: 1
  evidenceId: string
  outcome: "AUTHORIZED" | "DENIED"
  code?: string
  detail?: string
  grantId: string
  authorityDigest: string
  executionId: string
  principalId: string
  actorId: string
  repositoryId: string
  worktreeId: string
  at: string
}