/**
 * DCOS-WORKSPACE-LEASE-1:Workspace Intent Lease。
 *
 * Lease 不是文件锁。它表示:DCOS 授权某个 actor,在某个 ticket 下,
 * 从某个确定的 repository baseline 开始,修改声明范围内的资源。
 * Git 提供 observed reality;reconciliation 比较 intent 与 reality。
 *
 * 原则:
 *   Lease is authority.
 *   Git diff is evidence.
 *   Intent without evidence is a violation.
 *   A crash does not release a lease. Reconciliation does.
 *   Lease release ≠ ticket done.
 */

export const WORKSPACE_LEASE_SCHEMA_VERSION = 1
export const WORKSPACE_LEASE_POLICY_VERSION = "v1" as const

export type WorkspaceLeaseStatus =
  | "active"
  | "release_pending"
  | "released"
  | "reconciliation_required"
  | "revoked"

export type WorkspaceLeaseErrorCode =
  | "WORKSPACE_LEASE_REQUIRED"
  | "INVALID_WRITE_SCOPE"
  | "WRITE_SCOPE_CONFLICT"
  | "UNATTRIBUTED_DIRTY_STATE"
  | "LEASE_NOT_FOUND"
  | "LEASE_NOT_ACTIVE"
  | "LEASE_ACTOR_MISMATCH"
  | "LEASE_TICKET_MISMATCH"
  | "LEASE_SCOPE_VIOLATION"
  | "LEASE_RECONCILIATION_REQUIRED"

/** 仅 active / release_pending / reconciliation_required 视为「占用 write scope」。 */
export const LEASE_SCOPE_HOLDING_STATUSES: ReadonlySet<string> = new Set(["active", "release_pending", "reconciliation_required"])

export type WorkspaceLease = {
  schemaVersion: 1
  leaseId: string
  ticketId: string
  actorId: string
  workspace: {
    repositoryId: string
    repositoryPath: string
    baseCommit: string
    branch?: string
    worktreePath?: string
  }
  writeScopes: string[]
  readScopes?: string[]
  acquiredAt: string
  expiresAt?: string
  status: WorkspaceLeaseStatus
  release?: {
    requestedAt?: string
    releasedAt?: string
    finalCommit?: string
  }
  reconciliation?: {
    requiredReason?: string
    detectedAt?: string
  }
  policyVersion: "v1"
}

export type WorkspaceLeaseAuditEvent = {
  version: 1
  seq: number
  leaseId: string
  ticketId: string
  actorId: string
  repositoryId: string
  kind: "acquired" | "release_requested" | "released" | "reconciliation_required" | "revoked" | "denied"
  reason?: string
  conflictingLeaseId?: string
  scopeViolations?: string[]
  timestamp: string
}

export type AcquireLeaseResult =
  | { kind: "acquired"; lease: WorkspaceLease }
  | { kind: "denied"; code: WorkspaceLeaseErrorCode; detail: string; conflictingLeaseId?: string; conflictingTicketId?: string; conflictingActorId?: string; conflictingScopes?: string[] }

export type ReleaseLeaseResult =
  | { kind: "released"; lease: WorkspaceLease }
  | { kind: "reconciliation_required"; lease: WorkspaceLease; scopeViolations: string[] }
  | { kind: "denied"; code: WorkspaceLeaseErrorCode; detail: string }

export type WorkspaceAuthorityResult =
  | { allowed: true; leaseId: string }
  | { allowed: false; code: WorkspaceLeaseErrorCode; detail: string }

export type WorkspaceLeaseIntent = {
  intentId: string
  repositoryId: string
  ticketId: string
  actorId: string
  writeScopes: string[]
  readScopes?: string[]
  timestamp: string
  expiresAt?: string
}
