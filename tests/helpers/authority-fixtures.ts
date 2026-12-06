import { createGrantLifecycle, createWorkspaceAuthorityGrant } from "@/lib/authority/grant"
import { canonicalizeResourcePath, parseAuthorityScope } from "@/lib/authority/path"
import type {
  AuthenticatedPrincipal,
  AuthorityScope,
  CanonicalRelativePath,
  GrantLifecycle,
  RepositoryAuthorityIdentity,
  WorktreeAuthorityIdentity,
  WorkspaceAuthorityGrant,
  WorkspaceGrantAuthority,
} from "@/lib/authority/types"

export const T0 = "2026-08-17T00:00:00.000Z"
export const T1 = "2026-08-17T01:00:00.000Z"
export const T2 = "2026-08-17T02:00:00.000Z"

export function cpath(value: string): CanonicalRelativePath {
  const result = canonicalizeResourcePath(value)
  if (!result.ok) throw new Error("fixture cpath: " + result.detail)
  return result.path
}

export function makePrincipal(overrides: Partial<AuthenticatedPrincipal> = {}): AuthenticatedPrincipal {
  return {
    principalId: "principal-1",
    principalType: "agent",
    authProvider: "dcos-server",
    authMethod: "session",
    authenticatedAt: T0,
    serverDerived: true,
    ...overrides,
  }
}

export function makeRepository(overrides: Partial<RepositoryAuthorityIdentity> = {}): RepositoryAuthorityIdentity {
  return {
    repositoryId: "repo-1",
    repositoryPath: "/srv/repos/dcos",
    resolvedAt: T0,
    resolutionSource: "server",
    ...overrides,
  }
}

export function makeWorktree(overrides: Partial<WorktreeAuthorityIdentity> = {}): WorktreeAuthorityIdentity {
  return {
    worktreeId: "worktree-1",
    worktreePath: "/srv/worktrees/wt-1",
    repositoryId: "repo-1",
    baseCommit: "abc123def4567890abcdef1234567890abcdef12",
    resolvedAt: T0,
    resolutionSource: "server",
    ...overrides,
  }
}

export function makeAuthority(overrides: Partial<WorkspaceGrantAuthority> = {}): WorkspaceGrantAuthority {
  return {
    principal: makePrincipal(),
    actorId: "actor-1",
    repository: makeRepository(),
    worktree: makeWorktree(),
    capabilities: ["filesystem.read", "filesystem.write"],
    scopes: [
      { kind: "file", path: cpath("docs/a.ts") },
      { kind: "directory", prefix: cpath("docs") },
    ],
    issuedAt: T0,
    expiresAt: T1,
    policyProvenance: "DCOS-POLICY-LEASE-V2",
    ...overrides,
  }
}

export function makeGrant(overrides: { grantId?: string; requestKey?: string; authority?: WorkspaceGrantAuthority } = {}): WorkspaceAuthorityGrant {
  const result = createWorkspaceAuthorityGrant({
    grantId: overrides.grantId ?? "grant-1",
    requestKey: overrides.requestKey ?? "request-key-1",
    authority: overrides.authority ?? makeAuthority(),
  })
  if (!result.ok) throw new Error("fixture grant failed: " + result.detail)
  return result.grant
}

export function makeLifecycle(grantId: string, overrides: Partial<GrantLifecycle> = {}): GrantLifecycle {
  const result = createGrantLifecycle(grantId, overrides.state ?? "active", overrides.updatedAt ?? T0, {
    ...(overrides.reason !== undefined ? { reason: overrides.reason } : {}),
    ...(overrides.supersededByGrantId !== undefined ? { supersededByGrantId: overrides.supersededByGrantId } : {}),
    ...(overrides.revokedBy !== undefined ? { revokedBy: overrides.revokedBy } : {}),
  })
  if (!result.ok) throw new Error("fixture lifecycle failed: " + result.detail)
  return result.lifecycle
}

export function scopesFor(...raw: string[]): AuthorityScope[] {
  return raw.map((value) => {
    const parsed = parseAuthorityScope(value)
    if (!parsed.ok) throw new Error("fixture scope failed: " + parsed.detail)
    return parsed.scope
  })
}