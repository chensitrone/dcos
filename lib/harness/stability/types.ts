import type { CourtBoardStatus } from "@/lib/types"

export const HARNESS_STABILITY_PILOT = "DCOS-HARNESS-STABILITY-1"

export const HARNESS_LIFECYCLE_PHASES = [
  "before_root_create",
  "after_root_create",
  "before_spawn",
  "after_spawn",
  "running",
  "after_exit",
  "before_parse",
  "after_discovery",
  "after_parse",
  "before_cleanup",
  "after_cleanup",
] as const

export type HarnessLifecyclePhase = (typeof HARNESS_LIFECYCLE_PHASES)[number]

export type HarnessLifecycleTarget = {
  executionId: string
  executionIdHash: string
  approvedRoot: string
  executionRoot: string
  sessionRoot: string
  ownershipMarkerPath: string
}

export type HarnessLifecycleProcessFacts = {
  spawnAttempted?: boolean
  childHandleCreated?: boolean
  spawnSucceeded?: boolean
  pid?: number
  running?: boolean
  exitCode?: number | null
  signal?: string | null
  outcomeKind?: "exited" | "timeout" | "output-limit" | "spawn-error"
}

export type HarnessLifecycleArtifact = {
  path: string
  size: number
  mtimeMs: number
  sha256?: string
}

export type HarnessLifecycleCleanupFacts = {
  attempted: boolean
  succeeded?: boolean
  alreadyAbsent?: boolean
  errorCode?: string
}

export type HarnessLifecycleSessionFacts = {
  discoveryStatus?: "not_attempted" | "succeeded" | "failed" | "skipped"
  parseStatus?: "supported" | "unsupported" | "invalid" | "unavailable"
  errorCode?: string
}

export type HarnessLifecycleSnapshot = {
  executionId: string
  sequence: number
  timestamp: string
  elapsedMs: number
  phase: HarnessLifecyclePhase
  process: HarnessLifecycleProcessFacts
  roots: {
    executionRootExists: boolean
    sessionRootExists: boolean
    sessionRootCanonicalPath?: string
    ownershipMarkerExists: boolean
  }
  artifacts: {
    count: number
    totalBytes: number
    files: HarnessLifecycleArtifact[]
    truncated: boolean
  }
  session?: HarnessLifecycleSessionFacts
  cleanup?: HarnessLifecycleCleanupFacts
  observationWarnings: string[]
}

export type HarnessProcessOutcomeClass =
  | "spawn_failed"
  | "process_started_exit_0"
  | "process_started_exit_nonzero"
  | "process_timeout"
  | "process_output_limit"
  | "process_signal"

export type HarnessStabilityFailureClass =
  | "spawn_failure"
  | "credential_failure"
  | "process_nonzero"
  | "process_timeout"
  | "session_root_missing"
  | "session_artifact_missing"
  | "session_artifact_corrupt"
  | "session_parse_failure"
  | "artifact_verification_failure"
  | "cleanup_failure"
  | "unknown"

export type HarnessStabilityClassification = {
  processOutcome: HarnessProcessOutcomeClass
  failureClasses: HarnessStabilityFailureClass[]
  stderrCode?: string
  firstMissingRootPhase?: HarnessLifecyclePhase
  firstArtifactPhase?: HarnessLifecyclePhase
  observedCorrelationOnly: boolean
}

export type HarnessStabilityRunRecord = {
  executionId: string
  resultStatus: "succeeded" | "failed"
  governanceStatus: CourtBoardStatus | null
  sessionStatus?: "supported" | "unsupported" | "invalid" | "unavailable"
  classification: HarnessStabilityClassification
  snapshots: HarnessLifecycleSnapshot[]
  crossExecutionPollution: boolean
}

export type HarnessStabilityStatistics = {
  runs: number
  process: {
    exit0: number
    exitNonzero: number
    spawnFailure: number
    timeout: number
    outputLimit: number
    signal: number
    credentialFailure: number
    unknownFailure: number
  }
  session: {
    rootCreated: number
    rootMissingBeforeParse: number
    artifactCreated: number
    artifactParsed: number
    artifactCorrupt: number
  }
  governance: {
    reviewPending: number
    blocked: number
    done: number
  }
  crossExecutionPollution: number
}
