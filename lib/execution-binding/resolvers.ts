/**
 * DCOS-AUTHORITY-WIRING-RESOLVER-1 (C1)
 * Trusted server-side identity resolvers for production authority wiring.
 *
 * Trust invariants (frozen):
 * - Caller claims are NEVER authority facts. Claims are only validated
 *   (repository/worktree path match against server truth) or ignored
 *   (principal/actor identity is server-derived).
 * - A credential proves POSSESSION only: principalId = "<method>:<sha256(cred)>".
 *   An API key can never impersonate an agent identity; the agent actorId is
 *   the server-selected officialId (agent registry), never body.actorId.
 * - repository/worktree identity is server-resolved; a mismatched caller claim
 *   fails closed (IDENTITY_RESOLUTION_FAILED).
 *
 * No production wiring in this ticket (route untouched).
 */
import { createHash } from "node:crypto"
import type {
  AuthenticatedPrincipal,
  CallerIdentityClaim,
  PrincipalType,
  RepositoryAuthorityIdentity,
  WorktreeAuthorityIdentity,
} from "@/lib/authority/types"
import type {
  AuthorityRepositoryClaim,
  AuthorityWorktreeClaim,
  TrustedAuthorityIdentityResolver,
} from "@/lib/authority/issuance-types"
import { GitWorkspaceRealityReader } from "@/lib/workspace-lease/reality"

export type PrincipalAuthInput = {
  /** Proven credential possession. operator-token is a human/operator credential; api-key is a shared service credential. */
  authMethod: "operator-token" | "api-key"
  /** Raw credential — hashed immediately, never stored or logged. */
  credential: string
  /** Server-selected agent identity (agent registry officialId). Never caller-supplied. */
  actorId: string
  now?: Date
}

export class IdentityResolutionError extends Error {
  constructor(readonly code: "IDENTITY_RESOLUTION_FAILED", detail: string) {
    super(detail)
    this.name = "IdentityResolutionError"
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function normalizeServerPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/$/, "")
}

/**
 * TrustedPrincipalResolver: identity = credential possession (hashed) + the
 * server-selected agent actorId. The caller claim is deliberately ignored.
 */
export class TrustedPrincipalResolver {
  constructor(private readonly auth: PrincipalAuthInput) {}

  private checkInput(): void {
    if (!this.auth || typeof this.auth.credential !== "string" || this.auth.credential.length === 0) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "缺少可信 credential")
    }
    if (typeof this.auth.actorId !== "string" || this.auth.actorId.length === 0) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "actorId 必须是 server 选择的 agent officialId")
    }
  }

  /** Claim-free resolution (production entry). */
  async resolve(): Promise<{ principal: AuthenticatedPrincipal; actorId: string }> {
    this.checkInput()
    const at = (this.auth.now ?? new Date()).toISOString()
    const principal: AuthenticatedPrincipal = {
      principalId: this.auth.authMethod === "api-key"
        ? "api-key:" + sha256(this.auth.credential)
        : "operator:" + sha256(this.auth.credential),
      principalType: (this.auth.authMethod === "operator-token" ? "user" : "service") as PrincipalType,
      authProvider: "dcos-auth",
      authMethod: this.auth.authMethod,
      authenticatedAt: at,
      serverDerived: true,
    }
    return { principal, actorId: this.auth.actorId }
  }

  /** Interface-shaped entry; the claim is IGNORED (spoofed markers prove nothing). */
  async resolvePrincipal(claim: CallerIdentityClaim): Promise<{ principal: AuthenticatedPrincipal; actorId: string }> {
    void claim // caller-supplied identity fields are never authority facts
    return this.resolve()
  }
}

export type ServerRepositoryConfig = {
  /** Server registry key (e.g. projectId). */
  repositoryId: string
  /** Server-truth canonical repository root (realpath'd by the caller/server). */
  serverRepositoryRoot: string
  now?: Date
}

/**
 * RepositoryIdentityResolver: the repository identity is server truth. A caller
 * repositoryPath claim is only accepted when it matches the server root.
 */
export class RepositoryIdentityResolver {
  constructor(private readonly config: ServerRepositoryConfig) {}

  private checkConfig(): void {
    if (!this.config || !this.config.repositoryId || !this.config.serverRepositoryRoot) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "server repository identity 未配置")
    }
  }

  /** Server-authoritative resolution (no claim required). */
  async resolve(): Promise<RepositoryAuthorityIdentity> {
    this.checkConfig()
    const at = (this.config.now ?? new Date()).toISOString()
    return {
      repositoryId: this.config.repositoryId,
      repositoryPath: this.config.serverRepositoryRoot,
      resolvedAt: at,
      resolutionSource: "server",
    }
  }

  /** Claim-validating entry: mismatch → fail closed. */
  async resolveRepository(claim: AuthorityRepositoryClaim): Promise<RepositoryAuthorityIdentity> {
    this.checkConfig()
    if (!claim || typeof claim.repositoryPath !== "string" || claim.repositoryPath.length === 0) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "repository claim 缺失")
    }
    if (normalizeServerPath(claim.repositoryPath) !== normalizeServerPath(this.config.serverRepositoryRoot)) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "repository claim 与 server 解析的 repository root 不一致")
    }
    return this.resolve()
  }
}

export type ServerWorktreeConfig = {
  /** Must equal the repository identity the worktree belongs to. */
  repositoryId: string
  /** Server-truth worktree path (single-worktree deployment: the repository root). */
  serverWorktreePath: string
  /** Server-side git HEAD reader; defaults to GitWorkspaceRealityReader. */
  readBaseCommit?: (repositoryPath: string) => Promise<string>
  now?: Date
}

/**
 * WorktreeIdentityResolver: worktree identity is server-resolved; the caller
 * worktreePath claim must match server truth, and the worktree must belong to
 * the given repository. baseCommit comes from the server's git reality.
 */
export class WorktreeIdentityResolver {
  constructor(private readonly config: ServerWorktreeConfig) {}

  private checkConfig(): void {
    if (!this.config || !this.config.repositoryId || !this.config.serverWorktreePath) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "server worktree identity 未配置")
    }
  }

  private async baseCommitOf(repositoryPath: string): Promise<string> {
    if (this.config.readBaseCommit) return this.config.readBaseCommit(repositoryPath)
    const reality = await new GitWorkspaceRealityReader().readReality(repositoryPath)
    return reality.head
  }

  /** Server-authoritative resolution. */
  async resolve(repository: RepositoryAuthorityIdentity): Promise<WorktreeAuthorityIdentity> {
    this.checkConfig()
    if (repository.repositoryId !== this.config.repositoryId) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "worktree 与 repository identity 不匹配")
    }
    const baseCommit = await this.baseCommitOf(repository.repositoryPath)
    if (!baseCommit || baseCommit.length === 0) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "worktree baseCommit 无法从 server git reality 解析")
    }
    const at = (this.config.now ?? new Date()).toISOString()
    return {
      worktreeId: "worktree:" + sha256(normalizeServerPath(this.config.serverWorktreePath)),
      worktreePath: this.config.serverWorktreePath,
      repositoryId: this.config.repositoryId,
      baseCommit,
      resolvedAt: at,
      resolutionSource: "server",
    }
  }

  /** Claim-validating entry: mismatch → fail closed. */
  async resolveWorktree(
    claim: AuthorityWorktreeClaim,
    repository: RepositoryAuthorityIdentity,
  ): Promise<WorktreeAuthorityIdentity> {
    this.checkConfig()
    if (!claim || typeof claim.worktreePath !== "string" || claim.worktreePath.length === 0) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "worktree claim 缺失")
    }
    if (normalizeServerPath(claim.worktreePath) !== normalizeServerPath(this.config.serverWorktreePath)) {
      throw new IdentityResolutionError("IDENTITY_RESOLUTION_FAILED", "worktree claim 与 server 解析的 worktree path 不一致")
    }
    return this.resolve(repository)
  }
}

export type ProductionResolverDeps = {
  principal: PrincipalAuthInput
  repository: ServerRepositoryConfig
  worktree?: { readBaseCommit?: (repositoryPath: string) => Promise<string> }
}

/**
 * Production facade implementing TrustedAuthorityIdentityResolver so the
 * issuance service can consume server-derived identities end-to-end.
 * The worktree is the repository root (single-worktree deployment contract).
 */
export class ProductionIdentityResolvers implements TrustedAuthorityIdentityResolver {
  readonly principal: TrustedPrincipalResolver
  readonly repository: RepositoryIdentityResolver
  readonly worktree: WorktreeIdentityResolver

  constructor(deps: ProductionResolverDeps) {
    this.principal = new TrustedPrincipalResolver(deps.principal)
    this.repository = new RepositoryIdentityResolver(deps.repository)
    this.worktree = new WorktreeIdentityResolver({
      repositoryId: deps.repository.repositoryId,
      serverWorktreePath: deps.repository.serverRepositoryRoot,
      readBaseCommit: deps.worktree?.readBaseCommit,
      now: deps.repository.now,
    })
  }

  resolvePrincipal(claim: CallerIdentityClaim): Promise<{ principal: AuthenticatedPrincipal; actorId: string }> {
    return this.principal.resolvePrincipal(claim)
  }

  resolveRepository(claim: AuthorityRepositoryClaim): Promise<RepositoryAuthorityIdentity> {
    return this.repository.resolveRepository(claim)
  }

  resolveWorktree(claim: AuthorityWorktreeClaim, repository: RepositoryAuthorityIdentity): Promise<WorktreeAuthorityIdentity> {
    return this.worktree.resolveWorktree(claim, repository)
  }
}