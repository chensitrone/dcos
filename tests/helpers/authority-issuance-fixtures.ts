import { parseAuthorityScope } from "@/lib/authority/path"
import type {
  AuthorityGrantIssuanceRequest,
  AuthorityIssuancePolicy,
  AuthorityIssuancePolicyDecision,
  AuthorityIssuancePolicyInput,
  TrustedAuthorityIdentityResolver,
} from "@/lib/authority/issuance-types"
import type { RepositoryAuthorityIdentity, WorktreeAuthorityIdentity } from "@/lib/authority/types"
import { makePrincipal, makeRepository, makeWorktree } from "./authority-fixtures"

export const ISSUED_AT = "2026-08-22T04:00:00.000Z"

export class FixtureIdentityResolver implements TrustedAuthorityIdentityResolver {
  reject = false
  principal = makePrincipal({ authenticatedAt: ISSUED_AT })
  actorId = "actor-1"
  repository = makeRepository({ resolvedAt: ISSUED_AT })
  worktree = makeWorktree({ resolvedAt: ISSUED_AT })

  async resolvePrincipal() {
    if (this.reject) throw new Error("untrusted claim")
    return { principal: this.principal, actorId: this.actorId }
  }

  async resolveRepository(): Promise<RepositoryAuthorityIdentity> {
    if (this.reject) throw new Error("untrusted claim")
    return this.repository
  }

  async resolveWorktree(): Promise<WorktreeAuthorityIdentity> {
    if (this.reject) throw new Error("untrusted claim")
    return this.worktree
  }
}

export class FixturePolicy implements AuthorityIssuancePolicy {
  calls = 0
  decision?: AuthorityIssuancePolicyDecision

  async authorize(input: AuthorityIssuancePolicyInput): Promise<AuthorityIssuancePolicyDecision> {
    this.calls += 1
    return this.decision ?? {
      outcome: "AUTHORIZED",
      effectiveCapabilities: input.requestedCapabilities,
      effectiveScopes: input.requestedScopes,
      validityMs: input.requestedValidityMs,
      policyProvenance: "authority-policy-test/v1",
    }
  }
}

export function request(overrides: Partial<AuthorityGrantIssuanceRequest> = {}): AuthorityGrantIssuanceRequest {
  return {
    requestKey: "request-1",
    caller: { principalId: "caller-claim", actorId: "caller-actor" },
    repository: { repositoryPath: "/caller/repo" },
    worktree: { worktreePath: "/caller/worktree" },
    requestedCapabilities: ["filesystem.read"],
    requestedScopes: ["src/**"],
    requestedValidityMs: 60_000,
    kind: "new",
    ...overrides,
  }
}

export function parsedScope(raw: string) {
  const parsed = parseAuthorityScope(raw)
  if (!parsed.ok) throw new Error(parsed.detail)
  return parsed.scope
}

export function grantIds(...values: string[]): () => string {
  let index = 0
  return () => values[index++] ?? `grant-${index}`
}

export function fixedClock(): Date {
  return new Date(ISSUED_AT)
}
