import { CanonicalizeError, computeActionDigest } from "./canonicalize"
import { constantTimeHexEqual, KeyRing, verifyRequestSignature } from "./signature"

export interface PreconditionSpec {
  type: string
  [key: string]: unknown
}

export interface BridgeAction {
  type: "write_file" | "append_file" | "set_service_status"
  path?: string
  content?: string
  service_name?: string
  status?: "healthy" | "degraded" | "stopped"
  [key: string]: unknown
}

export interface ReleasePayload {
  proposal_id: string
  hold_id: string | null
  release_id: string
  system_id: string
  audience: string
  target_resource: string
  action: BridgeAction
  action_digest: string
  preconditions: PreconditionSpec[]
  expires_at: string
  key_id: string
  receipt_url: string
}

export type ReleaseState =
  | "RELEASED"
  | "EXECUTING"
  | "EXECUTED"
  | "EXEC_FAILED"
  | "STALE_REJECTED"
  | "RECONCILIATION_REQUIRED"

export interface ExecutionEvidence {
  execution_count: number
  file_path?: string
  file_sha256?: string
  mtime_ms?: number
  service_name?: string
  service_status?: string
  failed_precondition?: {
    type: string
    reason: string
  }
}

export interface ExecutionLedgerEntry {
  release_id: string
  proposal_id: string
  hold_id: string | null
  system_id: string
  action_digest: string
  executed_at: string
  evidence: ExecutionEvidence
}

export interface ReceiptPayload {
  release_id: string
  proposal_id: string
  hold_id: string | null
  system_id: string
  state: Exclude<ReleaseState, "RELEASED" | "RECONCILIATION_REQUIRED">
  action_digest: string
  executed_at: string
  error_code: string | null
  error_message: string | null
  evidence: ExecutionEvidence
}

export interface ReleaseRecord {
  release_id: string
  proposal_id: string
  hold_id: string | null
  system_id: string
  audience: string
  target_resource: string
  action_digest: string
  key_id: string
  state: ReleaseState
  accepted_at: string
  updated_at: string
  reconciliation_required?: boolean
  recovered_from_crash?: boolean
  receipt?: ReceiptPayload
}

export type ReleaseVerificationResult =
  | {
      ok: true
      release: ReleasePayload
      nonce: string
      keyId: string
    }
  | {
      ok: false
      statusCode: number
      errorCode:
        | "ERR_INVALID_PAYLOAD"
        | "ERR_INVALID_SIGNATURE"
        | "ERR_TIMESTAMP_SKEW"
        | "ERR_RELEASE_EXPIRED"
        | "ERR_AUDIENCE_MISMATCH"
        | "ERR_SYSTEM_MISMATCH"
        | "ERR_ACTION_DIGEST_MISMATCH"
      message: string
    }

function isReleasePayload(value: unknown): value is ReleasePayload {
  if (!value || typeof value !== "object") return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.proposal_id === "string" &&
    (obj.hold_id === null || typeof obj.hold_id === "string") &&
    typeof obj.release_id === "string" &&
    typeof obj.system_id === "string" &&
    typeof obj.audience === "string" &&
    typeof obj.target_resource === "string" &&
    typeof obj.action_digest === "string" &&
    typeof obj.expires_at === "string" &&
    typeof obj.key_id === "string" &&
    typeof obj.receipt_url === "string" &&
    typeof obj.action === "object" &&
    obj.action !== null &&
    Array.isArray(obj.preconditions)
  )
}

/**
 * Pure cryptographic and envelope validation for a Release request.
 * Does NOT mutate nonces.json or releases.json; callers must commit both
 * atomically via IdempotencyStore.acceptReleaseWithNonce().
 */
export function verifyReleaseRequest(params: {
  keyRing: KeyRing
  expectedSystemId: string
  expectedAudience: string
  method: string
  pathWithQuery: string
  rawBody: string
  headers: Record<string, string | string[] | undefined>
  nowMs?: number
  maxClockSkewMs?: number
}): ReleaseVerificationResult {
  const nowMs = params.nowMs ?? Date.now()

  // 1. Verify HMAC signature, KeyRing status, and timestamp window
  const sig = verifyRequestSignature({
    keyRing: params.keyRing,
    method: params.method,
    pathWithQuery: params.pathWithQuery,
    rawBody: params.rawBody,
    headers: params.headers,
    nowMs,
    maxClockSkewMs: params.maxClockSkewMs,
  })
  if (!sig.ok) {
    return sig
  }

  // 2. Parse & structurally validate Release payload
  let parsed: unknown
  try {
    parsed = JSON.parse(params.rawBody)
  } catch {
    return {
      ok: false,
      statusCode: 400,
      errorCode: "ERR_INVALID_PAYLOAD",
      message: "Request body is not valid JSON",
    }
  }
  if (!isReleasePayload(parsed)) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: "ERR_INVALID_PAYLOAD",
      message: "Missing required Release credential fields",
    }
  }

  // 3. Enforce key_id binding between signed header and credential body
  if (parsed.key_id !== sig.keyId) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: "ERR_INVALID_SIGNATURE",
      message: `Release key_id (${parsed.key_id}) does not match X-DCOS-Key-Id (${sig.keyId})`,
    }
  }

  // 4. Check Release expiration
  const expiresAtMs = Date.parse(parsed.expires_at)
  if (!Number.isFinite(expiresAtMs) || nowMs > expiresAtMs) {
    return {
      ok: false,
      statusCode: 410,
      errorCode: "ERR_RELEASE_EXPIRED",
      message: `Release ${parsed.release_id} expired at ${parsed.expires_at}`,
    }
  }

  // 5. Enforce audience & system_id strong bindings
  if (parsed.audience !== params.expectedAudience) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: "ERR_AUDIENCE_MISMATCH",
      message: `Audience mismatch: expected ${params.expectedAudience}, got ${parsed.audience}`,
    }
  }
  if (parsed.system_id !== params.expectedSystemId) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: "ERR_SYSTEM_MISMATCH",
      message: `System ID mismatch: expected ${params.expectedSystemId}, got ${parsed.system_id}`,
    }
  }

  // 6. Recompute canonical action_digest (enforcing §5.3 safe integer & lone-surrogate rules) and compare in constant time
  let recomputedDigest: string
  try {
    recomputedDigest = computeActionDigest(parsed.action)
  } catch (err) {
    if (err instanceof CanonicalizeError) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: "ERR_INVALID_PAYLOAD",
        message: err.message,
      }
    }
    throw err
  }
  if (!constantTimeHexEqual(recomputedDigest, parsed.action_digest)) {
    return {
      ok: false,
      statusCode: 422,
      errorCode: "ERR_ACTION_DIGEST_MISMATCH",
      message: `Action digest mismatch: expected ${parsed.action_digest}, computed ${recomputedDigest}`,
    }
  }

  return {
    ok: true,
    release: parsed,
    nonce: sig.nonce,
    keyId: sig.keyId,
  }
}
