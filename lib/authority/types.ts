/**
 * DCOS-AUTHORITY-PRIMITIVES-1
 * Pure authority contract types — no IO, no persistence, no runtime wiring.
 *
 * Design notes:
 * - CanonicalRelativePath is the ONLY representation of a repository-relative
 *   resource; consumers must obtain it via canonicalizeResourcePath() so no
 *   caller-controlled path is re-interpreted differently by different consumers.
 * - Identities are server-derived facts. Caller claims (CallerIdentityClaim)
 *   are structurally distinct and must never be treated as authority facts.
 * - WorkspaceAuthorityGrant.authority is immutable by construction: readonly
 *   types + deep-frozen instances created by the factory in grant.ts.
 * - GrantLifecycle is a separate record; it never participates in the authority digest.
 * - Capability/scopes are SETS in the canonical contract: the grant factory
 *   canonicalizes (dedupe + deterministic order); strict validators reject
 *   duplicates so issuance gates can fail closed instead of silently rewriting.
 */

export const AUTHORITY_PRIMITIVES_VERSION = "1" as const
export const GRANT_AUTHORITY_VERSION = 1 as const
export const GRANT_LIFECYCLE_VERSION = 1 as const
export const EXECUTION_AUTHORITY_CONTEXT_VERSION = 1 as const
export const AUTHORITY_CANONICAL_SERIALIZATION_VERSION = "v1" as const

export const REPOSITORY_WIDE_SCOPE_TOKEN = "@repository" as const
export const DIRECTORY_SCOPE_SUFFIX = "/**" as const

/**
 * TASK 7 — capability vocabulary.
 * Current repo facts (documented, NOT a conversion table):
 * - Legacy workspace-lease vocabulary is read/write/execute; it is NOT this
 *   vocabulary and no automatic conversion between them is defined.
 * - network.connect has no legacy lease equivalent in this repo today.
 * Capabilities are non-implicating: filesystem.write does NOT imply
 * filesystem.read; process.execute implies nothing about filesystem/network.
 */
export const AUTHORITY_CAPABILITIES = [
  "filesystem.read",
  "filesystem.write",
  "process.execute",
  "network.connect",
] as const
export type AuthorityCapability = (typeof AUTHORITY_CAPABILITIES)[number]
export const AUTHORITY_CAPABILITY_SET: ReadonlySet<string> = new Set<string>(AUTHORITY_CAPABILITIES)

// ---------------------------------------------------------------------------
// TASK 1 — canonical repository-relative resource path
// ---------------------------------------------------------------------------

declare const canonicalRelativePathTag: unique symbol

/**
 * Branded canonical repository-relative path: POSIX '/', no traversal semantics.
 *
 * SECURITY INVARIANT (documented, NOT enforced in this ticket):
 * CanonicalRelativePath guarantees LEXICAL canonical resource identity ONLY.
 * It is NOT a filesystem sandbox guarantee. Future runtime enforcement must
 * independently handle: repository root confinement, realpath / symlink escape,
 * TOCTOU, and filesystem handle safety.
 */
export type CanonicalRelativePath = string & { readonly [canonicalRelativePathTag]: true }

export type AuthorityPathErrorCode =
  | "EMPTY_PATH"
  | "ABSOLUTE_PATH"
  | "WINDOWS_DRIVE_PATH"
  | "UNC_PATH"
  | "BACKSLASH_IN_PATH"
  | "DOT_SEGMENT"
  | "DOTDOT_SEGMENT"
  | "EMPTY_SEGMENT"
  | "GLOB_IN_RESOURCE"
  | "CONTROL_CHARACTER_IN_PATH"

export type CanonicalizePathResult =
  | { ok: true; path: CanonicalRelativePath }
  | { ok: false; code: AuthorityPathErrorCode; detail: string }

// ---------------------------------------------------------------------------
// TASK 2 — minimal scope grammar (no glob engine)
// ---------------------------------------------------------------------------

export type AuthorityScope =
  | { kind: "repository-wide" }
  | { kind: "file"; path: CanonicalRelativePath }
  | { kind: "directory"; prefix: CanonicalRelativePath }

export type AuthorityScopeErrorCode =
  | "EMPTY_SCOPE"
  | "INVALID_SCOPE"
  | "ABSOLUTE_SCOPE"
  | "WINDOWS_DRIVE_SCOPE"
  | "UNC_SCOPE"
  | "BACKSLASH_IN_SCOPE"
  | "DOT_SEGMENT"
  | "DOTDOT_SEGMENT"
  | "EMPTY_SEGMENT"
  | "INVALID_GLOB"
  | "CONTROL_CHARACTER_IN_SCOPE"

export type ParseAuthorityScopeResult =
  | { ok: true; scope: AuthorityScope }
  | { ok: false; code: AuthorityScopeErrorCode; detail: string }

// ---------------------------------------------------------------------------
// TASK 5 — identity contract
// ---------------------------------------------------------------------------

export type PrincipalType = "user" | "agent" | "service"

/**
 * Server-derived authentication fact. Never filled from caller claims.
 *
 * SECURITY INVARIANT (documented, NOT enforced in this ticket):
 * Authority facts MUST be produced by trusted server-side resolution, not
 * accepted from caller JSON merely because fields say serverDerived: true /
 * resolutionSource: "server". Those markers are provenance ASSERTIONS, not
 * proof. Real auth/registry lookup is out of scope for this ticket.
 */
export type AuthenticatedPrincipal = {
  principalId: string
  principalType: PrincipalType
  authProvider: string
  authMethod: string
  authenticatedAt: string
  serverDerived: true
}

/** Server-resolved repository identity. */
export type RepositoryAuthorityIdentity = {
  repositoryId: string
  repositoryPath: string
  resolvedAt: string
  resolutionSource: "server"
}

/** Independent worktree identity; bound to one repository. */
export type WorktreeAuthorityIdentity = {
  worktreeId: string
  worktreePath: string
  repositoryId: string
  baseCommit: string
  resolvedAt: string
  resolutionSource: "server"
}

/** Raw caller-supplied claims. Structurally distinct from authority facts. */
export type CallerIdentityClaim = {
  principalId?: string
  actorId?: string
  repositoryPath?: string
  worktreePath?: string
}

// ---------------------------------------------------------------------------
// TASK 4 — authority decision contract
// ---------------------------------------------------------------------------

export type AuthorityDenialCode =
  | "EMPTY_REQUEST"
  | "MALFORMED_RESOURCE"
  | "UNKNOWN_CAPABILITY"
  | "GRANT_NOT_FOUND"
  | "LIFECYCLE_NOT_ACTIVE"
  | "GRANT_EXPIRED"
  | "INVALID_TIMESTAMP"
  | "CAPABILITY_NOT_GRANTED"
  | "SCOPE_NOT_GRANTED"
  | "PRINCIPAL_MISMATCH"
  | "INVALID_GRANT"

export type AuthorityDecision =
  | {
      outcome: "AUTHORIZED"
      grantId: string
      capability: AuthorityCapability
      resource: CanonicalRelativePath
      matchedScope: AuthorityScope
    }
  | { outcome: "DENIED"; code: AuthorityDenialCode; detail: string }
  | { outcome: "NOT_APPLICABLE"; detail: string }

// ---------------------------------------------------------------------------
// TASK 6 — immutable grant contract
// ---------------------------------------------------------------------------

/**
 * Immutable authority payload. authorityDigest input = exactly these fields
 * (see lib/authority/canonical.ts / digest.ts). grantId, requestKey,
 * lifecycle and execution binding NEVER enter the digest.
 */
export type WorkspaceGrantAuthority = {
  principal: AuthenticatedPrincipal
  actorId: string
  repository: RepositoryAuthorityIdentity
  worktree: WorktreeAuthorityIdentity
  capabilities: readonly AuthorityCapability[]
  scopes: readonly AuthorityScope[]
  issuedAt: string
  expiresAt: string
  policyProvenance: string
}

export type WorkspaceAuthorityGrant = {
  version: 1
  /** Server-assigned grant instance id. Never equals requestKey or executionId. */
  grantId: string
  /** Idempotency key of the issuance request. Never equals grantId. */
  requestKey: string
  /**
   * Semantic digest of the immutable authority payload ONLY.
   * Identifies authority SEMANTICS, never grant instance identity —
   * instance identity is grantId. Execution binding must carry BOTH
   * grantId and authorityDigest.
   */
  authorityDigest: string
  authority: WorkspaceGrantAuthority
}

// ---------------------------------------------------------------------------
// TASK 6 — lifecycle, separated from the immutable grant
// ---------------------------------------------------------------------------

export type GrantLifecycleState = "active" | "superseded" | "expired" | "revoked"
export const GRANT_LIFECYCLE_STATES: readonly GrantLifecycleState[] = ["active", "superseded", "expired", "revoked"]

export type GrantLifecycle = {
  version: 1
  grantId: string
  state: GrantLifecycleState
  updatedAt: string
  reason?: string
  supersededByGrantId?: string
  revokedBy?: string
}

export type GrantLifecycleTransition =
  | { type: "supersede"; at: string; supersededByGrantId: string; reason?: string }
  | { type: "expire"; at: string; reason?: string }
  | { type: "revoke"; at: string; revokedBy: string; reason?: string }

// ---------------------------------------------------------------------------
// TASK 8 — ExecutionAuthorityContext
// ---------------------------------------------------------------------------

export type EnforcementClass = "admission" | "dispatch" | "runtime" | "reconciliation"
export const ENFORCEMENT_CLASSES: readonly EnforcementClass[] = ["admission", "dispatch", "runtime", "reconciliation"]

/**
 * Binds one execution to one immutable grant. Contains ONLY effective
 * (granted) authority — there is no field for requested capabilities, so a
 * requested capability can never enter as a runtime authority input.
 */
export type ExecutionAuthorityContext = {
  version: 1
  executionId: string
  grantId: string
  /** Semantic digest of the bound grant's authority payload (not instance identity). */
  authorityDigest: string
  requestKey: string
  principalId: string
  actorId: string
  repository: RepositoryAuthorityIdentity
  worktree: WorktreeAuthorityIdentity
  effectiveCapabilities: readonly AuthorityCapability[]
  resourceScopes: readonly AuthorityScope[]
  issuedAt: string
  expiresAt: string
  policyProvenance: string
  runtimeId: string
  enforcementClass: EnforcementClass
}

// ---------------------------------------------------------------------------
// TASK 11 — validation error codes
// ---------------------------------------------------------------------------

export type AuthorityValidationErrorCode =
  | "MALFORMED_IDENTITY"
  | "MALFORMED_GRANT"
  | "NO_CAPABILITY"
  | "DUPLICATE_CAPABILITY"
  | "UNKNOWN_CAPABILITY"
  | "MALFORMED_SCOPE"
  | "DUPLICATE_SCOPE"
  | "INVALID_TIMESTAMP"
  | "EXPIRES_BEFORE_ISSUED"
  | "REPOSITORY_WORKTREE_MISMATCH"
  | "MALFORMED_DIGEST"
  | "DIGEST_MISMATCH"
  | "GRANT_EXECUTION_COLLISION"
  | "IDEMPOTENCY_KEY_COLLISION"
  | "CONTEXT_AUTHORITY_MISMATCH"

export type ValidationResult =
  | { ok: true }
  | { ok: false; code: AuthorityValidationErrorCode; detail: string }
