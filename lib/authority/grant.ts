/**
 * DCOS-AUTHORITY-PRIMITIVES-1 — TASKS 6/8.
 * Immutable grant factory (deep-frozen by construction), lifecycle transitions
 * (renewal ≠ replay), and ExecutionAuthorityContext derivation.
 * No persistence, no admission, no dispatch/runtime wiring.
 */
import { authorityDigest } from "./digest"
import { canonicalScopeKey, isCanonicalRelativePath } from "./path"
import {
  AUTHORITY_CAPABILITY_SET,
  ENFORCEMENT_CLASSES,
  GRANT_LIFECYCLE_STATES,
  type AuthorityCapability,
  type AuthorityScope,
  type AuthorityValidationErrorCode,
  type EnforcementClass,
  type ExecutionAuthorityContext,
  type GrantLifecycle,
  type GrantLifecycleState,
  type GrantLifecycleTransition,
  type WorkspaceAuthorityGrant,
  type WorkspaceGrantAuthority,
} from "./types"
import { authorityValidationError, isValidTimestamp, validateGrantAuthorityPayload } from "./validators"

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/** Canonical capability set: dedupe + deterministic order (set semantics). */
export function canonicalizeCapabilities(
  capabilities: readonly unknown[],
): { ok: true; capabilities: AuthorityCapability[] } | { ok: false; code: AuthorityValidationErrorCode; detail: string } {
  if (!Array.isArray(capabilities)) return authorityValidationError("MALFORMED_GRANT", "capabilities 必须是数组")
  if (capabilities.length === 0) {
    return authorityValidationError("NO_CAPABILITY", "新 issuance 拒绝空 capability 集(redesign 语义:拒绝 NONE)")
  }
  const seen = new Set<AuthorityCapability>()
  for (const capability of capabilities) {
    if (typeof capability !== "string" || !AUTHORITY_CAPABILITY_SET.has(capability)) {
      return authorityValidationError("UNKNOWN_CAPABILITY", "未知 capability: " + String(capability))
    }
    seen.add(capability as AuthorityCapability)
  }
  return { ok: true, capabilities: [...seen].sort() }
}

/** Canonical scope set: shape-validated, dedupe by canonical key, deterministic order. */
export function canonicalizeScopes(
  scopes: readonly unknown[],
): { ok: true; scopes: AuthorityScope[] } | { ok: false; code: AuthorityValidationErrorCode; detail: string } {
  if (!Array.isArray(scopes)) return authorityValidationError("MALFORMED_SCOPE", "scopes 必须是数组")
  const byKey = new Map<string, AuthorityScope>()
  for (const scope of scopes) {
    if (!scope || typeof scope !== "object") return authorityValidationError("MALFORMED_SCOPE", "scope 必须是 AuthorityScope 对象")
    const candidate = scope as { kind?: string; path?: unknown; prefix?: unknown }
    let parsed: AuthorityScope | null = null
    if (candidate.kind === "repository-wide") {
      parsed = { kind: "repository-wide" }
    } else if (candidate.kind === "file" && typeof candidate.path === "string" && isCanonicalRelativePath(candidate.path)) {
      parsed = { kind: "file", path: candidate.path }
    } else if (candidate.kind === "directory" && typeof candidate.prefix === "string" && isCanonicalRelativePath(candidate.prefix)) {
      parsed = { kind: "directory", prefix: candidate.prefix }
    } else {
      return authorityValidationError("MALFORMED_SCOPE", "非法 scope 结构")
    }
    byKey.set(canonicalScopeKey(parsed), parsed)
  }
  const scopesOut = [...byKey.values()]
  scopesOut.sort((a, b) => canonicalScopeKey(a).localeCompare(canonicalScopeKey(b)))
  return { ok: true, scopes: scopesOut }
}

export type CreateWorkspaceAuthorityGrantInput = {
  grantId: string
  requestKey: string
  authority: WorkspaceGrantAuthority
}

export type CreateGrantResult =
  | { ok: true; grant: WorkspaceAuthorityGrant }
  | { ok: false; code: AuthorityValidationErrorCode; detail: string }

/**
 * Immutable grant construction: canonicalizes capability/scope sets, validates
 * the payload, computes the authority-only digest, then deep-freezes everything.
 * grantId is a separate server-assigned instance id; requestKey is the
 * issuance idempotency key — they must differ.
 */
export function createWorkspaceAuthorityGrant(input: CreateWorkspaceAuthorityGrantInput): CreateGrantResult {
  const capabilitiesCheck = canonicalizeCapabilities(input.authority.capabilities)
  if (!capabilitiesCheck.ok) return capabilitiesCheck
  const scopesCheck = canonicalizeScopes(input.authority.scopes)
  if (!scopesCheck.ok) return scopesCheck
  if (typeof input.grantId !== "string" || input.grantId.length === 0) {
    return authorityValidationError("MALFORMED_GRANT", "grantId 必须是非空字符串")
  }
  if (typeof input.requestKey !== "string" || input.requestKey.length === 0) {
    return authorityValidationError("MALFORMED_GRANT", "requestKey 必须是非空字符串")
  }
  if (input.grantId === input.requestKey) {
    return authorityValidationError("IDEMPOTENCY_KEY_COLLISION", "requestKey 不得等于 grantId(idempotencyKey != grantId)")
  }

  const canonicalAuthority: WorkspaceGrantAuthority = {
    principal: { ...input.authority.principal },
    actorId: input.authority.actorId,
    repository: { ...input.authority.repository },
    worktree: { ...input.authority.worktree },
    capabilities: capabilitiesCheck.capabilities,
    scopes: scopesCheck.scopes,
    issuedAt: input.authority.issuedAt,
    expiresAt: input.authority.expiresAt,
    policyProvenance: input.authority.policyProvenance,
  }
  const payloadCheck = validateGrantAuthorityPayload(canonicalAuthority)
  if (!payloadCheck.ok) return payloadCheck

  const authority = deepFreeze(canonicalAuthority)
  const grant = deepFreeze({
    version: 1 as const,
    grantId: input.grantId,
    requestKey: input.requestKey,
    authorityDigest: authorityDigest(authority),
    authority,
  })
  return { ok: true, grant }
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

export type CreateGrantLifecycleResult =
  | { ok: true; lifecycle: GrantLifecycle }
  | { ok: false; code: AuthorityValidationErrorCode; detail: string }

/** Creates an immutable lifecycle record. Only 'active' → terminal transitions. */
export function createGrantLifecycle(
  grantId: string,
  state: GrantLifecycleState,
  updatedAt: string,
  fields: { reason?: string; supersededByGrantId?: string; revokedBy?: string } = {},
): CreateGrantLifecycleResult {
  if (typeof grantId !== "string" || grantId.length === 0) {
    return authorityValidationError("MALFORMED_GRANT", "grantId 必须是非空字符串")
  }
  if (!GRANT_LIFECYCLE_STATES.includes(state)) {
    return authorityValidationError("MALFORMED_GRANT", "未知 lifecycle state: " + String(state))
  }
  if (!isValidTimestamp(updatedAt)) return authorityValidationError("INVALID_TIMESTAMP", "updatedAt 必须是合法 ISO UTC 时间")
  if (state === "superseded" && (typeof fields.supersededByGrantId !== "string" || fields.supersededByGrantId.length === 0)) {
    return authorityValidationError("MALFORMED_GRANT", "superseded 必须携带 supersededByGrantId")
  }
  if (state === "revoked" && (typeof fields.revokedBy !== "string" || fields.revokedBy.length === 0)) {
    return authorityValidationError("MALFORMED_GRANT", "revoked 必须携带 revokedBy")
  }
  const lifecycle = deepFreeze({
    version: 1 as const,
    grantId,
    state,
    updatedAt,
    ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
    ...(fields.supersededByGrantId !== undefined ? { supersededByGrantId: fields.supersededByGrantId } : {}),
    ...(fields.revokedBy !== undefined ? { revokedBy: fields.revokedBy } : {}),
  })
  return { ok: true, lifecycle }
}

/**
 * Pure lifecycle transition: returns a NEW lifecycle, never mutates the input.
 * Renewal path = supersede to a new grantId; replay path = same idempotency
 * key returning the SAME grant instance (persistence layer concern, not here).
 */
export function transitionGrantLifecycle(
  current: GrantLifecycle,
  event: GrantLifecycleTransition,
): CreateGrantLifecycleResult {
  if (!current || current.state !== "active") {
    return authorityValidationError("MALFORMED_GRANT", "只有 active lifecycle 可以 transition;当前: " + (current?.state ?? "missing"))
  }
  if (!isValidTimestamp(event.at)) return authorityValidationError("INVALID_TIMESTAMP", "event.at 必须是合法 ISO UTC 时间")
  if (event.type === "supersede") {
    if (typeof event.supersededByGrantId !== "string" || event.supersededByGrantId.length === 0 || event.supersededByGrantId === current.grantId) {
      return authorityValidationError("MALFORMED_GRANT", "supersede 必须携带不同的 supersededByGrantId")
    }
    return createGrantLifecycle(current.grantId, "superseded", event.at, {
      reason: event.reason,
      supersededByGrantId: event.supersededByGrantId,
    })
  }
  if (event.type === "revoke") {
    if (typeof event.revokedBy !== "string" || event.revokedBy.length === 0) {
      return authorityValidationError("MALFORMED_GRANT", "revoke 必须携带 revokedBy")
    }
    return createGrantLifecycle(current.grantId, "revoked", event.at, { reason: event.reason, revokedBy: event.revokedBy })
  }
  return createGrantLifecycle(current.grantId, "expired", event.at, { reason: event.reason })
}

// ---------------------------------------------------------------------------
// ExecutionAuthorityContext
// ---------------------------------------------------------------------------

export type CreateExecutionAuthorityContextInput = {
  grant: WorkspaceAuthorityGrant
  executionId: string
  runtimeId: string
  enforcementClass: EnforcementClass
}

export type CreateExecutionAuthorityContextResult =
  | { ok: true; context: ExecutionAuthorityContext }
  | { ok: false; code: AuthorityValidationErrorCode; detail: string }

/**
 * Derives the execution-time context from the grant ONLY. There is no field
 * for requested capabilities — the context contains only effective authority.
 */
export function createExecutionAuthorityContext(input: CreateExecutionAuthorityContextInput): CreateExecutionAuthorityContextResult {
  const grant = input.grant
  if (typeof input.executionId !== "string" || input.executionId.length === 0) {
    return authorityValidationError("MALFORMED_GRANT", "executionId 必须是非空字符串")
  }
  if (typeof input.runtimeId !== "string" || input.runtimeId.length === 0) {
    return authorityValidationError("MALFORMED_GRANT", "runtimeId 必须是非空字符串")
  }
  if (!ENFORCEMENT_CLASSES.includes(input.enforcementClass)) {
    return authorityValidationError("MALFORMED_GRANT", "未知 enforcementClass: " + String(input.enforcementClass))
  }
  if (input.executionId === grant.grantId) {
    return authorityValidationError("GRANT_EXECUTION_COLLISION", "executionId 不得等于 grantId(grantId != executionId)")
  }
  if (authorityDigest(grant.authority) !== grant.authorityDigest) {
    return authorityValidationError("DIGEST_MISMATCH", "authority digest 与 authority payload 不一致")
  }
  const context = deepFreeze({
    version: 1 as const,
    executionId: input.executionId,
    grantId: grant.grantId,
    authorityDigest: grant.authorityDigest,
    requestKey: grant.requestKey,
    principalId: grant.authority.principal.principalId,
    actorId: grant.authority.actorId,
    repository: grant.authority.repository,
    worktree: grant.authority.worktree,
    effectiveCapabilities: grant.authority.capabilities,
    resourceScopes: grant.authority.scopes,
    issuedAt: grant.authority.issuedAt,
    expiresAt: grant.authority.expiresAt,
    policyProvenance: grant.authority.policyProvenance,
    runtimeId: input.runtimeId,
    enforcementClass: input.enforcementClass,
  })
  return { ok: true, context }
}