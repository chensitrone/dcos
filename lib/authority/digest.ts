/**
 * DCOS-AUTHORITY-PRIMITIVES-1 — TASK 10 (hardened per Human Review).
 * Pure AUTHORITY digest over canonical immutable-authority bytes (SHA-256).
 *
 * Identity semantics (frozen):
 * - authorityDigest identifies immutable AUTHORITY SEMANTICS.
 * - It MUST NOT be used as grant instance identity. Unique grant instance
 *   identity is grantId ONLY.
 * - Any execution binding must bind BOTH grantId and authorityDigest.
 * - NEVER infer "same grant instance" from authorityDigest equality.
 * - grantId / requestKey / lifecycle are excluded by design.
 * - Never contains secrets, mutable runtime state, lifecycle.updatedAt or
 *   execution results: input is exactly the immutable authority payload.
 */
import { createHash } from "node:crypto"
import { canonicalAuthorityPayload } from "./canonical"
import type { WorkspaceGrantAuthority } from "./types"

/** Semantic digest of an immutable authority payload (grantId/requestKey/lifecycle excluded). */
export function authorityDigest(payload: WorkspaceGrantAuthority): string {
  return createHash("sha256").update(canonicalAuthorityPayload(payload), "utf8").digest("hex")
}

/** Digest over caller-provided canonical bytes. */
export function digestBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function isWellFormedDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}
