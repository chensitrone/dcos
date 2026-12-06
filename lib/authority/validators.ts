/**
 * DCOS-AUTHORITY-PRIMITIVES-1 — TASK 11.
 * Pure validators: malformed identity, empty/duplicate/unknown capability,
 * malformed scope, invalid timestamps, expiresAt <= issuedAt,
 * repository/worktree mismatch, malformed digest, grant/execution collisions.
 *
 * New-issuance semantics: empty capability set is rejected as NO_CAPABILITY
 * (redesign rejects NONE), while validators merely RECOGNIZE the condition —
 * this ticket does not implement issuance behavior.
 */
import { authorityDigest, isWellFormedDigest } from "./digest"
import { canonicalScopeKey, isCanonicalRelativePath, parseAuthorityScope } from "./path"
import {
  AUTHORITY_CAPABILITY_SET,
  DIRECTORY_SCOPE_SUFFIX,
  ENFORCEMENT_CLASSES,
  GRANT_LIFECYCLE_STATES,
  REPOSITORY_WIDE_SCOPE_TOKEN,
  type AuthenticatedPrincipal,
  type AuthorityValidationErrorCode,
  type ExecutionAuthorityContext,
  type GrantLifecycle,
  type RepositoryAuthorityIdentity,
  type ValidationResult,
  type WorktreeAuthorityIdentity,
  type WorkspaceAuthorityGrant,
  type WorkspaceGrantAuthority,
} from "./types"

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

export function isValidTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_UTC.test(value) && Number.isFinite(Date.parse(value))
}

export function authorityValidationError(code: AuthorityValidationErrorCode, detail: string): { ok: false; code: AuthorityValidationErrorCode; detail: string } {
  return { ok: false, code, detail }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

// ---------------------------------------------------------------------------
// identity guards / validators
// ---------------------------------------------------------------------------

export function isServerDerivedPrincipal(value: unknown): value is AuthenticatedPrincipal {
  return !!value && typeof value === "object" && (value as AuthenticatedPrincipal).serverDerived === true
}

export function isServerResolvedRepositoryIdentity(value: unknown): value is RepositoryAuthorityIdentity {
  return !!value && typeof value === "object" && (value as RepositoryAuthorityIdentity).resolutionSource === "server"
}

export function isServerResolvedWorktreeIdentity(value: unknown): value is WorktreeAuthorityIdentity {
  return !!value && typeof value === "object" && (value as WorktreeAuthorityIdentity).resolutionSource === "server"
}

export function validateAuthenticatedPrincipal(principal: unknown): ValidationResult {
  if (!principal || typeof principal !== "object") return authorityValidationError("MALFORMED_IDENTITY", "principal 缺失")
  const p = principal as AuthenticatedPrincipal
  if (!nonEmptyString(p.principalId)) return authorityValidationError("MALFORMED_IDENTITY", "principalId 必须是非空字符串")
  if (p.principalType !== "user" && p.principalType !== "agent" && p.principalType !== "service") {
    return authorityValidationError("MALFORMED_IDENTITY", "未知 principalType: " + String(p.principalType))
  }
  if (!nonEmptyString(p.authProvider)) return authorityValidationError("MALFORMED_IDENTITY", "authProvider 必须是非空字符串")
  if (!nonEmptyString(p.authMethod)) return authorityValidationError("MALFORMED_IDENTITY", "authMethod 必须是非空字符串")
  if (!isValidTimestamp(p.authenticatedAt)) return authorityValidationError("INVALID_TIMESTAMP", "authenticatedAt 必须是合法 ISO UTC 时间")
  if (p.serverDerived !== true) return authorityValidationError("MALFORMED_IDENTITY", "principal 必须是 server-derived(serverDerived=true),caller claim 不能直接成为 authority fact")
  return { ok: true }
}

export function validateRepositoryIdentity(repository: unknown): ValidationResult {
  if (!repository || typeof repository !== "object") return authorityValidationError("MALFORMED_IDENTITY", "repository identity 缺失")
  const r = repository as RepositoryAuthorityIdentity
  if (!nonEmptyString(r.repositoryId)) return authorityValidationError("MALFORMED_IDENTITY", "repositoryId 必须是非空字符串")
  if (!nonEmptyString(r.repositoryPath)) return authorityValidationError("MALFORMED_IDENTITY", "repositoryPath 必须是非空字符串")
  if (!isValidTimestamp(r.resolvedAt)) return authorityValidationError("INVALID_TIMESTAMP", "repository.resolvedAt 必须是合法 ISO UTC 时间")
  if (r.resolutionSource !== "server") return authorityValidationError("MALFORMED_IDENTITY", "repository identity 必须是 server-resolved(resolutionSource=server)")
  return { ok: true }
}

export function validateWorktreeIdentity(worktree: unknown): ValidationResult {
  if (!worktree || typeof worktree !== "object") return authorityValidationError("MALFORMED_IDENTITY", "worktree identity 缺失")
  const w = worktree as WorktreeAuthorityIdentity
  if (!nonEmptyString(w.worktreeId)) return authorityValidationError("MALFORMED_IDENTITY", "worktreeId 必须是非空字符串")
  if (!nonEmptyString(w.worktreePath)) return authorityValidationError("MALFORMED_IDENTITY", "worktreePath 必须是非空字符串")
  if (!nonEmptyString(w.repositoryId)) return authorityValidationError("MALFORMED_IDENTITY", "worktree.repositoryId 必须是非空字符串")
  if (!nonEmptyString(w.baseCommit)) return authorityValidationError("MALFORMED_IDENTITY", "worktree.baseCommit 必须是非空字符串")
  if (!isValidTimestamp(w.resolvedAt)) return authorityValidationError("INVALID_TIMESTAMP", "worktree.resolvedAt 必须是合法 ISO UTC 时间")
  if (w.resolutionSource !== "server") return authorityValidationError("MALFORMED_IDENTITY", "worktree identity 必须是 server-resolved(resolutionSource=server)")
  return { ok: true }
}

// ---------------------------------------------------------------------------
// capability / scope validators
// ---------------------------------------------------------------------------

/** Strict: empty → NO_CAPABILITY, duplicates → DUPLICATE_CAPABILITY, unknown → UNKNOWN_CAPABILITY. */
export function validateCapabilitySet(capabilities: readonly unknown[]): ValidationResult {
  if (!Array.isArray(capabilities)) return authorityValidationError("MALFORMED_GRANT", "capabilities 必须是数组")
  if (capabilities.length === 0) {
    return authorityValidationError("NO_CAPABILITY", "新 issuance 拒绝空 capability 集(redesign 语义:拒绝 NONE)")
  }
  const seen = new Set<string>()
  for (const capability of capabilities) {
    if (typeof capability !== "string" || !AUTHORITY_CAPABILITY_SET.has(capability)) {
      return authorityValidationError("UNKNOWN_CAPABILITY", "未知 capability: " + String(capability))
    }
    if (seen.has(capability)) return authorityValidationError("DUPLICATE_CAPABILITY", "重复 capability: " + capability)
    seen.add(capability)
  }
  return { ok: true }
}

/** Strict raw-string scope validator (issuance gate): duplicates rejected. */
export function validateScopeStrings(scopes: readonly unknown[]): ValidationResult {
  if (!Array.isArray(scopes)) return authorityValidationError("MALFORMED_SCOPE", "scopes 必须是数组")
  const seen = new Set<string>()
  for (const scope of scopes) {
    if (typeof scope !== "string") return authorityValidationError("MALFORMED_SCOPE", "scope 必须是字符串")
    const parsed = parseAuthorityScope(scope)
    if (!parsed.ok) return authorityValidationError("MALFORMED_SCOPE", parsed.detail)
    const key = canonicalScopeKey(parsed.scope)
    if (seen.has(key)) return authorityValidationError("DUPLICATE_SCOPE", "重复 scope: " + key)
    seen.add(key)
  }
  return { ok: true }
}

/** Strict parsed-scope validator (grant payload gate): duplicates rejected. */
export function validateScopeSet(scopes: readonly unknown[]): ValidationResult {
  if (!Array.isArray(scopes)) return authorityValidationError("MALFORMED_SCOPE", "scopes 必须是数组")
  const seen = new Set<string>()
  for (const scope of scopes) {
    if (!scope || typeof scope !== "object") return authorityValidationError("MALFORMED_SCOPE", "scope 必须是 AuthorityScope 对象")
    const candidate = scope as { kind?: string; path?: unknown; prefix?: unknown }
    let key: string | null = null
    if (candidate.kind === "repository-wide") {
      key = REPOSITORY_WIDE_SCOPE_TOKEN
    } else if (candidate.kind === "file" && typeof candidate.path === "string" && isCanonicalRelativePath(candidate.path)) {
      key = candidate.path
    } else if (candidate.kind === "directory" && typeof candidate.prefix === "string" && isCanonicalRelativePath(candidate.prefix)) {
      key = candidate.prefix + DIRECTORY_SCOPE_SUFFIX
    } else {
      return authorityValidationError("MALFORMED_SCOPE", "非法 scope 结构")
    }
    if (seen.has(key)) return authorityValidationError("DUPLICATE_SCOPE", "重复 scope: " + key)
    seen.add(key)
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// payload / grant / lifecycle / context validators
// ---------------------------------------------------------------------------

export function validateGrantAuthorityPayload(authority: unknown): ValidationResult {
  if (!authority || typeof authority !== "object") return authorityValidationError("MALFORMED_GRANT", "authority payload 缺失")
  const a = authority as WorkspaceGrantAuthority
  const principalCheck = validateAuthenticatedPrincipal(a.principal)
  if (!principalCheck.ok) return principalCheck
  if (!nonEmptyString(a.actorId)) return authorityValidationError("MALFORMED_IDENTITY", "actorId 必须是非空字符串")
  const repositoryCheck = validateRepositoryIdentity(a.repository)
  if (!repositoryCheck.ok) return repositoryCheck
  const worktreeCheck = validateWorktreeIdentity(a.worktree)
  if (!worktreeCheck.ok) return worktreeCheck
  if (a.worktree.repositoryId !== a.repository.repositoryId) {
    return authorityValidationError("REPOSITORY_WORKTREE_MISMATCH", "worktree.repositoryId 与 repository.repositoryId 不一致")
  }
  const capabilityCheck = validateCapabilitySet(a.capabilities)
  if (!capabilityCheck.ok) return capabilityCheck
  const scopeCheck = validateScopeSet(a.scopes)
  if (!scopeCheck.ok) return scopeCheck
  if (!isValidTimestamp(a.issuedAt)) return authorityValidationError("INVALID_TIMESTAMP", "issuedAt 必须是合法 ISO UTC 时间: " + String(a.issuedAt))
  if (!isValidTimestamp(a.expiresAt)) return authorityValidationError("INVALID_TIMESTAMP", "expiresAt 必须是合法 ISO UTC 时间: " + String(a.expiresAt))
  if (Date.parse(a.expiresAt) <= Date.parse(a.issuedAt)) {
    return authorityValidationError("EXPIRES_BEFORE_ISSUED", "expiresAt 必须晚于 issuedAt")
  }
  if (!nonEmptyString(a.policyProvenance)) return authorityValidationError("MALFORMED_GRANT", "policyProvenance 必须是非空字符串")
  return { ok: true }
}

export function validateWorkspaceAuthorityGrant(grant: unknown): ValidationResult {
  if (!grant || typeof grant !== "object") return authorityValidationError("MALFORMED_GRANT", "grant 缺失")
  const g = grant as WorkspaceAuthorityGrant
  if (g.version !== 1) return authorityValidationError("MALFORMED_GRANT", "未知 grant version: " + String(g.version))
  if (!nonEmptyString(g.grantId)) return authorityValidationError("MALFORMED_GRANT", "grantId 必须是非空字符串")
  if (!nonEmptyString(g.requestKey)) return authorityValidationError("MALFORMED_GRANT", "requestKey 必须是非空字符串")
  if (g.requestKey === g.grantId) {
    return authorityValidationError("IDEMPOTENCY_KEY_COLLISION", "requestKey 不得等于 grantId(idempotencyKey != grantId)")
  }
  if (!isWellFormedDigest(g.authorityDigest)) return authorityValidationError("MALFORMED_DIGEST", "authorityDigest 必须是 64 位 hex")
  const payloadCheck = validateGrantAuthorityPayload(g.authority)
  if (!payloadCheck.ok) return payloadCheck
  if (authorityDigest(g.authority) !== g.authorityDigest) {
    return authorityValidationError("DIGEST_MISMATCH", "authorityDigest 与 authority payload 不一致")
  }
  return { ok: true }
}

export function validateGrantLifecycle(lifecycle: unknown): ValidationResult {
  if (!lifecycle || typeof lifecycle !== "object") return authorityValidationError("MALFORMED_GRANT", "lifecycle 缺失")
  const lc = lifecycle as GrantLifecycle
  if (lc.version !== 1) return authorityValidationError("MALFORMED_GRANT", "未知 lifecycle version: " + String(lc.version))
  if (!nonEmptyString(lc.grantId)) return authorityValidationError("MALFORMED_GRANT", "lifecycle.grantId 必须是非空字符串")
  if (!GRANT_LIFECYCLE_STATES.includes(lc.state)) return authorityValidationError("MALFORMED_GRANT", "未知 lifecycle state: " + String(lc.state))
  if (!isValidTimestamp(lc.updatedAt)) return authorityValidationError("INVALID_TIMESTAMP", "lifecycle.updatedAt 必须是合法 ISO UTC 时间")
  if (lc.state === "superseded" && !nonEmptyString(lc.supersededByGrantId)) {
    return authorityValidationError("MALFORMED_GRANT", "superseded lifecycle 必须携带 supersededByGrantId")
  }
  if (lc.state === "revoked" && !nonEmptyString(lc.revokedBy)) {
    return authorityValidationError("MALFORMED_GRANT", "revoked lifecycle 必须携带 revokedBy")
  }
  return { ok: true }
}

/**
 * Context binding validation: context may only carry effective authority from
 * its grant. No requested capability exists in the context contract at all.
 */
export function validateExecutionAuthorityContextBinding(input: {
  context: ExecutionAuthorityContext
  grant: WorkspaceAuthorityGrant
}): ValidationResult {
  const context = input.context
  const grant = input.grant
  if (!context || typeof context !== "object") return authorityValidationError("MALFORMED_GRANT", "context 缺失")
  if (context.version !== 1) return authorityValidationError("MALFORMED_GRANT", "未知 context version: " + String(context.version))
  if (!nonEmptyString(context.executionId)) return authorityValidationError("MALFORMED_GRANT", "executionId 必须是非空字符串")
  if (context.grantId !== grant.grantId) return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context.grantId 与 grant 不一致")
  if (context.authorityDigest !== grant.authorityDigest) return authorityValidationError("DIGEST_MISMATCH", "context.authorityDigest 与 grant 不一致")
  if (context.requestKey !== grant.requestKey) return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context.requestKey 与 grant 不一致")
  if (context.executionId === grant.grantId) {
    return authorityValidationError("GRANT_EXECUTION_COLLISION", "executionId 不得等于 grantId(grantId != executionId)")
  }
  if (context.principalId !== grant.authority.principal.principalId) return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context.principalId 与 grant 不一致")
  if (context.actorId !== grant.authority.actorId) return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context.actorId 与 grant 不一致")
  if (context.repository.repositoryId !== grant.authority.repository.repositoryId) return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context.repository 与 grant 不一致")
  if (context.worktree.worktreeId !== grant.authority.worktree.worktreeId) return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context.worktree 与 grant 不一致")

  const granted = new Set<string>(grant.authority.capabilities)
  if (context.effectiveCapabilities.length === 0) {
    return authorityValidationError("NO_CAPABILITY", "context 不允许空 effectiveCapabilities(issuance 已拒绝 NONE)")
  }
  for (const capability of context.effectiveCapabilities) {
    if (!granted.has(capability)) {
      return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context 包含未授予 capability: " + capability)
    }
  }
  for (const capability of granted) {
    if (!context.effectiveCapabilities.includes(capability as ExecutionAuthorityContext["effectiveCapabilities"][number])) {
      return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context 缺少授予 capability: " + capability)
    }
  }

  const grantScopeKeys = new Set<string>(grant.authority.scopes.map(canonicalScopeKey))
  const contextScopeKeys = new Set<string>(context.resourceScopes.map(canonicalScopeKey))
  if (grantScopeKeys.size !== contextScopeKeys.size) return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "resourceScopes 与 grant scopes 不一致")
  for (const key of grantScopeKeys) if (!contextScopeKeys.has(key)) return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "resourceScopes 缺少 scope: " + key)

  if (context.issuedAt !== grant.authority.issuedAt || context.expiresAt !== grant.authority.expiresAt) {
    return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context 时间字段与 grant 不一致")
  }
  if (context.policyProvenance !== grant.authority.policyProvenance) return authorityValidationError("CONTEXT_AUTHORITY_MISMATCH", "context.policyProvenance 与 grant 不一致")
  if (!ENFORCEMENT_CLASSES.includes(context.enforcementClass)) return authorityValidationError("MALFORMED_GRANT", "未知 enforcementClass: " + String(context.enforcementClass))
  if (!nonEmptyString(context.runtimeId)) return authorityValidationError("MALFORMED_GRANT", "runtimeId 必须是非空字符串")
  return { ok: true }
}