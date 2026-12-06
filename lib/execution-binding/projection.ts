/**
 * DCOS-AUTHORITY-EXECUTION-BINDING-PHASE-C-1
 * CapabilityProjection — the ONLY authority surface a runtime receives.
 *
 * - Runtime NEVER receives the WorkspaceAuthorityGrant or the full
 *   ExecutionAuthorityContext; it receives this narrowing-only projection.
 * - Projection is derived server-side from the context's EFFECTIVE authority.
 * - Structurally incapable of expansion: every allowed capability and scope
 *   originates from context.effectiveCapabilities / context.resourceScopes;
 *   anything else requested by a narrowing input is simply absent.
 * - Empty projection is a DENY, never an empty overlay.
 */
import { canonicalScopeKey } from "@/lib/authority/path"
import type { AuthorityCapability, AuthorityScope, ExecutionAuthorityContext } from "@/lib/authority/types"

export const CAPABILITY_PROJECTION_VERSION = "v1" as const

export type ProjectionCapability = {
  capability: AuthorityCapability
  allowedScopes: readonly AuthorityScope[]
}

export type CapabilityProjection = {
  version: typeof CAPABILITY_PROJECTION_VERSION
  /** Immutable grant instance identity — verbatim from the context. */
  authorityGrantId: string
  /** Immutable authority semantic digest — verbatim from the context. */
  authorityDigest: string
  /** All effective (granted) capabilities, for runtime capability allowlisting. */
  effectiveCapabilities: readonly AuthorityCapability[]
  /** Narrowed per-capability allowlist with allowed resource scopes. */
  allowed: readonly ProjectionCapability[]
  /** Capabilities excluded by narrowing (never silently dropped). */
  deniedCapabilities: readonly { capability: AuthorityCapability; reason: string }[]
  /** Human/audit reason for this projection. */
  reason: string
  /** Projection may only narrow granted authority. */
  overlayRole: "defense-in-depth-narrowing"
}

export type ProjectionNarrowingInput = {
  /** Subset of granted capabilities; anything outside the grant is ignored (never added). */
  allowedCapabilities?: readonly AuthorityCapability[]
  /** Per-capability scope narrowing; returning false removes the scope. */
  scopeFilter?: (capability: AuthorityCapability, scope: AuthorityScope) => boolean
}

export type ProjectionResult =
  | { ok: true; projection: CapabilityProjection }
  | { ok: false; code: "MALFORMED_CONTEXT" | "EMPTY_PROJECTION"; detail: string }

function denyProjection(code: Extract<ProjectionResult, { ok: false }>["code"], detail: string): ProjectionResult {
  return { ok: false, code, detail }
}

export function buildCapabilityProjection(input: {
  context: ExecutionAuthorityContext
  narrowing?: ProjectionNarrowingInput
  reason?: string
}): ProjectionResult {
  const context = input.context
  if (!context || typeof context !== "object" || context.version !== 1) {
    return denyProjection("MALFORMED_CONTEXT", "ExecutionAuthorityContext 缺失或 version 非法")
  }
  if (
    typeof context.grantId !== "string" || context.grantId.length === 0 ||
    typeof context.authorityDigest !== "string" || context.authorityDigest.length === 0 ||
    typeof context.executionId !== "string" || context.executionId.length === 0
  ) {
    return denyProjection("MALFORMED_CONTEXT", "context 缺少 grantId/authorityDigest/executionId")
  }
  if (!Array.isArray(context.effectiveCapabilities) || context.effectiveCapabilities.length === 0) {
    return denyProjection("MALFORMED_CONTEXT", "context 无 effective capability(NONE 不得进入 runtime boundary)")
  }
  const narrowing = input.narrowing
  const allowSet = narrowing?.allowedCapabilities ? new Set<string>(narrowing.allowedCapabilities) : null
  const allowed: ProjectionCapability[] = []
  const denied: Array<{ capability: AuthorityCapability; reason: string }> = []

  for (const capability of context.effectiveCapabilities) {
    if (allowSet && !allowSet.has(capability)) {
      denied.push({ capability, reason: "excluded by narrowing allowlist" })
      continue
    }
    const scopes = context.resourceScopes.filter((scope) => !narrowing?.scopeFilter || narrowing.scopeFilter(capability, scope))
    if (capability === "filesystem.read" || capability === "filesystem.write") {
      if (scopes.length === 0) {
        denied.push({ capability, reason: "no allowed scope after narrowing" })
        continue
      }
    }
    // process.execute / network.connect carry no resource-scope semantics in the
    // current contract (contract vocabulary only; enforcement scope unresolved).
    const sortedScopes = [...scopes].sort((a, b) => canonicalScopeKey(a).localeCompare(canonicalScopeKey(b)))
    allowed.push({ capability, allowedScopes: sortedScopes })
  }

  if (allowed.length === 0) {
    return denyProjection("EMPTY_PROJECTION", "projection 为空 = deny;空 overlay 永不视为授权")
  }

  return {
    ok: true,
    projection: {
      version: CAPABILITY_PROJECTION_VERSION,
      authorityGrantId: context.grantId,
      authorityDigest: context.authorityDigest,
      effectiveCapabilities: [...context.effectiveCapabilities],
      allowed,
      deniedCapabilities: denied,
      reason: input.reason ?? "defense-in-depth-narrowing(effective authority only)",
      overlayRole: "defense-in-depth-narrowing",
    },
  }
}