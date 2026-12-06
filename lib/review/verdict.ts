import type { ReviewVerdict, ReviewVerdictName } from "@/lib/review/types"

const MAX_TEXT_LENGTH = 2_000
const MAX_LIST_LENGTH = 50
const VERDICTS = new Set<ReviewVerdictName>(["approved", "needs-revision", "rejected", "escalated"])
const SEVERITIES = new Set<ReviewVerdict["risks"][number]["severity"]>(["high", "medium", "low"])
const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/

type JsonObject = Record<string, unknown>

export class ReviewVerdictParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ReviewVerdictParseError"
  }
}

function fail(message: string): never {
  throw new ReviewVerdictParseError(message)
}

function objectAt(value: unknown, location: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${location} 必须是对象。`)
  return value as JsonObject
}

function exactKeysAt(value: JsonObject, required: readonly string[], optional: readonly string[], location: string): void {
  const allowed = new Set([...required, ...optional])
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) fail(`${location}.${key} 是必填字段。`)
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${location}.${key} 是未知字段。`)
  }
}

function textAt(value: unknown, location: string): string {
  if (typeof value !== "string" || value.length === 0) fail(`${location} 必须是非空字符串。`)
  if (value.length > MAX_TEXT_LENGTH) fail(`${location} 超过 ${MAX_TEXT_LENGTH} 字符。`)
  if (FORBIDDEN_CHARS.test(value)) fail(`${location} 含控制字符或 U+FFFD。`)
  return value
}

function optionalTextAt(value: unknown, location: string): string | undefined {
  return value === undefined ? undefined : textAt(value, location)
}

function listAt(value: unknown, location: string): unknown[] {
  if (!Array.isArray(value)) fail(`${location} 必须是数组。`)
  if (value.length > MAX_LIST_LENGTH) fail(`${location} 最多允许 ${MAX_LIST_LENGTH} 项。`)
  return value
}

function textListAt(value: unknown, location: string): string[] {
  return listAt(value, location).map((item, index) => textAt(item, `${location}[${index}]`))
}

export function parseReviewVerdict(raw: string, expectedSnapshotId: string): ReviewVerdict {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim()) as unknown
  } catch {
    fail("御史输出必须是合法 JSON。")
  }

  const value = objectAt(parsed, "verdict")
  exactKeysAt(
    value,
    ["schemaVersion", "snapshotId", "verdict", "summary", "evidence", "risks", "requiredFixes", "suggestions"],
    [],
    "verdict",
  )
  if (value.schemaVersion !== 1) fail("verdict.schemaVersion 只支持 1。")
  const snapshotId = textAt(value.snapshotId, "verdict.snapshotId")
  if (snapshotId !== expectedSnapshotId) fail("verdict.snapshotId 与当前锁定快照不一致。")
  if (typeof value.verdict !== "string" || !VERDICTS.has(value.verdict as ReviewVerdictName)) {
    fail("verdict.verdict 含有不支持的枚举值。")
  }

  return {
    schemaVersion: 1,
    snapshotId,
    verdict: value.verdict as ReviewVerdictName,
    summary: textAt(value.summary, "verdict.summary"),
    evidence: listAt(value.evidence, "verdict.evidence").map((item, index) => {
      const location = `verdict.evidence[${index}]`
      const evidence = objectAt(item, location)
      exactKeysAt(evidence, ["claim"], ["file"], location)
      return {
        file: optionalTextAt(evidence.file, `${location}.file`),
        claim: textAt(evidence.claim, `${location}.claim`),
      }
    }),
    risks: listAt(value.risks, "verdict.risks").map((item, index) => {
      const location = `verdict.risks[${index}]`
      const risk = objectAt(item, location)
      exactKeysAt(risk, ["severity", "finding"], [], location)
      if (typeof risk.severity !== "string" || !SEVERITIES.has(risk.severity as ReviewVerdict["risks"][number]["severity"])) {
        fail(`${location}.severity 含有不支持的枚举值。`)
      }
      return {
        severity: risk.severity as ReviewVerdict["risks"][number]["severity"],
        finding: textAt(risk.finding, `${location}.finding`),
      }
    }),
    requiredFixes: textListAt(value.requiredFixes, "verdict.requiredFixes"),
    suggestions: textListAt(value.suggestions, "verdict.suggestions"),
  }
}
