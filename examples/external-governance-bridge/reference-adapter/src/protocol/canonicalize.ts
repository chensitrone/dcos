import { createHash } from "node:crypto"

export class CanonicalizeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CanonicalizeError"
  }
}

export function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true
      const next = str.charCodeAt(i + 1)
      if (next < 0xdc00 || next > 0xdfff) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function assertValidString(str: string): void {
  if (hasLoneSurrogate(str)) {
    throw new CanonicalizeError("Lone UTF-16 surrogate is not allowed in canonical JSON")
  }
}

/**
 * Deterministically serialize a JSON-compatible value per Bridge v1.0-rc1 §5.3:
 * - Safe integers within ±(2^53 - 1) only (rejects floats, -0, NaN, Infinity, unsafe ints)
 * - No HTML escaping (< > & emitted verbatim); U+2028/U+2029 emitted as raw UTF-8
 * - Lone UTF-16 surrogates rejected
 * - Object keys sorted in ascending UTF-16 code unit order
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) return "null"
  const valueType = typeof value
  if (valueType === "boolean") {
    return JSON.stringify(value)
  }
  if (valueType === "string") {
    assertValidString(value as string)
    return JSON.stringify(value)
  }
  if (valueType === "number") {
    const num = value as number
    if (!Number.isSafeInteger(num) || Object.is(num, -0)) {
      throw new CanonicalizeError(
        `Only safe integers within ±(2^53 - 1) are allowed in action payload (got ${Object.is(num, -0) ? "-0" : String(num)})`,
      )
    }
    return String(num)
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? "null" : canonicalizeJson(item)))
    return `[${items.join(",")}]`
  }
  if (valueType === "object") {
    const obj = value as Record<string, unknown>
    // Array.prototype.sort() compares UTF-16 code units in ascending order (RFC 8785 JCS)
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
    const pairs = keys.map((k) => {
      assertValidString(k)
      return `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`
    })
    return `{${pairs.join(",")}}`
  }
  throw new CanonicalizeError(`Unsupported value type in canonicalizeJson: ${valueType}`)
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex")
}

export function computeActionDigest(action: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJson(action))}`
}
