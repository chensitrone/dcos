/**
 * DCOS-AUTHORITY-PRIMITIVES-1 — TASK 9 (hardened per Human Review).
 * Deterministic canonical serialization.
 *
 * Contract:
 * - Objects: keys sorted lexicographically; undefined values omitted; null kept.
 * - Arrays: ORDER PRESERVED, each element recursively canonicalized. The generic
 *   serializer NEVER assumes an array is a set — array order can be
 *   security-significant (e.g. policyChain precedence) and must be preserved.
 * - Set-valued domain fields (capabilities, resource scopes) are normalized at
 *   the DOMAIN layer (canonicalizeCapabilities / canonicalizeScopes in grant.ts:
 *   dedupe + deterministic sort) BEFORE serialization. The serializer does not
 *   sort arrays on their behalf.
 * - Digest input = canonical UTF-8 bytes of the WorkspaceGrantAuthority payload
 *   (exactly: principal, actorId, repository, worktree, capabilities, scopes,
 *   issuedAt, expiresAt, policyProvenance).
 * - grantId / requestKey / GrantLifecycle / executionId NEVER enter the digest.
 * - Ordinary JSON.stringify insertion order is NOT part of any security contract.
 */
import type { WorkspaceGrantAuthority } from "./types"

export function canonicalStringify(value: unknown): string {
  if (value === null) return "null"
  const type = typeof value
  if (type === "string" || type === "number" || type === "boolean") return JSON.stringify(value)
  if (Array.isArray(value)) {
    return "[" + value.map((element) => {
      if (element === undefined) throw new Error("authority canonical serialization: array 不允许 undefined")
      return canonicalStringify(element)
    }).join(",") + "]"
  }
  if (type === "object") {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort()
    return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalStringify(record[key])).join(",") + "}"
  }
  throw new Error("authority canonical serialization: unsupported value type " + type)
}

/** Canonical string of a grant authority payload (digest input). */
export function canonicalAuthorityPayload(payload: WorkspaceGrantAuthority): string {
  return canonicalStringify(payload)
}
