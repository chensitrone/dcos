import type { HarnessEvidence } from "@/lib/harness/types"

export const SUPPORTED_DSH_SESSION_VERSION = "0.1.0-rc.6"
export const SUPPORTED_SESSION_SCHEMA_VERSION = 0

export type HarnessSessionBinding = {
  dcosExecutionId: string
  approvedRoot: string
  executionRoot: string
  sessionRoot: string
  patchPath: string
  ownershipMarkerPath?: string
  workspace: string
  dshVersion: string
  createdAt: string
}

export type HarnessSessionLimits = {
  maxFiles: number
  maxFileBytes: number
  maxTotalCompressedBytes: number
  maxDepth: number
  maxFrames: number
  maxDecompressedBytes: number
  maxLineBytes: number
  maxEvents: number
  maxJsonDepth: number
  parseDeadlineMs: number
}

export type SupportedHarnessSessionFormat = {
  kind: "supported"
  container: "zstd-jsonl"
  compression: "zstd"
  dshVersion: typeof SUPPORTED_DSH_SESSION_VERSION
  sessionVersion: typeof SUPPORTED_SESSION_SCHEMA_VERSION
}

export type UnsupportedHarnessSessionFormat = {
  kind: "unsupported"
  reason: string
}

export type HarnessSessionFormat =
  | SupportedHarnessSessionFormat
  | UnsupportedHarnessSessionFormat

export type HarnessSessionAllowedEvent = {
  type: "assistant/message" | "tool/call" | "tool/result" | "turn/end"
  seq: number
  time: number
  metadata: Record<string, unknown>
}

export type HarnessSessionParseStatus =
  | "supported"
  | "unsupported"
  | "invalid"
  | "unavailable"

export type HarnessSessionParseErrorCode =
  | "missing_artifact"
  | "ambiguous_artifacts"
  | "path_escape"
  | "resource_limit"
  | "unsupported_dsh_version"
  | "unsupported_format"
  | "unsupported_session_version"
  | "unknown_required_event"
  | "corrupt_artifact"

export type HarnessSessionParseResult = {
  executionId: string
  status: HarnessSessionParseStatus
  format: HarnessSessionFormat
  artifactCount: number
  artifactPaths: string[]
  sessionId?: string
  events: HarnessSessionAllowedEvent[]
  evidence: HarnessEvidence[]
  unknownEventCount: number
  ignoredKnownEventCount: number
  warnings: string[]
  errorCode?: HarnessSessionParseErrorCode
  errorMessage?: string
}

export const DEFAULT_HARNESS_SESSION_LIMITS: Readonly<HarnessSessionLimits> = {
  maxFiles: 32,
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalCompressedBytes: 4 * 1024 * 1024,
  maxDepth: 4,
  maxFrames: 512,
  maxDecompressedBytes: 8 * 1024 * 1024,
  maxLineBytes: 128 * 1024,
  maxEvents: 2_000,
  maxJsonDepth: 32,
  parseDeadlineMs: 1_000,
}

export function resolveHarnessSessionLimits(
  overrides: Partial<HarnessSessionLimits> = {},
): HarnessSessionLimits {
  const limits: HarnessSessionLimits = { ...DEFAULT_HARNESS_SESSION_LIMITS }
  for (const key of Object.keys(limits) as Array<keyof HarnessSessionLimits>) {
    const value = overrides[key]
    if (value === undefined) continue
    const ceiling = DEFAULT_HARNESS_SESSION_LIMITS[key]
    if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling) {
      throw new Error(`Harness Session limit ${key} 必须是 1..${ceiling} 的安全整数。`)
    }
    limits[key] = value
  }
  return limits
}
