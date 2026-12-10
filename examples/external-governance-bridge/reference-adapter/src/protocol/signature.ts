import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { sha256Hex } from "./canonicalize"

export const HEADER_KEY_ID = "x-dcos-key-id"
export const HEADER_TIMESTAMP = "x-dcos-timestamp"
export const HEADER_NONCE = "x-dcos-nonce"
export const HEADER_SIGNATURE = "x-dcos-signature"

/** Printable ASCII U+0021-U+007E (no whitespace), length >= 16 */
export const PRINTABLE_ASCII_NONCE_RE = /^[\x21-\x7e]{16,}$/

export type KeyStatus = "active" | "retiring" | "revoked"

export interface KeyRingEntry {
  keyId: string
  secret: string
  status: KeyStatus
}

export class KeyRing {
  private readonly keys = new Map<string, KeyRingEntry>()

  constructor(initialKeys: KeyRingEntry[]) {
    for (const entry of initialKeys) {
      this.keys.set(entry.keyId, { ...entry })
    }
  }

  getActiveKey(): KeyRingEntry {
    for (const entry of this.keys.values()) {
      if (entry.status === "active") return { ...entry }
    }
    throw new Error("KeyRing has no active signing key")
  }

  getVerifiableKey(keyId: string): KeyRingEntry | null {
    const entry = this.keys.get(keyId)
    if (!entry) return null
    if (entry.status === "active" || entry.status === "retiring") {
      return { ...entry }
    }
    return null
  }

  /**
   * Smoothly rotate: demotes current active key(s) to "retiring" and installs
   * the new key as "active".
   */
  rotate(newKeyId: string, newSecret: string): void {
    for (const [id, entry] of this.keys.entries()) {
      if (entry.status === "active") {
        this.keys.set(id, { ...entry, status: "retiring" })
      }
    }
    this.keys.set(newKeyId, { keyId: newKeyId, secret: newSecret, status: "active" })
  }

  revoke(keyId: string): void {
    const existing = this.keys.get(keyId)
    if (existing) {
      this.keys.set(keyId, { ...existing, status: "revoked" })
    }
  }

  listKeys(): KeyRingEntry[] {
    return Array.from(this.keys.values()).map((entry) => ({ ...entry }))
  }
}

export interface CanonicalSigningInput {
  method: string
  pathWithQuery: string
  keyId: string
  timestamp: string
  nonce: string
  rawBody: string | Buffer
}

export function buildCanonicalSigningString(input: CanonicalSigningInput): string {
  const method = input.method.toUpperCase()
  const bodyHash = sha256Hex(input.rawBody)
  return [
    method,
    input.pathWithQuery,
    input.keyId,
    input.timestamp,
    input.nonce,
    bodyHash,
  ].join("\n")
}

export function computeHmacHex(secret: string, canonicalString: string): string {
  return createHmac("sha256", secret).update(canonicalString, "utf8").digest("hex")
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false
  if (a.length !== b.length || a.length === 0) return false
  const bufA = Buffer.from(a, "utf8")
  const bufB = Buffer.from(b, "utf8")
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export type SignedHeaders = {
  [HEADER_KEY_ID]: string
  [HEADER_TIMESTAMP]: string
  [HEADER_NONCE]: string
  [HEADER_SIGNATURE]: string
}

export function signRequest(params: {
  keyRing: KeyRing
  method: string
  pathWithQuery: string
  rawBody: string | Buffer
  timestampMs?: number
  nonce?: string
  keyId?: string
}): SignedHeaders {
  const key = params.keyId
    ? params.keyRing.getVerifiableKey(params.keyId)
    : params.keyRing.getActiveKey()
  if (!key) {
    throw new Error(`Signing key not available: ${params.keyId ?? "<active>"}`)
  }
  const timestamp = String(params.timestampMs ?? Date.now())
  const nonce = params.nonce ?? randomBytes(16).toString("hex")
  const canonical = buildCanonicalSigningString({
    method: params.method,
    pathWithQuery: params.pathWithQuery,
    keyId: key.keyId,
    timestamp,
    nonce,
    rawBody: params.rawBody,
  })
  const signature = computeHmacHex(key.secret, canonical)
  return {
    [HEADER_KEY_ID]: key.keyId,
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: signature,
  }
}

export type SignatureVerifyResult =
  | {
      ok: true
      keyId: string
      timestampMs: number
      nonce: string
    }
  | {
      ok: false
      statusCode: number
      errorCode: "ERR_INVALID_SIGNATURE" | "ERR_TIMESTAMP_SKEW"
      message: string
    }

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const direct = headers[name] ?? headers[name.toLowerCase()]
  if (Array.isArray(direct)) return direct[0]
  return direct
}

export function verifyRequestSignature(params: {
  keyRing: KeyRing
  method: string
  pathWithQuery: string
  rawBody: string | Buffer
  headers: Record<string, string | string[] | undefined>
  nowMs?: number
  maxClockSkewMs?: number
}): SignatureVerifyResult {
  const keyId = readHeader(params.headers, HEADER_KEY_ID)
  const timestampRaw = readHeader(params.headers, HEADER_TIMESTAMP)
  const nonce = readHeader(params.headers, HEADER_NONCE)
  const signature = readHeader(params.headers, HEADER_SIGNATURE)

  // 1. Auth header presence
  if (!keyId || !timestampRaw || !nonce || !signature) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: "ERR_INVALID_SIGNATURE",
      message: "Missing required DCOS authentication headers",
    }
  }

  // 2. Nonce format: printable ASCII U+0021-U+007E, length >= 16 (checked before key_id / timestamp / HMAC)
  if (!PRINTABLE_ASCII_NONCE_RE.test(nonce)) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: "ERR_INVALID_SIGNATURE",
      message: "X-DCOS-Nonce must be printable ASCII (U+0021-U+007E) with length >= 16",
    }
  }

  // 3. key_id lookup
  const key = params.keyRing.getVerifiableKey(keyId)
  if (!key) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: "ERR_INVALID_SIGNATURE",
      message: `Unknown or revoked key_id: ${keyId}`,
    }
  }

  // 4. Timestamp window
  const timestampMs = Number(timestampRaw)
  if (!Number.isFinite(timestampMs)) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: "ERR_TIMESTAMP_SKEW",
      message: "Invalid X-DCOS-Timestamp header",
    }
  }

  const nowMs = params.nowMs ?? Date.now()
  const maxSkew = params.maxClockSkewMs ?? 300_000
  if (Math.abs(nowMs - timestampMs) > maxSkew) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: "ERR_TIMESTAMP_SKEW",
      message: `Timestamp outside allowed skew window (${maxSkew}ms)`,
    }
  }

  const canonical = buildCanonicalSigningString({
    method: params.method,
    pathWithQuery: params.pathWithQuery,
    keyId,
    timestamp: timestampRaw,
    nonce,
    rawBody: params.rawBody,
  })
  const expectedSignature = computeHmacHex(key.secret, canonical)

  if (!constantTimeHexEqual(signature.toLowerCase(), expectedSignature.toLowerCase())) {
    return {
      ok: false,
      statusCode: 401,
      errorCode: "ERR_INVALID_SIGNATURE",
      message: "HMAC signature verification failed",
    }
  }

  return {
    ok: true,
    keyId,
    timestampMs,
    nonce,
  }
}
