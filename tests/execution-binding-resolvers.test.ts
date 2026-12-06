import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"

import type { CallerIdentityClaim } from "@/lib/authority/types"
import {
  IdentityResolutionError,
  ProductionIdentityResolvers,
  RepositoryIdentityResolver,
  TrustedPrincipalResolver,
  WorktreeIdentityResolver,
} from "@/lib/execution-binding/resolvers"

const NOW = new Date("2026-08-22T04:00:00.000Z")
const OFFICIAL_AGENT = "agent-hermes-1"
const SERVER_ROOT = "/srv/repos/dcos"
const BASE_COMMIT = "abc123def4567890abcdef1234567890abcdef12"
const readBaseCommit = async () => BASE_COMMIT

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

const repository = () => new RepositoryIdentityResolver({ repositoryId: "repo-1", serverRepositoryRoot: SERVER_ROOT, now: NOW })
const worktree = () => new WorktreeIdentityResolver({ repositoryId: "repo-1", serverWorktreePath: SERVER_ROOT, readBaseCommit, now: NOW })

describe("execution-binding trusted resolvers (C1)", () => {
  it("spoofed serverDerived markers / forged claims cannot become authority facts", async () => {
    const spoofedClaim = {
      principalId: "forged-principal",
      actorId: "evil-agent",
      repositoryPath: "/evil/repo",
      worktreePath: "/evil/wt",
      serverDerived: true,
      resolutionSource: "server",
    } as unknown as CallerIdentityClaim

    const principal = new TrustedPrincipalResolver({
      authMethod: "operator-token",
      credential: "operator-secret",
      actorId: OFFICIAL_AGENT,
      now: NOW,
    })
    const resolved = await principal.resolvePrincipal(spoofedClaim)
    // forged principalId/actorId ignored; identity = credential hash + server actorId
    expect(resolved.principal.principalId).toBe("operator:" + sha256("operator-secret"))
    expect(resolved.principal.serverDerived).toBe(true)
    expect(resolved.actorId).toBe(OFFICIAL_AGENT)
    expect(resolved.actorId).not.toBe("evil-agent")

    // forged repository claim fails closed against server truth
    await expect(repository().resolveRepository({ repositoryPath: "/evil/repo" })).rejects.toThrow(IdentityResolutionError)
    await expect(worktree().resolveWorktree({ worktreePath: "/evil/wt" }, await repository().resolve())).rejects.toThrow(IdentityResolutionError)
  })

  it("repository claim mismatch fails closed; matching claim resolves server identity", async () => {
    await expect(repository().resolveRepository({ repositoryPath: "/srv/repos/other" })).rejects.toThrow(IdentityResolutionError)
    const resolved = await repository().resolveRepository({ repositoryPath: SERVER_ROOT })
    expect(resolved).toEqual({
      repositoryId: "repo-1",
      repositoryPath: SERVER_ROOT,
      resolvedAt: NOW.toISOString(),
      resolutionSource: "server",
    })
    // trailing-slash / backslash normalization is not a bypass: claim must match server truth exactly (normalized)
    await expect(repository().resolveRepository({ repositoryPath: SERVER_ROOT + "/" })).resolves.toMatchObject({ repositoryPath: SERVER_ROOT })
  })

  it("worktree claim mismatch fails closed; matching claim resolves with server baseCommit", async () => {
    const repo = await repository().resolve()
    await expect(worktree().resolveWorktree({ worktreePath: "/srv/worktrees/other" }, repo)).rejects.toThrow(IdentityResolutionError)
    // worktree bound to a different repository also fails closed
    const otherRepo = { ...repo, repositoryId: "repo-other" }
    await expect(worktree().resolveWorktree({ worktreePath: SERVER_ROOT }, otherRepo)).rejects.toThrow(IdentityResolutionError)

    const resolved = await worktree().resolveWorktree({ worktreePath: SERVER_ROOT }, repo)
    expect(resolved.repositoryId).toBe("repo-1")
    expect(resolved.baseCommit).toBe(BASE_COMMIT)
    expect(resolved.worktreePath).toBe(SERVER_ROOT)
    expect(resolved.resolutionSource).toBe("server")
    expect(resolved.worktreeId).toBe("worktree:" + sha256(SERVER_ROOT))
  })

  it("api key proves possession only: api-key:<hash>, service type, never agent impersonation", async () => {
    const principal = new TrustedPrincipalResolver({
      authMethod: "api-key",
      credential: "shared-secret",
      actorId: OFFICIAL_AGENT,
      now: NOW,
    })
    const resolved = await principal.resolve()
    expect(resolved.principal.principalId).toBe("api-key:" + sha256("shared-secret"))
    expect(resolved.principal.principalType).toBe("service")
    expect(resolved.principal.authMethod).toBe("api-key")
    expect(resolved.actorId).toBe(OFFICIAL_AGENT)
  })

  it("operator token resolves user principal", async () => {
    const principal = new TrustedPrincipalResolver({
      authMethod: "operator-token",
      credential: "op-secret",
      actorId: OFFICIAL_AGENT,
      now: NOW,
    })
    const resolved = await principal.resolve()
    expect(resolved.principal.principalId).toBe("operator:" + sha256("op-secret"))
    expect(resolved.principal.principalType).toBe("user")
  })

  it("resolvers are deterministic for identical inputs", async () => {
    const a = await new TrustedPrincipalResolver({ authMethod: "api-key", credential: "k", actorId: OFFICIAL_AGENT, now: NOW }).resolve()
    const b = await new TrustedPrincipalResolver({ authMethod: "api-key", credential: "k", actorId: OFFICIAL_AGENT, now: NOW }).resolve()
    expect(a.principal.principalId).toBe(b.principal.principalId)
    expect(a.actorId).toBe(b.actorId)

    const ra = await repository().resolve()
    const rb = await repository().resolve()
    expect(ra).toEqual(rb)

    const wa = await worktree().resolve(ra)
    const wb = await worktree().resolve(rb)
    expect(wa).toEqual(wb)
  })

  it("missing credential / missing server-selected actorId fail closed", async () => {
    await expect(new TrustedPrincipalResolver({ authMethod: "api-key", credential: "", actorId: OFFICIAL_AGENT, now: NOW }).resolve()).rejects.toThrow(IdentityResolutionError)
    await expect(new TrustedPrincipalResolver({ authMethod: "api-key", credential: "k", actorId: "", now: NOW }).resolve()).rejects.toThrow(IdentityResolutionError)
  })

  it("production facade satisfies the issuance resolver contract", async () => {
    const resolvers = new ProductionIdentityResolvers({
      principal: { authMethod: "operator-token", credential: "op", actorId: OFFICIAL_AGENT, now: NOW },
      repository: { repositoryId: "repo-1", serverRepositoryRoot: SERVER_ROOT, now: NOW },
      worktree: { readBaseCommit },
    })
    const resolvedPrincipal = await resolvers.resolvePrincipal({ principalId: "forged", actorId: "evil" })
    expect(resolvedPrincipal.principal.principalId).toBe("operator:" + sha256("op"))
    expect(resolvedPrincipal.actorId).toBe(OFFICIAL_AGENT)

    const repo = await resolvers.resolveRepository({ repositoryPath: SERVER_ROOT })
    const wt = await resolvers.resolveWorktree({ worktreePath: SERVER_ROOT }, repo)
    expect(wt.baseCommit).toBe(BASE_COMMIT)
    expect(wt.repositoryId).toBe("repo-1")
  })
})
