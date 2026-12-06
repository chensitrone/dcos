import { createHash } from "node:crypto"
import { canonicalStringify } from "./canonical"
import { canonicalScopeKey, authorityScopeCovers } from "./path"
import type { AuthorityCapability, AuthorityScope } from "./types"
import type {
  AuthorityIssuanceKind,
  AuthorityReplayNamespace,
  ResolvedAuthorityIssuanceIdentity,
} from "./issuance-types"

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalStringify(value), "utf8").digest("hex")
}

export function buildAuthorityReplayNamespace(
  identity: ResolvedAuthorityIssuanceIdentity,
  requestKey: string,
): AuthorityReplayNamespace {
  return {
    principalId: identity.principal.principalId,
    repositoryId: identity.repository.repositoryId,
    repositoryPath: identity.repository.repositoryPath,
    worktreeId: identity.worktree.worktreeId,
    worktreePath: identity.worktree.worktreePath,
    baseCommit: identity.worktree.baseCommit,
    requestKey,
  }
}

/** Raw requestKey is never used as a path; the durable replay identity is this digest. */
export function authorityReplayNamespaceDigest(namespace: AuthorityReplayNamespace): string {
  return sha256(namespace)
}

export function authorityIssuanceRequestDigest(input: {
  identity: ResolvedAuthorityIssuanceIdentity
  requestedCapabilities: readonly AuthorityCapability[]
  requestedScopes: readonly AuthorityScope[]
  requestedValidityMs: number
  kind: AuthorityIssuanceKind
  renewalOfGrantId?: string
}): string {
  const value = {
    principal: {
      principalId: input.identity.principal.principalId,
      principalType: input.identity.principal.principalType,
      authProvider: input.identity.principal.authProvider,
      authMethod: input.identity.principal.authMethod,
    },
    actorId: input.identity.actorId,
    repository: {
      repositoryId: input.identity.repository.repositoryId,
      repositoryPath: input.identity.repository.repositoryPath,
    },
    worktree: {
      worktreeId: input.identity.worktree.worktreeId,
      worktreePath: input.identity.worktree.worktreePath,
      repositoryId: input.identity.worktree.repositoryId,
      baseCommit: input.identity.worktree.baseCommit,
    },
    requestedCapabilities: [...input.requestedCapabilities].sort(),
    requestedScopes: input.requestedScopes.map(canonicalScopeKey).sort(),
    requestedValidityMs: input.requestedValidityMs,
    kind: input.kind,
    ...(input.renewalOfGrantId !== undefined ? { renewalOfGrantId: input.renewalOfGrantId } : {}),
  }
  return sha256(value)
}

export function authorityScopeCoversScope(requested: AuthorityScope, effective: AuthorityScope): boolean {
  if (effective.kind === "repository-wide") return requested.kind === "repository-wide"
  if (effective.kind === "file") return authorityScopeCovers(requested, effective.path)
  if (requested.kind === "file") return false
  return authorityScopeCovers(requested, effective.prefix)
}

export function authoritySetCovers(input: {
  coveringCapabilities: readonly AuthorityCapability[]
  coveringScopes: readonly AuthorityScope[]
  effectiveCapabilities: readonly AuthorityCapability[]
  effectiveScopes: readonly AuthorityScope[]
}): boolean {
  const capabilities = new Set<AuthorityCapability>(input.coveringCapabilities)
  if (input.effectiveCapabilities.some((capability) => !capabilities.has(capability))) return false
  return input.effectiveScopes.every((effective) =>
    input.coveringScopes.some((requested) => authorityScopeCoversScope(requested, effective)),
  )
}
