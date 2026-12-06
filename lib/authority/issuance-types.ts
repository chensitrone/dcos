/**
 * DCOS-AUTHORITY-GRANT-ISSUANCE-1
 * Internal issuance contracts. No Admission, Dispatch, Runtime, Lease, or API wiring.
 */
import type {
  AuthenticatedPrincipal,
  AuthorityCapability,
  AuthorityScope,
  CallerIdentityClaim,
  GrantLifecycle,
  RepositoryAuthorityIdentity,
  WorktreeAuthorityIdentity,
  WorkspaceAuthorityGrant,
} from "./types"

export const AUTHORITY_ISSUANCE_STORE_VERSION = "authority-grant-issuance-store/v1" as const
export const AUTHORITY_ISSUANCE_RECORD_VERSION = 1 as const

export type AuthorityIssuanceKind = "new" | "renewal"

export type AuthorityRepositoryClaim = {
  repositoryPath: string
}

export type AuthorityWorktreeClaim = {
  worktreePath: string
}

export type AuthorityGrantIssuanceRequest = {
  requestKey: string
  caller: CallerIdentityClaim
  repository: AuthorityRepositoryClaim
  worktree: AuthorityWorktreeClaim
  requestedCapabilities: readonly AuthorityCapability[]
  requestedScopes: readonly string[]
  requestedValidityMs: number
  kind: AuthorityIssuanceKind
  renewalOfGrantId?: string
}

export type ResolvedAuthorityIssuanceIdentity = {
  principal: AuthenticatedPrincipal
  actorId: string
  repository: RepositoryAuthorityIdentity
  worktree: WorktreeAuthorityIdentity
}

export interface TrustedAuthorityIdentityResolver {
  resolvePrincipal(claim: CallerIdentityClaim): Promise<{ principal: AuthenticatedPrincipal; actorId: string }>
  resolveRepository(claim: AuthorityRepositoryClaim): Promise<RepositoryAuthorityIdentity>
  resolveWorktree(
    claim: AuthorityWorktreeClaim,
    repository: RepositoryAuthorityIdentity,
  ): Promise<WorktreeAuthorityIdentity>
}

export type AuthorityIssuancePolicyInput = ResolvedAuthorityIssuanceIdentity & {
  requestKey: string
  kind: AuthorityIssuanceKind
  renewalOfGrantId?: string
  requestedCapabilities: readonly AuthorityCapability[]
  requestedScopes: readonly AuthorityScope[]
  requestedValidityMs: number
}

export type AuthorityIssuancePolicyDecision =
  | {
      outcome: "AUTHORIZED"
      effectiveCapabilities: readonly AuthorityCapability[]
      effectiveScopes: readonly AuthorityScope[]
      validityMs: number
      policyProvenance: string
    }
  | { outcome: "DENIED"; reason?: string }

export interface AuthorityIssuancePolicy {
  authorize(input: AuthorityIssuancePolicyInput): Promise<AuthorityIssuancePolicyDecision>
}

export type AuthorityReplayNamespace = {
  principalId: string
  repositoryId: string
  repositoryPath: string
  worktreeId: string
  worktreePath: string
  baseCommit: string
  requestKey: string
}

export type AuthorityIssuanceMetadata = {
  kind: AuthorityIssuanceKind
  actorId: string
  policyProvenance: string
  createdAt: string
  renewalOfGrantId?: string
}

export type DurableAuthorityIssuanceRecord = {
  version: 1
  replayNamespace: AuthorityReplayNamespace
  replayNamespaceDigest: string
  issuanceRequestDigest: string
  grant: WorkspaceAuthorityGrant
  lifecycle: GrantLifecycle
  metadata: AuthorityIssuanceMetadata
  revision: number
}

export type AuthorityIssuanceState = {
  version: typeof AUTHORITY_ISSUANCE_STORE_VERSION
  revision: number
  records: DurableAuthorityIssuanceRecord[]
}

export type AuthorityIssuanceErrorCode =
  | "IDENTITY_RESOLUTION_FAILED"
  | "POLICY_DENIED"
  | "POLICY_AUTHORITY_EXPANSION"
  | "INVALID_ISSUANCE_REQUEST"
  | "IDEMPOTENCY_CONFLICT"
  | "GRANT_NOT_FOUND"
  | "GRANT_NOT_ACTIVE"
  | "GRANT_EXPIRED"
  | "PRINCIPAL_MISMATCH"
  | "REPOSITORY_MISMATCH"
  | "WORKTREE_MISMATCH"
  | "INVALID_EXISTING_GRANT"
  | "PERSISTENCE_FAILURE"
  | "LOCK_TIMEOUT"
  | "RENEWAL_ATOMICITY_FAILURE"

export type AuthorityGrantIssuanceSuccess = {
  ok: true
  disposition: "issued" | "replayed"
  grant: WorkspaceAuthorityGrant
  lifecycle: GrantLifecycle
  replayNamespaceDigest: string
  issuanceRequestDigest: string
}

export type AuthorityGrantIssuanceFailure = {
  ok: false
  code: AuthorityIssuanceErrorCode
  detail: string
}

export type AuthorityGrantIssuanceResult = AuthorityGrantIssuanceSuccess | AuthorityGrantIssuanceFailure
