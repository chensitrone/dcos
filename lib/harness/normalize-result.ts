import type {
  DcosHarnessEvidence,
  HarnessExecutionAuditRecord,
  HarnessExecutionMapping,
  HarnessExecutionResult,
} from "@/lib/harness/types"
import type { CourtBoardStatus } from "@/lib/types"

const MAX_SUMMARY_LENGTH = 1_200
const MAX_URI_LENGTH = 2_048
const MAX_METADATA_LENGTH = 4_096

function boundText(value: string, maxLength = MAX_SUMMARY_LENGTH): string {
  const normalized = value.trim()
  return normalized.length <= maxLength
    ? normalized
    : `${normalized.slice(0, maxLength)}…[truncated]`
}

function boundMetadata(value: Record<string, unknown>): Record<string, unknown> | undefined {
  try {
    const serialized = JSON.stringify(value)
    if (!serialized || serialized === "{}") return undefined
    if (serialized.length <= MAX_METADATA_LENGTH) {
      return JSON.parse(serialized) as Record<string, unknown>
    }
    return {
      truncated: true,
      preview: serialized.slice(0, MAX_METADATA_LENGTH),
    }
  } catch {
    return { omitted: "non-json metadata" }
  }
}

function makeEvidence(
  mapping: HarnessExecutionMapping,
  result: HarnessExecutionResult,
  receivedAt: string,
  index: number,
  input: Pick<DcosHarnessEvidence, "type" | "summary"> & {
    trustLevel?: DcosHarnessEvidence["trustLevel"]
    uri?: string
    metadata?: Record<string, unknown>
  },
): DcosHarnessEvidence {
  const metadata = boundMetadata({
    runtimeStatus: result.status,
    runtimeStartedAt: result.startedAt,
    runtimeFinishedAt: result.finishedAt,
    rawReference: result.rawReference,
    runtimeMetadata: input.metadata,
  })

  return {
    id: `deepseek-harness:${mapping.executionId}:${index}`,
    executionId: mapping.executionId,
    source: mapping.source,
    taskId: mapping.dcosTaskId,
    projectId: mapping.projectId,
    timestamp: receivedAt,
    type: input.type,
    summary: boundText(input.summary),
    trustLevel: input.trustLevel ?? "observed",
    uri: input.uri ? boundText(input.uri, MAX_URI_LENGTH) : undefined,
    metadata,
  }
}

export function normalizeHarnessEvidence(
  mapping: HarnessExecutionMapping,
  result: HarnessExecutionResult,
  receivedAt: string,
): DcosHarnessEvidence[] {
  const candidates: Array<Pick<DcosHarnessEvidence, "type" | "summary"> & {
    trustLevel?: DcosHarnessEvidence["trustLevel"]
    uri?: string
    metadata?: Record<string, unknown>
  }> = []

  for (const evidence of result.evidence ?? []) {
    candidates.push({
      type: evidence.type,
      summary: evidence.summary,
      trustLevel: evidence.trustLevel,
      uri: evidence.uri,
      metadata: evidence.metadata,
    })
  }

  for (const toolCall of result.toolCalls ?? []) {
    candidates.push({
      type: "tool",
      summary: toolCall.summary ?? `${toolCall.kind ?? "tool"} ${toolCall.name}`,
      trustLevel: "observed",
      metadata: {
        callId: toolCall.callId,
        kind: toolCall.kind ?? "tool",
        name: toolCall.name,
        status: toolCall.status,
        details: toolCall.metadata,
      },
    })
  }

  if (result.output?.trim()) {
    candidates.push({
      type: "message",
      summary: result.output,
      trustLevel: "raw",
      metadata: { origin: "runtime-output" },
    })
  }

  if (result.error) {
    candidates.push({
      type: "log",
      summary: result.error.message,
      trustLevel: "derived",
      metadata: {
        origin: "runtime-error",
        code: result.error.code,
      },
    })
  }

  return candidates.map((candidate, index) => (
    makeEvidence(mapping, result, receivedAt, index, candidate)
  ))
}

export function createHarnessAuditRecord(
  mapping: HarnessExecutionMapping,
  result: HarnessExecutionResult,
  requestedCourtBoardStatus: CourtBoardStatus,
  receivedAt: string,
  evidence: DcosHarnessEvidence[],
): HarnessExecutionAuditRecord {
  return {
    schemaVersion: 1,
    id: `deepseek-harness:${mapping.executionId}`,
    executionId: mapping.executionId,
    source: mapping.source,
    taskId: mapping.dcosTaskId,
    projectId: mapping.projectId,
    receivedAt,
    runtimeStatus: result.status,
    requestedCourtBoardStatus,
    outputSummary: result.output?.trim() ? boundText(result.output) : undefined,
    error: result.error
      ? {
          code: result.error.code,
          message: boundText(result.error.message),
        }
      : undefined,
    evidence,
    rawReference: result.rawReference
      ? boundText(result.rawReference, MAX_URI_LENGTH)
      : undefined,
  }
}
