import type { CourtBoardStatus } from "@/lib/types"
import type {
  HarnessSessionBinding,
  HarnessSessionParseResult,
} from "@/lib/harness/session/types"

export const HARNESS_EXECUTION_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "canceled",
] as const

export const HARNESS_EVIDENCE_TYPES = [
  "file",
  "command",
  "test",
  "tool",
  "log",
  "artifact",
  "message",
  "tool_enforcement_receipt",
] as const

export const HARNESS_CAPABILITY_KINDS = ["skill", "mcp", "plugin", "tool"] as const

export const HARNESS_EVIDENCE_TRUST_LEVELS = [
  "verified",
  "observed",
  "derived",
  "raw",
] as const

export type HarnessExecutionStatus = (typeof HARNESS_EXECUTION_STATUSES)[number]
export type HarnessEvidenceType = (typeof HARNESS_EVIDENCE_TYPES)[number]
export type HarnessCapabilityKind = (typeof HARNESS_CAPABILITY_KINDS)[number]
export type HarnessEvidenceTrustLevel = (typeof HARNESS_EVIDENCE_TRUST_LEVELS)[number]

export type HarnessExpectedArtifact = {
  relativePath: string
  expectedContent?: string
}

export type DcosCapabilityRef = {
  provider: string
  kind: HarnessCapabilityKind
  name: string
  projectId: string
  version?: string
  permissions?: string[]
}

export type HarnessExecutionRequest = {
  externalExecutionId?: string
  dcosTaskId: string
  projectId: string
  instruction: string
  workspace?: string
  model?: string
  capabilities?: DcosCapabilityRef[]
  expectedArtifacts?: HarnessExpectedArtifact[]
  metadata?: Record<string, unknown>
  /**
   * DCOS-RUNTIME-ENFORCEMENT-HARNESS-INTEGRATION-1:the narrowing-only
   * authority projection. dsh spawn is DENIED when it is missing; observed
   * tool calls are audited against it.
   */
  authorityProjection?: import("@/lib/execution-binding/projection").CapabilityProjection
}

export type HarnessEvidence = {
  type: HarnessEvidenceType
  summary: string
  trustLevel?: HarnessEvidenceTrustLevel
  uri?: string
  metadata?: Record<string, unknown>
}

export type HarnessToolCall = {
  name: string
  kind?: HarnessCapabilityKind
  callId?: string
  status?: "succeeded" | "failed"
  summary?: string
  metadata?: Record<string, unknown>
}

export type HarnessExecutionResult = {
  executionId: string
  status: HarnessExecutionStatus
  /** Harness 自报的 taskId 仅用于交叉检查，绝不作为 DCOS 路由依据。 */
  reportedTaskId?: string
  output?: string
  evidence?: HarnessEvidence[]
  toolCalls?: HarnessToolCall[]
  error?: {
    code?: string
    message: string
  }
  startedAt?: string
  finishedAt?: string
  /** 指向 Harness 自有日志/会话的引用；DCOS 不解析它来决定状态。 */
  rawReference?: string
  /** DCOS 在进程启动前建立的隔离绑定；不信任 Session 自报 task/status。 */
  sessionBinding?: HarnessSessionBinding
  /** Session evidence 是增强信息；解析失败不得覆盖真实进程执行状态。 */
  session?: HarnessSessionParseResult
  raw?: unknown
}

export type HarnessExecutionMapping = {
  executionId: string
  dcosTaskId: string
  projectId: string
  /** 来源 runtime id(deepseek-harness / hermes-agent / …);RUNTIME-ADAPTER-REAL-2 起支持多真实 Runtime。 */
  source: string
  createdAt: string
}

export type PreparedHarnessDispatch = {
  request: HarnessExecutionRequest & {
    externalExecutionId: string
    workspace: string
  }
  mapping: HarnessExecutionMapping
}

export type DcosHarnessEvidence = {
  id: string
  executionId: string
  source: string
  taskId: string
  projectId: string
  timestamp: string
  type: HarnessEvidenceType
  summary: string
  trustLevel: HarnessEvidenceTrustLevel
  uri?: string
  metadata?: Record<string, unknown>
}

export type HarnessExecutionAuditRecord = {
  schemaVersion: 1
  id: string
  executionId: string
  source: string
  taskId: string
  projectId: string
  receivedAt: string
  runtimeStatus: HarnessExecutionStatus
  requestedCourtBoardStatus: CourtBoardStatus
  outputSummary?: string
  error?: {
    code?: string
    message: string
  }
  evidence: DcosHarnessEvidence[]
  rawReference?: string
}

export type HarnessIngestionPlan = {
  accepted: boolean
  reused: boolean
  reason: string
  requestedCourtBoardStatus: CourtBoardStatus | null
  evidence: DcosHarnessEvidence[]
  auditRecord: HarnessExecutionAuditRecord | null
  processedExecutionId: string | null
}