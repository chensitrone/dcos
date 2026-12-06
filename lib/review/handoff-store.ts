import "server-only"

import { createHash, randomUUID } from "node:crypto"
import { lstat, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"

import {
  createReviewRuntimePaths,
  type ReviewRuntimePaths,
} from "@/lib/review/runtime-paths"
import type {
  PreflightDiagnostics,
  PreflightStage,
  ReviewAttempt,
  ReviewAttemptStatus,
  ReviewHandoff,
  ReviewHandoffStatus,
  ReviewSnapshot,
  ReviewTaskContext,
  ReviewVerdict,
  ReviewVerdictName,
  ReviewVerification,
} from "@/lib/review/types"

const MAX_RAW_OUTPUT_CHARACTERS = 200_000
const HANDOFF_STATUSES = new Set<ReviewHandoffStatus>(["ready", "submitted", "returned", "escalated", "completed"])
const ATTEMPT_STATUSES = new Set<ReviewAttemptStatus>(["running", "failed", "stale", "completed"])
const VERDICTS = new Set<ReviewVerdictName>(["approved", "needs-revision", "rejected", "escalated"])
const RISK_SEVERITIES = new Set(["high", "medium", "low"] as const)

type JsonObject = Record<string, unknown>
type Mutation<T> = { next?: ReviewHandoff; result: T }

let mutationQueue: Promise<void> = Promise.resolve()

export class ReviewHandoffStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "ReviewHandoffStoreError"
  }
}

export type ReviewHandoffStore = {
  putContext(context: ReviewTaskContext): Promise<ReviewTaskContext>
  getContext(sessionId: string): Promise<ReviewTaskContext | null>
  deactivateContext(sessionId: string): Promise<void>
  createHandoff(handoff: ReviewHandoff): Promise<{ handoff: ReviewHandoff; reused: boolean }>
  getHandoff(snapshotId: string): Promise<ReviewHandoff | null>
  listHandoffs(): Promise<ReviewHandoff[]>
  getActiveHandoffForTask(taskId: string): Promise<ReviewHandoff | null>
  updateHandoff<T>(
    snapshotId: string,
    mutate: (current: ReviewHandoff) => Mutation<T> | Promise<Mutation<T>>,
  ): Promise<T>
  startAttempt(snapshotId: string, runtimeName: string, model: string, now: Date): Promise<ReviewAttempt>
  writeRawOutput(attemptId: string, output: string): Promise<string>
}

function fail(message: string): never {
  throw new ReviewHandoffStoreError(message)
}

function objectAt(value: unknown, location: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${location} 必须是对象。`)
  }
  return value as JsonObject
}

function arrayAt(value: unknown, location: string): unknown[] {
  if (!Array.isArray(value)) fail(`${location} 必须是数组。`)
  return value
}

function stringAt(value: unknown, location: string): string {
  if (typeof value !== "string" || value.length === 0) fail(`${location} 必须是非空字符串。`)
  return value
}

function optionalStringAt(value: unknown, location: string): string | undefined {
  if (value === undefined) return undefined
  return stringAt(value, location)
}

function booleanAt(value: unknown, location: string): boolean {
  if (typeof value !== "boolean") fail(`${location} 必须是布尔值。`)
  return value
}

function integerAt(value: unknown, location: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) fail(`${location} 必须是整数。`)
  return value
}

function enumAt<T extends string>(value: unknown, allowed: ReadonlySet<T>, location: string): T {
  if (typeof value !== "string" || !allowed.has(value as T)) fail(`${location} 含有不支持的枚举值。`)
  return value as T
}

function exactKeysAt(
  value: JsonObject,
  required: readonly string[],
  optional: readonly string[],
  location: string,
): void {
  const allowed = new Set([...required, ...optional])
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) fail(`${location}.${key} 是必填字段。`)
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${location}.${key} 是未知字段。`)
  }
}

function schemaVersionAt(value: unknown, location: string): 1 {
  if (value !== 1) fail(`${location} 只支持 1。`)
  return 1
}

const PREFLIGHT_PHASES = ["help", "tools_list", "invalid_toolset"] as const
const PREFLIGHT_STATES = new Set<PreflightStage["state"]>(["running", "passed", "failed", "cleanup_unconfirmed"])
const PREFLIGHT_SOURCES = new Set<PreflightDiagnostics["source"]>(["executed", "cached", "joined"])
const PREFLIGHT_KILL_RESULTS = new Set<PreflightStage["killRequestResult"]>(["not_requested", "accepted", "refused", "threw", "unavailable"])
const PREFLIGHT_CLEANUP_STATES = new Set<PreflightStage["cleanupState"]>(["not_spawned", "closed", "exit_only", "unconfirmed", "pending"])
const PREFLIGHT_SIGNALS = new Set<NonNullable<PreflightStage["signal"]>>([
  "SIGTERM", "SIGKILL", "SIGINT", "SIGBREAK", "SIGHUP", "SIGABRT", "SIGQUIT", "SIGILL",
  "SIGTRAP", "SIGBUS", "SIGFPE", "SIGSEGV", "SIGUSR1", "SIGUSR2", "SIGPIPE", "SIGALRM",
  "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU",
  "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPOLL", "SIGPWR", "SIGSYS",
  "SIGIOT", "SIGSTKFLT", "SIGUNUSED",
])
const PREFLIGHT_FAILURE_CODES = new Set<NonNullable<PreflightStage["failureCode"]>>([
  "VALIDATION_FAILED", "SPAWN_FAILED", "TIMEOUT", "STDIN_FAILED", "OUTPUT_LIMIT", "EARLY_CLOSE",
  "ABORTED", "EXIT_FAILED", "CHECK_FAILED", "DIAGNOSTIC_SAVE_FAILED", "UNEXPECTED", "CLEANUP_UNCONFIRMED",
])
const PREFLIGHT_DIAGNOSTIC_KEYS = ["schemaVersion", "runId", "source", "sourceRunId", "sourceAttemptId", "stages"] as const
const PREFLIGHT_STAGE_KEYS = [
  "phase", "state", "startedAt", "finishedAt", "elapsedMs", "pid", "spawnObserved",
  "terminationRequested", "killRequestResult", "exitObserved", "closeObserved", "exitCode",
  "signal", "cleanupState", "failureCode", "stdoutBytes", "stderrBytes", "stdoutCapturedBytes",
  "stderrCapturedBytes", "stdoutOmittedBytes", "stderrOmittedBytes", "stdoutLimited",
  "stderrLimited", "utf8TailMask", "checksMask", "countsSaturated",
] as const
const PREFLIGHT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PREFLIGHT_SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/
// Fixed ASCII strings and 26 fields per stage keep the full schema budget below 8 KiB.
const MAX_PREFLIGHT_DIAGNOSTICS_BYTES = 8192
const MAX_PREFLIGHT_CAPTURED_BYTES = 8 * 1024 * 1024
const PREFLIGHT_CHECK_MASKS: Record<PreflightStage["phase"], number> = { help: 7, tools_list: 9, invalid_toolset: 1 }

function diagnosticFail(): never {
  fail("预检诊断格式无效。")
}

function diagnosticObject(value: unknown, keys: readonly string[]): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) diagnosticFail()
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) diagnosticFail()
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.length !== keys.length || ownKeys.some((key) => typeof key !== "string" || !keys.includes(key))) {
    diagnosticFail()
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) diagnosticFail()
  }
  return value as JsonObject
}

function diagnosticString(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || value.length > 64 || !pattern.test(value)) diagnosticFail()
  return value
}

function diagnosticTimestamp(value: unknown): string {
  const timestamp = diagnosticString(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  const parsed = new Date(timestamp)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== timestamp) diagnosticFail()
  return timestamp
}

function diagnosticInteger(value: unknown, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) diagnosticFail()
  return value
}

function diagnosticBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") diagnosticFail()
  return value
}

function diagnosticEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>): T {
  if (typeof value !== "string" || !allowed.has(value as T)) diagnosticFail()
  return value as T
}

function assertPreflightStreamConsistency(
  total: number,
  captured: number,
  omitted: number,
  limited: boolean,
  saturated: boolean,
): void {
  if (captured > MAX_PREFLIGHT_CAPTURED_BYTES || captured > total || omitted > total ||
    limited !== (omitted > 0) || (omitted > 0 && captured !== MAX_PREFLIGHT_CAPTURED_BYTES)) diagnosticFail()
  // Compare by subtraction so two individually safe counters never overflow a sum.
  if (saturated && total === Number.MAX_SAFE_INTEGER) {
    if (omitted < Number.MAX_SAFE_INTEGER - captured) diagnosticFail()
  } else if (total - captured !== omitted) diagnosticFail()
}

function assertPreflightStageConsistency(stage: PreflightStage): void {
  if ((stage.pid !== null && (!stage.spawnObserved || stage.pid > 0xffffffff)) ||
    (!stage.exitObserved && !stage.closeObserved && (stage.exitCode !== null || stage.signal !== null)) ||
    (stage.terminationRequested ? stage.killRequestResult === "not_requested" : stage.killRequestResult !== "not_requested")) diagnosticFail()

  assertPreflightStreamConsistency(stage.stdoutBytes, stage.stdoutCapturedBytes, stage.stdoutOmittedBytes, stage.stdoutLimited, stage.countsSaturated)
  assertPreflightStreamConsistency(stage.stderrBytes, stage.stderrCapturedBytes, stage.stderrOmittedBytes, stage.stderrLimited, stage.countsSaturated)
  if (stage.countsSaturated && stage.stdoutBytes !== Number.MAX_SAFE_INTEGER && stage.stderrBytes !== Number.MAX_SAFE_INTEGER) diagnosticFail()
  if (stage.utf8TailMask > 3 || ((stage.utf8TailMask & 1) !== 0 && stage.stdoutCapturedBytes === 0) ||
    ((stage.utf8TailMask & 2) !== 0 && stage.stderrCapturedBytes === 0)) diagnosticFail()

  const checkMask = PREFLIGHT_CHECK_MASKS[stage.phase]
  if (stage.checksMask > checkMask || (stage.checksMask & checkMask) !== stage.checksMask) diagnosticFail()
  if (stage.state === "running") {
    if (stage.finishedAt !== null || stage.elapsedMs !== null || stage.failureCode !== null ||
      stage.checksMask !== 0 || stage.utf8TailMask !== 0 ||
      (stage.cleanupState !== "not_spawned" && stage.cleanupState !== "pending")) diagnosticFail()
  } else {
    if (stage.finishedAt === null || stage.elapsedMs === null) diagnosticFail()
    if (stage.state === "passed") {
      if (stage.cleanupState !== "closed" || stage.failureCode !== null || stage.terminationRequested ||
        stage.signal !== null || stage.stdoutLimited || stage.stderrLimited || stage.countsSaturated ||
        stage.checksMask !== checkMask || stage.exitCode === null ||
        (stage.phase === "invalid_toolset" ? stage.exitCode === 0 : stage.exitCode !== 0)) diagnosticFail()
    } else {
      // Preserve the first failure code, including TIMEOUT when cleanup is unconfirmed.
      if (stage.failureCode === null) diagnosticFail()
      if (stage.state === "failed" && stage.cleanupState !== "not_spawned" && stage.cleanupState !== "closed") diagnosticFail()
      if (stage.state === "cleanup_unconfirmed" && (stage.checksMask !== 0 ||
        (stage.cleanupState !== "exit_only" && stage.cleanupState !== "unconfirmed"))) diagnosticFail()
    }
  }

  switch (stage.cleanupState) {
    case "not_spawned":
      if (stage.spawnObserved || stage.exitObserved || stage.closeObserved || stage.pid !== null ||
        stage.exitCode !== null || stage.signal !== null || stage.terminationRequested || stage.killRequestResult !== "not_requested" ||
        stage.stdoutBytes !== 0 || stage.stderrBytes !== 0 || stage.stdoutCapturedBytes !== 0 || stage.stderrCapturedBytes !== 0 ||
        stage.stdoutOmittedBytes !== 0 || stage.stderrOmittedBytes !== 0 || stage.stdoutLimited || stage.stderrLimited ||
        stage.utf8TailMask !== 0 || stage.checksMask !== 0 || stage.countsSaturated) diagnosticFail()
      break
    case "closed":
      // Spawn errors can emit close without exit; these observations are independent.
      if (!stage.closeObserved) diagnosticFail()
      break
    case "exit_only":
      if (!stage.exitObserved || stage.closeObserved) diagnosticFail()
      break
    case "unconfirmed":
      if (stage.exitObserved || stage.closeObserved) diagnosticFail()
      break
    case "pending":
      if (stage.closeObserved) diagnosticFail()
      break
  }
}

function parsePreflightStage(value: unknown, index: number): PreflightStage {
  const stage = diagnosticObject(value, PREFLIGHT_STAGE_KEYS)
  if (stage.phase !== PREFLIGHT_PHASES[index]) diagnosticFail()
  const parsed: PreflightStage = {
    phase: PREFLIGHT_PHASES[index],
    state: diagnosticEnum(stage.state, PREFLIGHT_STATES),
    startedAt: diagnosticTimestamp(stage.startedAt),
    finishedAt: stage.finishedAt === null ? null : diagnosticTimestamp(stage.finishedAt),
    elapsedMs: stage.elapsedMs === null ? null : diagnosticInteger(stage.elapsedMs),
    pid: stage.pid === null ? null : diagnosticInteger(stage.pid, 1),
    spawnObserved: diagnosticBoolean(stage.spawnObserved),
    terminationRequested: diagnosticBoolean(stage.terminationRequested),
    killRequestResult: diagnosticEnum(stage.killRequestResult, PREFLIGHT_KILL_RESULTS),
    exitObserved: diagnosticBoolean(stage.exitObserved),
    closeObserved: diagnosticBoolean(stage.closeObserved),
    exitCode: stage.exitCode === null ? null : diagnosticInteger(stage.exitCode, Number.MIN_SAFE_INTEGER),
    signal: stage.signal === null ? null : diagnosticEnum(stage.signal, PREFLIGHT_SIGNALS),
    cleanupState: diagnosticEnum(stage.cleanupState, PREFLIGHT_CLEANUP_STATES),
    failureCode: stage.failureCode === null ? null : diagnosticEnum(stage.failureCode, PREFLIGHT_FAILURE_CODES),
    stdoutBytes: diagnosticInteger(stage.stdoutBytes),
    stderrBytes: diagnosticInteger(stage.stderrBytes),
    stdoutCapturedBytes: diagnosticInteger(stage.stdoutCapturedBytes),
    stderrCapturedBytes: diagnosticInteger(stage.stderrCapturedBytes),
    stdoutOmittedBytes: diagnosticInteger(stage.stdoutOmittedBytes),
    stderrOmittedBytes: diagnosticInteger(stage.stderrOmittedBytes),
    stdoutLimited: diagnosticBoolean(stage.stdoutLimited),
    stderrLimited: diagnosticBoolean(stage.stderrLimited),
    utf8TailMask: diagnosticInteger(stage.utf8TailMask),
    checksMask: diagnosticInteger(stage.checksMask),
    countsSaturated: diagnosticBoolean(stage.countsSaturated),
  }
  assertPreflightStageConsistency(parsed)
  return parsed
}

/** Accept only fixed metadata; never copy output, unknown fields, or arbitrary error text. */
export function parsePreflightDiagnostics(value: unknown): PreflightDiagnostics {
  try {
    const diagnostics = diagnosticObject(value, PREFLIGHT_DIAGNOSTIC_KEYS)
    if (diagnostics.schemaVersion !== 1 || !Array.isArray(diagnostics.stages) || diagnostics.stages.length > 3) diagnosticFail()
    const stageKeys = Reflect.ownKeys(diagnostics.stages)
    if (stageKeys.length !== diagnostics.stages.length + 1 || stageKeys.some((key) =>
      key !== "length" && (typeof key !== "string" || !/^[0-2]$/.test(key)))) diagnosticFail()
    for (let index = 0; index < diagnostics.stages.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(diagnostics.stages, String(index))
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) diagnosticFail()
    }
    const parsed: PreflightDiagnostics = {
      schemaVersion: 1,
      runId: diagnosticString(diagnostics.runId, PREFLIGHT_UUID),
      source: diagnosticEnum(diagnostics.source, PREFLIGHT_SOURCES),
      sourceRunId: diagnostics.sourceRunId === null ? null : diagnosticString(diagnostics.sourceRunId, PREFLIGHT_UUID),
      sourceAttemptId: diagnostics.sourceAttemptId === null ? null : diagnosticString(diagnostics.sourceAttemptId, PREFLIGHT_SAFE_ID),
      stages: diagnostics.stages.map(parsePreflightStage),
    }
    for (let index = 0; index < parsed.stages.length; index += 1) {
      if ((index > 0 && parsed.stages[index - 1].state !== "passed") ||
        (parsed.source !== "executed" && parsed.stages[index].state === "running")) diagnosticFail()
    }
    if (parsed.source === "executed") {
      if (parsed.sourceRunId !== null || parsed.sourceAttemptId !== null) diagnosticFail()
    } else if (parsed.sourceRunId === null || parsed.sourceRunId === parsed.runId) {
      diagnosticFail()
    }
    if (Buffer.byteLength(JSON.stringify(parsed, null, 2), "utf8") > MAX_PREFLIGHT_DIAGNOSTICS_BYTES) diagnosticFail()
    return parsed
  } catch {
    diagnosticFail()
  }
}

function assertDiagnosticTransition(current: PreflightDiagnostics, next: PreflightDiagnostics): void {
  if (current.runId !== next.runId || current.source !== next.source ||
    current.sourceRunId !== next.sourceRunId || current.sourceAttemptId !== next.sourceAttemptId ||
    next.stages.length < current.stages.length) {
    fail("预检诊断状态转移无效。")
  }
  for (let index = 0; index < current.stages.length; index += 1) {
    const previous = current.stages[index]
    const following = next.stages[index]
    if (JSON.stringify(previous) === JSON.stringify(following)) continue
    if (current.source !== "executed" || previous.state !== "running" || following.state === "running" ||
      previous.startedAt !== following.startedAt) {
      fail("预检诊断状态转移无效。")
    }
  }
  for (let index = current.stages.length; index < next.stages.length; index += 1) {
    if (current.source !== "executed" || (index > 0 && next.stages[index - 1].state !== "passed")) {
      fail("预检诊断状态转移无效。")
    }
  }
}

function assertHandoffDiagnosticTransitions(current: ReviewHandoff, next: ReviewHandoff): void {
  const nextAttempts = new Map(next.attempts.map((attempt) => [attempt.attemptId, attempt]))
  for (const attempt of current.attempts) {
    if (attempt.cleanupUnconfirmed === true && nextAttempts.get(attempt.attemptId)?.cleanupUnconfirmed !== true) {
      fail("进程清理未确认标记不可清除。")
    }
    if (!attempt.preflightDiagnostics) continue
    const following = nextAttempts.get(attempt.attemptId)?.preflightDiagnostics
    if (!following) fail("预检诊断绑定不可删除。")
    assertDiagnosticTransition(attempt.preflightDiagnostics, following)
  }
}

function parseVerification(value: unknown, index: number): ReviewVerification {
  const location = `snapshot.verification[${index}]`
  const item = objectAt(value, location)
  exactKeysAt(item, ["commandId", "label", "exitCode", "startedAt", "finishedAt", "outputSummary"], [], location)
  return {
    commandId: stringAt(item.commandId, `${location}.commandId`),
    label: stringAt(item.label, `${location}.label`),
    exitCode: integerAt(item.exitCode, `${location}.exitCode`),
    startedAt: stringAt(item.startedAt, `${location}.startedAt`),
    finishedAt: stringAt(item.finishedAt, `${location}.finishedAt`),
    outputSummary: stringAt(item.outputSummary, `${location}.outputSummary`),
  }
}

function parseSnapshot(value: unknown): ReviewSnapshot {
  const snapshot = objectAt(value, "snapshot")
  exactKeysAt(
    snapshot,
    [
      "schemaVersion", "snapshotId", "taskId", "projectId", "sessionId", "repositoryRoot",
      "branch", "baseCommit", "headCommit", "commits", "changedFiles", "diffStat",
      "diffSha256", "verification", "warnings", "createdAt",
    ],
    ["unifiedDiff"],
    "snapshot",
  )

  return {
    schemaVersion: schemaVersionAt(snapshot.schemaVersion, "snapshot.schemaVersion"),
    snapshotId: stringAt(snapshot.snapshotId, "snapshot.snapshotId"),
    taskId: stringAt(snapshot.taskId, "snapshot.taskId"),
    projectId: stringAt(snapshot.projectId, "snapshot.projectId"),
    sessionId: stringAt(snapshot.sessionId, "snapshot.sessionId"),
    repositoryRoot: stringAt(snapshot.repositoryRoot, "snapshot.repositoryRoot"),
    branch: stringAt(snapshot.branch, "snapshot.branch"),
    baseCommit: stringAt(snapshot.baseCommit, "snapshot.baseCommit"),
    headCommit: stringAt(snapshot.headCommit, "snapshot.headCommit"),
    commits: arrayAt(snapshot.commits, "snapshot.commits").map((value, index) => {
      const location = `snapshot.commits[${index}]`
      const commit = objectAt(value, location)
      exactKeysAt(commit, ["hash", "committedAt", "subject"], [], location)
      return {
        hash: stringAt(commit.hash, `${location}.hash`),
        committedAt: stringAt(commit.committedAt, `${location}.committedAt`),
        subject: stringAt(commit.subject, `${location}.subject`),
      }
    }),
    changedFiles: arrayAt(snapshot.changedFiles, "snapshot.changedFiles").map((value, index) => {
      const location = `snapshot.changedFiles[${index}]`
      const file = objectAt(value, location)
      exactKeysAt(file, ["path", "status", "safeToExpand"], ["reason"], location)
      return {
        path: stringAt(file.path, `${location}.path`),
        status: stringAt(file.status, `${location}.status`),
        safeToExpand: booleanAt(file.safeToExpand, `${location}.safeToExpand`),
        reason: optionalStringAt(file.reason, `${location}.reason`),
      }
    }),
    diffStat: stringAt(snapshot.diffStat, "snapshot.diffStat"),
    unifiedDiff: optionalStringAt(snapshot.unifiedDiff, "snapshot.unifiedDiff"),
    diffSha256: stringAt(snapshot.diffSha256, "snapshot.diffSha256"),
    verification: arrayAt(snapshot.verification, "snapshot.verification").map(parseVerification),
    warnings: arrayAt(snapshot.warnings, "snapshot.warnings").map((item, index) =>
      stringAt(item, `snapshot.warnings[${index}]`)),
    createdAt: stringAt(snapshot.createdAt, "snapshot.createdAt"),
  }
}

function parseVerdict(value: unknown): ReviewVerdict {
  const verdict = objectAt(value, "verdict")
  exactKeysAt(verdict, ["schemaVersion", "snapshotId", "verdict", "summary", "evidence", "risks", "requiredFixes", "suggestions"], [], "verdict")
  return {
    schemaVersion: schemaVersionAt(verdict.schemaVersion, "verdict.schemaVersion"),
    snapshotId: stringAt(verdict.snapshotId, "verdict.snapshotId"),
    verdict: enumAt(verdict.verdict, VERDICTS, "verdict.verdict"),
    summary: stringAt(verdict.summary, "verdict.summary"),
    evidence: arrayAt(verdict.evidence, "verdict.evidence").map((value, index) => {
      const location = `verdict.evidence[${index}]`
      const evidence = objectAt(value, location)
      exactKeysAt(evidence, ["claim"], ["file"], location)
      return {
        file: optionalStringAt(evidence.file, `${location}.file`),
        claim: stringAt(evidence.claim, `${location}.claim`),
      }
    }),
    risks: arrayAt(verdict.risks, "verdict.risks").map((value, index) => {
      const location = `verdict.risks[${index}]`
      const risk = objectAt(value, location)
      exactKeysAt(risk, ["severity", "finding"], [], location)
      return {
        severity: enumAt(risk.severity, RISK_SEVERITIES, `${location}.severity`),
        finding: stringAt(risk.finding, `${location}.finding`),
      }
    }),
    requiredFixes: arrayAt(verdict.requiredFixes, "verdict.requiredFixes").map((item, index) =>
      stringAt(item, `verdict.requiredFixes[${index}]`)),
    suggestions: arrayAt(verdict.suggestions, "verdict.suggestions").map((item, index) =>
      stringAt(item, `verdict.suggestions[${index}]`)),
  }
}

function parseAttempt(value: unknown, index: number): ReviewAttempt {
  const location = `attempts[${index}]`
  const attempt = objectAt(value, location)
  exactKeysAt(
    attempt,
    ["attemptId", "attemptNumber", "runtimeName", "model", "status", "startedAt"],
    ["finishedAt", "rawOutputPath", "error", "verdict", "preflightDiagnostics", "cleanupUnconfirmed"],
    location,
  )
  const attemptNumber = integerAt(attempt.attemptNumber, `${location}.attemptNumber`)
  if (attemptNumber < 1) fail(`${location}.attemptNumber 必须为正整数。`)
  return {
    attemptId: stringAt(attempt.attemptId, `${location}.attemptId`),
    attemptNumber,
    runtimeName: stringAt(attempt.runtimeName, `${location}.runtimeName`),
    model: stringAt(attempt.model, `${location}.model`),
    status: enumAt(attempt.status, ATTEMPT_STATUSES, `${location}.status`),
    startedAt: stringAt(attempt.startedAt, `${location}.startedAt`),
    finishedAt: optionalStringAt(attempt.finishedAt, `${location}.finishedAt`),
    rawOutputPath: optionalStringAt(attempt.rawOutputPath, `${location}.rawOutputPath`),
    error: optionalStringAt(attempt.error, `${location}.error`),
    verdict: attempt.verdict === undefined ? undefined : parseVerdict(attempt.verdict),
    ...(attempt.preflightDiagnostics === undefined ? {} : { preflightDiagnostics: parsePreflightDiagnostics(attempt.preflightDiagnostics) }),
    ...(Object.prototype.hasOwnProperty.call(attempt, "cleanupUnconfirmed")
      ? { cleanupUnconfirmed: booleanAt(attempt.cleanupUnconfirmed, `${location}.cleanupUnconfirmed`) }
      : {}),
  }
}

function parseHandoff(value: unknown): ReviewHandoff {
  const handoff = objectAt(value, "handoff")
  exactKeysAt(
    handoff,
    ["schemaVersion", "snapshot", "status", "attempts"],
    ["submittedAt", "returnedAt", "escalatedAt", "completedAt"],
    "handoff",
  )
  const attempts = arrayAt(handoff.attempts, "handoff.attempts").map(parseAttempt)
  if (attempts.some((attempt) => attempt.preflightDiagnostics)) {
    const attemptIds = new Set<string>()
    const runIds = new Set<string>()
    for (const attempt of attempts) {
      if (attemptIds.has(attempt.attemptId)) fail("预检诊断绑定无效。")
      attemptIds.add(attempt.attemptId)
      const runId = attempt.preflightDiagnostics?.runId
      if (runId !== undefined) {
        if (runIds.has(runId)) fail("预检诊断绑定无效。")
        runIds.add(runId)
      }
    }
  }
  return {
    schemaVersion: schemaVersionAt(handoff.schemaVersion, "handoff.schemaVersion"),
    snapshot: parseSnapshot(handoff.snapshot),
    status: enumAt(handoff.status, HANDOFF_STATUSES, "handoff.status"),
    submittedAt: optionalStringAt(handoff.submittedAt, "handoff.submittedAt"),
    returnedAt: optionalStringAt(handoff.returnedAt, "handoff.returnedAt"),
    escalatedAt: optionalStringAt(handoff.escalatedAt, "handoff.escalatedAt"),
    completedAt: optionalStringAt(handoff.completedAt, "handoff.completedAt"),
    attempts,
  }
}

function parseContext(value: unknown): ReviewTaskContext {
  const context = objectAt(value, "context")
  exactKeysAt(context, ["schemaVersion", "sessionId", "taskId", "projectId", "repositoryRoot", "baseCommit", "boundAt", "active"], ["decisionId", "proposalDigest", "taskIdentityDigest"], "context")
  const decisionId = optionalStringAt(context.decisionId, "context.decisionId")
  const proposalDigest = optionalStringAt(context.proposalDigest, "context.proposalDigest")
  const taskIdentityDigest = optionalStringAt(context.taskIdentityDigest, "context.taskIdentityDigest")
  if ([decisionId, proposalDigest, taskIdentityDigest].some((value) => value !== undefined)) {
    if (!decisionId || !proposalDigest || !taskIdentityDigest ||
      !/^[0-9a-f]{64}$/.test(proposalDigest) || !/^[0-9a-f]{64}$/.test(taskIdentityDigest)) {
      fail("文档上下文必须同时保存 decisionId 与两个完整 SHA256 摘要。")
    }
  }
  return {
    schemaVersion: schemaVersionAt(context.schemaVersion, "context.schemaVersion"),
    sessionId: stringAt(context.sessionId, "context.sessionId"),
    taskId: stringAt(context.taskId, "context.taskId"),
    projectId: stringAt(context.projectId, "context.projectId"),
    repositoryRoot: stringAt(context.repositoryRoot, "context.repositoryRoot"),
    baseCommit: stringAt(context.baseCommit, "context.baseCommit"),
    boundAt: stringAt(context.boundAt, "context.boundAt"),
    active: booleanAt(context.active, "context.active"),
    ...(decisionId ? { decisionId, proposalDigest, taskIdentityDigest } : {}),
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const result = mutationQueue.then(work, work)
  mutationQueue = result.then(() => undefined, () => undefined)
  return result
}

async function atomicWrite(filePath: string, value: string): Promise<void> {
  const temporaryPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporaryPath, value, { encoding: "utf8", flag: "wx" })
    await rename(temporaryPath, filePath)
  } finally {
    await unlink(temporaryPath).catch(() => undefined)
  }
}

export function createReviewHandoffStore(options?: { paths?: ReviewRuntimePaths }): ReviewHandoffStore {
  const paths = options?.paths ?? createReviewRuntimePaths()

  async function readJson(filePath: string): Promise<unknown | null> {
    try {
      return JSON.parse(await readFile(filePath, "utf8")) as unknown
    } catch (cause) {
      if (errorCode(cause) === "ENOENT") return null
      throw new ReviewHandoffStoreError("交审运行态文件损坏或无法读取。", { cause })
    }
  }

  async function readHandoff(snapshotId: string): Promise<ReviewHandoff | null> {
    try {
      const value = await readJson(paths.handoff(snapshotId))
      return value === null ? null : parseHandoff(value)
    } catch (cause) {
      if (cause instanceof ReviewHandoffStoreError) throw cause
      throw new ReviewHandoffStoreError("无法读取交审快照。", { cause })
    }
  }

  async function listHandoffs(): Promise<ReviewHandoff[]> {
    try {
      const directory = path.join(paths.root, "review-handoffs")
      const rootStats = await lstat(paths.root).catch((cause: unknown) => {
        if (errorCode(cause) === "ENOENT") return null
        throw cause
      })
      if (rootStats === null) return []
      if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) fail("交审运行态根目录不安全。")

      const directoryStats = await lstat(directory).catch((cause: unknown) => {
        if (errorCode(cause) === "ENOENT") return null
        throw cause
      })
      if (directoryStats === null) return []
      if (directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) fail("交审快照目录不安全。")

      const realRoot = await realpath(paths.root)
      const realDirectory = await realpath(directory)
      const relative = path.relative(realRoot, realDirectory)
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) fail("交审快照目录越界。")

      const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort()
      const values: ReviewHandoff[] = []
      for (const name of names) {
        const value = await readJson(path.join(directory, name))
        if (value !== null) {
          const handoff = parseHandoff(value)
          if (name !== `${handoff.snapshot.snapshotId}.json`) {
            fail("交审快照文件名与 snapshotId 不一致。")
          }
          values.push(handoff)
        }
      }
      return values
    } catch (cause) {
      if (cause instanceof ReviewHandoffStoreError) throw cause
      throw new ReviewHandoffStoreError("无法枚举交审快照。", { cause })
    }
  }

  async function assertNoOtherSubmitted(taskId: string, snapshotId: string): Promise<void> {
    const active = (await listHandoffs()).find((item) =>
      item.snapshot.taskId === taskId
      && item.snapshot.snapshotId !== snapshotId
      && item.status === "submitted")
    if (active) fail("该任务已有待审核快照。")
  }

  const store: ReviewHandoffStore = {
    async putContext(context) {
      return enqueue(async () => {
        try {
          await paths.ensureSafe()
          const parsed = parseContext(context)
          await atomicWrite(paths.context(parsed.sessionId), `${JSON.stringify(parsed, null, 2)}\n`)
          return clone(parsed)
        } catch (cause) {
          if (cause instanceof ReviewHandoffStoreError) throw cause
          throw new ReviewHandoffStoreError("无法保存任务上下文。", { cause })
        }
      })
    },

    async getContext(sessionId) {
      try {
        await paths.ensureSafe()
        const value = await readJson(paths.context(sessionId))
        return value === null ? null : clone(parseContext(value))
      } catch (cause) {
        if (cause instanceof ReviewHandoffStoreError) throw cause
        throw new ReviewHandoffStoreError("无法读取任务上下文。", { cause })
      }
    },

    async deactivateContext(sessionId) {
      await enqueue(async () => {
        try {
          await paths.ensureSafe()
          const filePath = paths.context(sessionId)
          const value = await readJson(filePath)
          if (value === null) return
          const context = parseContext(value)
          await atomicWrite(filePath, `${JSON.stringify({ ...context, active: false }, null, 2)}\n`)
        } catch (cause) {
          if (cause instanceof ReviewHandoffStoreError) throw cause
          throw new ReviewHandoffStoreError("无法停用任务上下文。", { cause })
        }
      })
    },

    async createHandoff(handoff) {
      return enqueue(async () => {
        try {
          await paths.ensureSafe()
          const parsed = parseHandoff(handoff)
          const filePath = paths.handoff(parsed.snapshot.snapshotId)
          const existingValue = await readJson(filePath)
          if (existingValue !== null) {
            const existing = parseHandoff(existingValue)
            if (JSON.stringify(existing) !== JSON.stringify(parsed)) {
              fail("相同 snapshotId 已存在不同快照，拒绝覆盖。")
            }
            return { handoff: clone(existing), reused: true }
          }
          if (parsed.status === "submitted") {
            await assertNoOtherSubmitted(parsed.snapshot.taskId, parsed.snapshot.snapshotId)
          }
          await atomicWrite(filePath, `${JSON.stringify(parsed, null, 2)}\n`)
          return { handoff: clone(parsed), reused: false }
        } catch (cause) {
          if (cause instanceof ReviewHandoffStoreError) throw cause
          throw new ReviewHandoffStoreError("无法创建交审快照。", { cause })
        }
      })
    },

    async getHandoff(snapshotId) {
      await paths.ensureSafe().catch((cause) => {
        throw new ReviewHandoffStoreError("交审运行态目录不可用。", { cause })
      })
      const value = await readHandoff(snapshotId)
      return value === null ? null : clone(value)
    },

    async listHandoffs() {
      return clone(await listHandoffs())
    },

    async getActiveHandoffForTask(taskId) {
      const active = (await listHandoffs()).filter((item) =>
        item.snapshot.taskId === taskId && item.status === "submitted")
      if (active.length > 1) fail("该任务存在多个待审核快照，拒绝继续。")
      return active[0] ? clone(active[0]) : null
    },

    async updateHandoff<T>(snapshotId: string, mutate: (current: ReviewHandoff) => Mutation<T> | Promise<Mutation<T>>): Promise<T> {
      return enqueue(async () => {
        try {
          await paths.ensureSafe()
          const current = await readHandoff(snapshotId)
          if (!current) fail("未找到交审快照。")
          const mutation = await mutate(clone(current))
          if (!mutation.next) return mutation.result
          const next = parseHandoff(mutation.next)
          if (next.snapshot.snapshotId !== snapshotId || JSON.stringify(next.snapshot) !== JSON.stringify(current.snapshot)) {
            fail("交审快照正文不可修改。")
          }
          assertHandoffDiagnosticTransitions(current, next)
          if (JSON.stringify(current) === JSON.stringify(next)) return mutation.result
          if (next.status === "submitted") {
            await assertNoOtherSubmitted(next.snapshot.taskId, snapshotId)
          }
          await atomicWrite(paths.handoff(snapshotId), `${JSON.stringify(next, null, 2)}\n`)
          return mutation.result
        } catch (cause) {
          if (cause instanceof ReviewHandoffStoreError) throw cause
          throw new ReviewHandoffStoreError("无法更新交审快照。", { cause })
        }
      })
    },

    async startAttempt(snapshotId, runtimeName, model, now) {
      let created: ReviewAttempt | null = null
      await store.updateHandoff(snapshotId, (current) => {
        const attemptNumber = current.attempts.reduce((maximum, item) =>
          Math.max(maximum, item.attemptNumber), 0) + 1
        const snapshotHash = createHash("sha256").update(snapshotId, "utf8").digest("hex").slice(0, 32)
        created = {
          attemptId: `attempt-${snapshotHash}-${attemptNumber}`,
          attemptNumber,
          runtimeName,
          model,
          status: "running",
          startedAt: now.toISOString(),
        }
        return { next: { ...current, attempts: [...current.attempts, created] }, result: undefined }
      })
      if (!created) fail("无法创建御史审查 attempt。")
      return clone(created)
    },

    async writeRawOutput(attemptId, output) {
      return enqueue(async () => {
        try {
          if (output.length > MAX_RAW_OUTPUT_CHARACTERS) {
            fail(`御史原始输出过长（上限 ${MAX_RAW_OUTPUT_CHARACTERS} 字符）。`)
          }
          await paths.ensureSafe()
          const filePath = paths.rawOutput(attemptId)
          const existing = await readFile(filePath, "utf8").catch((cause: unknown) => {
            if (errorCode(cause) === "ENOENT") return null
            throw cause
          })
          if (existing !== null) {
            if (existing !== output) fail("相同 attemptId 已存在不同原始输出，拒绝覆盖。")
            return filePath
          }
          await atomicWrite(filePath, output)
          return filePath
        } catch (cause) {
          if (cause instanceof ReviewHandoffStoreError) throw cause
          throw new ReviewHandoffStoreError("无法保存御史原始输出。", { cause })
        }
      })
    },
  }

  return store
}
