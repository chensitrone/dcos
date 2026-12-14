import type { ReworkMeterReading } from "@/lib/review/rework-meter"

export type ReviewVerdictName = "approved" | "needs-revision" | "rejected" | "escalated"
export type ReviewHandoffStatus = "ready" | "submitted" | "returned" | "escalated" | "completed"
export type ReviewAttemptStatus = "running" | "failed" | "stale" | "completed"

/** Fixed, public-safe process metadata. Raw process output never belongs here. */
export type PreflightStage = {
  phase: "help" | "tools_list" | "invalid_toolset"
  state: "running" | "passed" | "failed" | "cleanup_unconfirmed"
  startedAt: string
  finishedAt: string | null
  elapsedMs: number | null
  pid: number | null
  spawnObserved: boolean
  terminationRequested: boolean
  killRequestResult: "not_requested" | "accepted" | "refused" | "threw" | "unavailable"
  exitObserved: boolean
  closeObserved: boolean
  exitCode: number | null
  signal:
    | "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGBREAK" | "SIGHUP" | "SIGABRT" | "SIGQUIT" | "SIGILL"
    | "SIGTRAP" | "SIGBUS" | "SIGFPE" | "SIGSEGV" | "SIGUSR1" | "SIGUSR2" | "SIGPIPE" | "SIGALRM"
    | "SIGCHLD" | "SIGCONT" | "SIGSTOP" | "SIGTSTP" | "SIGTTIN" | "SIGTTOU" | "SIGURG" | "SIGXCPU"
    | "SIGXFSZ" | "SIGVTALRM" | "SIGPROF" | "SIGWINCH" | "SIGIO" | "SIGPOLL" | "SIGPWR" | "SIGSYS"
    | "SIGIOT" | "SIGSTKFLT" | "SIGUNUSED" | null
  cleanupState: "not_spawned" | "closed" | "exit_only" | "unconfirmed" | "pending"
  failureCode:
    | "VALIDATION_FAILED" | "SPAWN_FAILED" | "TIMEOUT" | "STDIN_FAILED" | "OUTPUT_LIMIT" | "EARLY_CLOSE"
    | "ABORTED" | "EXIT_FAILED" | "CHECK_FAILED" | "DIAGNOSTIC_SAVE_FAILED" | "UNEXPECTED" | "CLEANUP_UNCONFIRMED" | null
  stdoutBytes: number
  stderrBytes: number
  stdoutCapturedBytes: number
  stderrCapturedBytes: number
  stdoutOmittedBytes: number
  stderrOmittedBytes: number
  stdoutLimited: boolean
  stderrLimited: boolean
  utf8TailMask: number
  checksMask: number
  countsSaturated: boolean
}

export type PreflightDiagnostics = {
  schemaVersion: 1
  runId: string
  source: "executed" | "cached" | "joined"
  /** Shared reports use a new runId and retain the actual execution ID here. */
  sourceRunId: string | null
  sourceAttemptId: string | null
  stages: PreflightStage[]
}

export type ReviewVerification = {
  commandId: string
  label: string
  exitCode: number
  startedAt: string
  finishedAt: string
  outputSummary: string
}

export type ReviewTaskContext = {
  schemaVersion: 1
  sessionId: string
  taskId: string
  projectId: string
  repositoryRoot: string
  baseCommit: string
  boundAt: string
  active: boolean
  /** 仅在绑定时由服务器批准证据选择首个文档任务范围；旧上下文不降级检查。 */
  decisionId?: string
  proposalDigest?: string
  taskIdentityDigest?: string
}

export type ReviewSnapshot = {
  schemaVersion: 1
  snapshotId: string
  taskId: string
  projectId: string
  sessionId: string
  repositoryRoot: string
  branch: string
  baseCommit: string
  headCommit: string
  commits: Array<{ hash: string; committedAt: string; subject: string }>
  changedFiles: Array<{ path: string; status: string; safeToExpand: boolean; reason?: string }>
  diffStat: string
  unifiedDiff?: string
  diffSha256: string
  verification: ReviewVerification[]
  warnings: string[]
  createdAt: string
}

export type ReviewAttempt = {
  attemptId: string
  attemptNumber: number
  runtimeName: string
  model: string
  status: ReviewAttemptStatus
  startedAt: string
  finishedAt?: string
  rawOutputPath?: string
  error?: string
  verdict?: ReviewVerdict
  preflightDiagnostics?: PreflightDiagnostics
  /** Sticky evidence that a formal process has not confirmed cleanup. */
  cleanupUnconfirmed?: boolean
}

export type ReviewVerdict = {
  schemaVersion: 1
  snapshotId: string
  verdict: ReviewVerdictName
  summary: string
  evidence: Array<{ file?: string; claim: string }>
  risks: Array<{ severity: "high" | "medium" | "low"; finding: string }>
  requiredFixes: string[]
  suggestions: string[]
}

export type ReviewHandoff = {
  schemaVersion: 1
  snapshot: ReviewSnapshot
  status: ReviewHandoffStatus
  submittedAt?: string
  returnedAt?: string
  escalatedAt?: string
  completedAt?: string
  attempts: ReviewAttempt[]
}

export type PublicReviewAttempt = {
  attemptId: string
  attemptNumber: number
  status: ReviewAttemptStatus
  startedAt: string
  finishedAt?: string
  error?: string
  preflightDiagnostics?: PreflightDiagnostics
  cleanupUnconfirmed?: boolean
}

/** 议事厅 UI 可见的脱敏交审状态；不包含仓库根路径、绝对路径、原始输出或凭据。 */
export type PublicReviewState = {
  taskId: string
  snapshotId: string | null
  baseCommit: string | null
  headCommit: string | null
  branch: string | null
  changedFileCount: number | null
  verification: { passed: number; failed: number } | null
  warnings: string[]
  handoffStatus: ReviewHandoffStatus | null
  latestVerdict: ReviewVerdict | null
  latestAttempt: PublicReviewAttempt | null
  reworkMeter?: ReworkMeterReading
}
