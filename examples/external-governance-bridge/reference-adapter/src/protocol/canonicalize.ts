import { createHash } from "node:crypto"

/**
 * Deterministically serialize a JSON-compatible value with recursively sorted
 * object keys and no insignificant whitespace.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) return "null"
  const valueType = typeof value
  if (valueType === "boolean" || valueType === "string") {
    return JSON.stringify(value)
  }
  if (valueType === "number") {
    if (!Number.isFinite(value as number)) {
      throw new Error("Cannot canonicalize non-finite number")
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? "null" : canonicalizeJson(item)))
    return `[${items.join(",")}]`
  }
  if (valueType === "object") {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
    const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`)
    return `{${pairs.join(",")}}`
  }
  throw new Error(`Unsupported value type in canonicalizeJson: ${valueType}`)
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex")
}

export function computeActionDigest(action: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJson(action))}`
}
