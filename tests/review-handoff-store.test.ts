import { lstat, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  ReviewHandoffStoreError,
  createReviewHandoffStore,
  parsePreflightDiagnostics,
} from "@/lib/review/handoff-store"
import { createReviewRuntimePaths, type ReviewRuntimePaths } from "@/lib/review/runtime-paths"
import type { PreflightDiagnostics, PreflightStage, ReviewAttempt, ReviewHandoff, ReviewSnapshot } from "@/lib/review/types"

const HASH = "0123456789abcdef0123456789abcdef01234567"
const OTHER_HASH = "89abcdef0123456789abcdef0123456789abcdef"

function snapshot(overrides: Partial<ReviewSnapshot> = {}): ReviewSnapshot {
  return {
    schemaVersion: 1,
    snapshotId: `DCOS-AUTO-REVIEW-1B-${HASH}`,
    taskId: "DCOS-AUTO-REVIEW-1B",
    projectId: "digital-court-os",
    sessionId: "session-1",
    repositoryRoot: "C:\\repo",
    branch: "feat/dcos-auto-review-1b",
    baseCommit: OTHER_HASH,
    headCommit: HASH,
    commits: [{ hash: HASH, committedAt: "2026-08-04T12:00:00+08:00", subject: "task commit" }],
    changedFiles: [{ path: "src/value.ts", status: "M", safeToExpand: true }],
    diffStat: "1 file changed",
    unifiedDiff: "diff --git a/src/value.ts b/src/value.ts",
    diffSha256: "a".repeat(64),
    verification: [{
      commandId: "typecheck",
      label: "TypeScript",
      exitCode: 0,
      startedAt: "2026-08-04T12:00:00+08:00",
      finishedAt: "2026-08-04T12:00:01+08:00",
      outputSummary: "PASS",
    }],
    warnings: [],
    createdAt: "2026-08-04T12:00:02+08:00",
    ...overrides,
  }
}

function handoff(overrides: Partial<ReviewHandoff> = {}): ReviewHandoff {
  return {
    schemaVersion: 1,
    snapshot: snapshot(),
    status: "ready",
    attempts: [],
    ...overrides,
  }
}

const RUN_ID = "01234567-89ab-4cde-8f01-23456789abcd"
const SHARED_RUN_ID = "89abcdef-0123-4567-89ab-cdef01234567"
const DIAGNOSTIC_TIME = "2026-10-12T00:00:00.000Z"

function preflightStage(overrides: Partial<PreflightStage> = {}): PreflightStage {
  const phase = overrides.phase ?? "help"
  const stdoutBytes = phase === "help" ? 20 : phase === "tools_list" ? 7 : 0
  return {
    phase,
    state: "passed",
    startedAt: DIAGNOSTIC_TIME,
    finishedAt: "2026-10-12T00:00:00.001Z",
    elapsedMs: 1,
    pid: 123,
    spawnObserved: true,
    terminationRequested: false,
    killRequestResult: "not_requested",
    exitObserved: true,
    closeObserved: true,
    exitCode: phase === "invalid_toolset" ? 2 : 0,
    signal: null,
    cleanupState: "closed",
    failureCode: null,
    stdoutBytes,
    stderrBytes: 0,
    stdoutCapturedBytes: stdoutBytes,
    stderrCapturedBytes: 0,
    stdoutOmittedBytes: 0,
    stderrOmittedBytes: 0,
    stdoutLimited: false,
    stderrLimited: false,
    utf8TailMask: 0,
    checksMask: phase === "help" ? 7 : phase === "tools_list" ? 9 : 1,
    countsSaturated: false,
    ...overrides,
  }
}

function runningStage(): PreflightStage {
  return preflightStage({
    state: "running", finishedAt: null, elapsedMs: null, pid: null,
    spawnObserved: false, exitObserved: false, closeObserved: false,
    exitCode: null, cleanupState: "pending", stdoutBytes: 0,
    stdoutCapturedBytes: 0, checksMask: 0,
  })
}

function notSpawnedStage(overrides: Partial<PreflightStage> = {}): PreflightStage {
  return preflightStage({
    state: "failed", cleanupState: "not_spawned", failureCode: "SPAWN_FAILED",
    pid: null, spawnObserved: false, exitObserved: false, closeObserved: false,
    exitCode: null, signal: null, terminationRequested: false, killRequestResult: "not_requested",
    stdoutBytes: 0, stderrBytes: 0, stdoutCapturedBytes: 0, stderrCapturedBytes: 0,
    stdoutOmittedBytes: 0, stderrOmittedBytes: 0, stdoutLimited: false, stderrLimited: false,
    utf8TailMask: 0, checksMask: 0, countsSaturated: false,
    ...overrides,
  })
}

const INCONSISTENT_STAGE_CASES: Array<{ label: string; stage: PreflightStage }> = [
  { label: "failed with pending cleanup", stage: preflightStage({ state: "failed", cleanupState: "pending", closeObserved: false, exitObserved: false, exitCode: null, failureCode: "TIMEOUT" }) },
  { label: "closed without observing close", stage: preflightStage({ state: "failed", cleanupState: "closed", closeObserved: false, failureCode: "TIMEOUT" }) },
  { label: "passed with unconfirmed cleanup", stage: preflightStage({ cleanupState: "unconfirmed", closeObserved: false, exitObserved: false, exitCode: null }) },
  { label: "cleanup_unconfirmed with pending cleanup", stage: preflightStage({ state: "cleanup_unconfirmed", cleanupState: "pending", closeObserved: false, exitObserved: false, exitCode: null, failureCode: "TIMEOUT" }) },
  { label: "cleanup_unconfirmed after close", stage: preflightStage({ state: "cleanup_unconfirmed", failureCode: "TIMEOUT" }) },
  { label: "exit_only without observing exit", stage: preflightStage({ state: "cleanup_unconfirmed", cleanupState: "exit_only", exitObserved: false, closeObserved: false, exitCode: null, failureCode: "TIMEOUT" }) },
  { label: "unconfirmed after observing exit", stage: preflightStage({ state: "cleanup_unconfirmed", cleanupState: "unconfirmed", closeObserved: false, failureCode: "TIMEOUT" }) },
  { label: "not_spawned after observing spawn", stage: preflightStage({ state: "failed", cleanupState: "not_spawned", pid: null, exitObserved: false, closeObserved: false, exitCode: null, failureCode: "SPAWN_FAILED" }) },
  { label: "not_spawned with a PID", stage: preflightStage({ state: "failed", cleanupState: "not_spawned", spawnObserved: false, exitObserved: false, closeObserved: false, exitCode: null, failureCode: "SPAWN_FAILED" }) },
  { label: "not_spawned after observing exit", stage: preflightStage({ state: "failed", cleanupState: "not_spawned", spawnObserved: false, pid: null, closeObserved: false, failureCode: "SPAWN_FAILED" }) },
  { label: "not_spawned after observing close", stage: preflightStage({ state: "failed", cleanupState: "not_spawned", spawnObserved: false, pid: null, exitObserved: false, failureCode: "SPAWN_FAILED" }) },
  { label: "running after close", stage: { ...runningStage(), cleanupState: "closed", closeObserved: true } },
  { label: "running with finishedAt", stage: { ...runningStage(), finishedAt: "2026-10-12T00:00:00.001Z" } },
  { label: "running with elapsedMs", stage: { ...runningStage(), elapsedMs: 1 } },
  { label: "terminal without finishedAt", stage: preflightStage({ state: "failed", finishedAt: null, failureCode: "TIMEOUT" }) },
  { label: "terminal without elapsedMs", stage: preflightStage({ state: "failed", elapsedMs: null, failureCode: "TIMEOUT" }) },
  { label: "passed with a failure code", stage: preflightStage({ failureCode: "TIMEOUT" }) },
  { label: "failed without a failure code", stage: preflightStage({ state: "failed" }) },
  { label: "cleanup_unconfirmed without a failure code", stage: preflightStage({ state: "cleanup_unconfirmed", cleanupState: "exit_only", closeObserved: false }) },
  { label: "running with a failure code", stage: { ...runningStage(), failureCode: "TIMEOUT" } },
  { label: "passed closed without observing close", stage: preflightStage({ closeObserved: false }) },
]

const R3_ACTIVITY_GROUPS = ["not_spawned", "pending", "closed", "exit_only", "unconfirmed", "passed"] as const
type ActivityCase = { group: typeof R3_ACTIVITY_GROUPS[number]; label: string; stage: PreflightStage }
const R3_ACTIVITY_CASES: ActivityCase[] = []
const CAPTURE_LIMIT = 8 * 1024 * 1024

function activityCase(group: ActivityCase["group"], label: string, base: PreflightStage, change: Partial<PreflightStage>): void {
  R3_ACTIVITY_CASES.push({ group, label, stage: { ...base, ...change } })
}

const notSpawnedBase = notSpawnedStage()
for (const killRequestResult of ["accepted", "refused", "threw", "unavailable"] as const) {
  activityCase("not_spawned", "no child but termination/" + killRequestResult, notSpawnedBase, { terminationRequested: true, killRequestResult })
  activityCase("not_spawned", "no request but kill/" + killRequestResult, notSpawnedBase, { terminationRequested: false, killRequestResult })
}
for (const [label, change] of [
  ["termination without kill result", { terminationRequested: true }],
  ["PID without spawn", { pid: 123 }], ["spawn observed", { spawnObserved: true }],
  ["exit observed", { exitObserved: true }], ["close observed", { closeObserved: true }],
  ["exit code without event", { exitCode: 0 }], ["signal without event", { signal: "SIGTERM" }],
  ["stdout total", { stdoutBytes: 1 }], ["stderr total", { stderrBytes: 1 }],
  ["stdout captured", { stdoutCapturedBytes: 1 }], ["stderr captured", { stderrCapturedBytes: 1 }],
  ["stdout omitted", { stdoutOmittedBytes: 1 }], ["stderr omitted", { stderrOmittedBytes: 1 }],
  ["stdout limited", { stdoutLimited: true }], ["stderr limited", { stderrLimited: true }],
  ["stdout tail", { utf8TailMask: 1 }], ["stderr tail", { utf8TailMask: 2 }],
  ["both tails", { utf8TailMask: 3 }], ["checks", { checksMask: 1 }], ["saturation", { countsSaturated: true }],
  ["coherent stdout activity", { stdoutBytes: 1, stdoutCapturedBytes: 1 }],
  ["coherent stderr activity", { stderrBytes: 1, stderrCapturedBytes: 1 }],
  ["coherent stdout overflow", { stdoutBytes: CAPTURE_LIMIT + 1, stdoutCapturedBytes: CAPTURE_LIMIT, stdoutOmittedBytes: 1, stdoutLimited: true }],
  ["coherent stderr overflow", { stderrBytes: CAPTURE_LIMIT + 1, stderrCapturedBytes: CAPTURE_LIMIT, stderrOmittedBytes: 1, stderrLimited: true }],
] satisfies Array<[string, Partial<PreflightStage>]>) activityCase("not_spawned", label, notSpawnedBase, change)

const activeBases: Array<{ group: ActivityCase["group"]; stage: PreflightStage }> = [
  { group: "pending", stage: { ...runningStage(), spawnObserved: true, pid: 123 } },
  { group: "closed", stage: preflightStage({ state: "failed", failureCode: "TIMEOUT", checksMask: 0 }) },
  { group: "exit_only", stage: preflightStage({ state: "cleanup_unconfirmed", cleanupState: "exit_only", closeObserved: false, failureCode: "TIMEOUT", checksMask: 0 }) },
  { group: "unconfirmed", stage: preflightStage({ state: "cleanup_unconfirmed", cleanupState: "unconfirmed", exitObserved: false, closeObserved: false, exitCode: null, failureCode: "TIMEOUT", checksMask: 0 }) },
  { group: "passed", stage: preflightStage() },
]
for (const { group, stage } of activeBases) {
  activityCase(group, "PID without spawn", stage, { spawnObserved: false, pid: 123 })
  activityCase(group, "PID above uint32", stage, { pid: 0x100000000 })
  activityCase(group, "request without kill result", stage, { terminationRequested: true, killRequestResult: "not_requested" })
  for (const killRequestResult of ["accepted", "refused", "threw", "unavailable"] as const) {
    activityCase(group, "kill without request/" + killRequestResult, stage, { terminationRequested: false, killRequestResult })
  }
  for (const stream of ["stdout", "stderr"] as const) {
    const bytesKey = stream === "stdout" ? "stdoutBytes" : "stderrBytes"
    const capturedKey = stream === "stdout" ? "stdoutCapturedBytes" : "stderrCapturedBytes"
    const omittedKey = stream === "stdout" ? "stdoutOmittedBytes" : "stderrOmittedBytes"
    const limitedKey = stream === "stdout" ? "stdoutLimited" : "stderrLimited"
    const tailBit = stream === "stdout" ? 1 : 2
    const add = (label: string, values: Partial<PreflightStage>) => activityCase(group, stream + "/" + label, stage, values)
    add("captured above total", { [bytesKey]: 1, [capturedKey]: 2, [omittedKey]: 0, [limitedKey]: false })
    add("capture above limit", { [bytesKey]: CAPTURE_LIMIT + 1, [capturedKey]: CAPTURE_LIMIT + 1, [omittedKey]: 0, [limitedKey]: false })
    add("non-saturated sum mismatch", { [bytesKey]: 3, [capturedKey]: 1, [omittedKey]: 0, [limitedKey]: false })
    add("limited without omitted", { [bytesKey]: 1, [capturedKey]: 1, [omittedKey]: 0, [limitedKey]: true })
    add("omitted before capture fills", { [bytesKey]: 2, [capturedKey]: 1, [omittedKey]: 1, [limitedKey]: true })
    add("omitted without limited", { [bytesKey]: CAPTURE_LIMIT + 1, [capturedKey]: CAPTURE_LIMIT, [omittedKey]: 1, [limitedKey]: false })
    add("saturated total below represented sum", { [bytesKey]: Number.MAX_SAFE_INTEGER, [capturedKey]: CAPTURE_LIMIT, [omittedKey]: Number.MAX_SAFE_INTEGER - CAPTURE_LIMIT - 1, [limitedKey]: true, countsSaturated: true })
    add("saturated counters with false flag", { [bytesKey]: Number.MAX_SAFE_INTEGER, [capturedKey]: CAPTURE_LIMIT, [omittedKey]: Number.MAX_SAFE_INTEGER, [limitedKey]: true, countsSaturated: false })
    add("tail without captured bytes", { [bytesKey]: 0, [capturedKey]: 0, [omittedKey]: 0, [limitedKey]: false, utf8TailMask: tailBit })
  }
  activityCase(group, "saturation without a saturated total", stage, { countsSaturated: true })
  activityCase(group, "unsupported tail bits", stage, { utf8TailMask: 4 })
  activityCase(group, "unsupported phase check bits", stage, { checksMask: 32 })
}
activityCase("pending", "exit code without observed event", activeBases[0].stage, { exitCode: 0 })
activityCase("pending", "signal without observed event", activeBases[0].stage, { signal: "SIGTERM" })
activityCase("pending", "running tail finalized early", activeBases[0].stage, { stdoutBytes: 1, stdoutCapturedBytes: 1, utf8TailMask: 1 })
activityCase("pending", "running checks recorded early", activeBases[0].stage, { checksMask: 1 })
activityCase("closed", "close not observed", activeBases[1].stage, { closeObserved: false })
activityCase("exit_only", "exit not observed", activeBases[2].stage, { exitObserved: false })
activityCase("exit_only", "close observed", activeBases[2].stage, { closeObserved: true })
activityCase("exit_only", "checks after unconfirmed cleanup", activeBases[2].stage, { checksMask: 1 })
activityCase("unconfirmed", "exit code without observed event", activeBases[3].stage, { exitCode: 0 })
activityCase("unconfirmed", "signal without observed event", activeBases[3].stage, { signal: "SIGTERM" })
activityCase("unconfirmed", "exit observed", activeBases[3].stage, { exitObserved: true })
activityCase("unconfirmed", "close observed", activeBases[3].stage, { closeObserved: true })
activityCase("unconfirmed", "checks after unconfirmed cleanup", activeBases[3].stage, { checksMask: 1 })
for (const phase of ["help", "tools_list", "invalid_toolset"] as const) {
  const passed = preflightStage({ phase })
  activityCase("passed", phase + "/partial checks", passed, { checksMask: 0 })
  activityCase("passed", phase + "/wrong exit", passed, { exitCode: phase === "invalid_toolset" ? 0 : 1 })
  activityCase("passed", phase + "/no exit code", passed, { exitCode: null })
  activityCase("passed", phase + "/signaled success", passed, { signal: "SIGTERM" })
  for (const killRequestResult of ["accepted", "refused", "threw", "unavailable"] as const) {
    activityCase("passed", phase + "/termination after success/" + killRequestResult, passed, { terminationRequested: true, killRequestResult })
  }
}

for (const stream of ["stdout", "stderr"] as const) {
  const bytesKey = stream === "stdout" ? "stdoutBytes" : "stderrBytes"
  const capturedKey = stream === "stdout" ? "stdoutCapturedBytes" : "stderrCapturedBytes"
  const omittedKey = stream === "stdout" ? "stdoutOmittedBytes" : "stderrOmittedBytes"
  const limitedKey = stream === "stdout" ? "stdoutLimited" : "stderrLimited"
  activityCase("passed", stream + "/coherent limited success", preflightStage(), {
    [bytesKey]: CAPTURE_LIMIT + 1, [capturedKey]: CAPTURE_LIMIT, [omittedKey]: 1, [limitedKey]: true,
  })
  activityCase("passed", stream + "/coherent saturated success", preflightStage(), {
    [bytesKey]: Number.MAX_SAFE_INTEGER, [capturedKey]: CAPTURE_LIMIT,
    [omittedKey]: Number.MAX_SAFE_INTEGER, [limitedKey]: true, countsSaturated: true,
  })
}

function diagnosticsForStage(stage: PreflightStage): PreflightDiagnostics {
  const phases = ["help", "tools_list", "invalid_toolset"] as const
  const index = phases.indexOf(stage.phase)
  return preflightDiagnostics({ stages: [...phases.slice(0, index).map((phase) => preflightStage({ phase })), stage] })
}

function preflightDiagnostics(overrides: Partial<PreflightDiagnostics> = {}): PreflightDiagnostics {
  return {
    schemaVersion: 1,
    runId: RUN_ID,
    source: "executed",
    sourceRunId: null,
    sourceAttemptId: null,
    stages: [preflightStage()],
    ...overrides,
  }
}

function attempt(overrides: Partial<ReviewAttempt> = {}): ReviewAttempt {
  return {
    attemptId: "attempt-1", attemptNumber: 1, runtimeName: "Hermes",
    model: "fixture", status: "running", startedAt: DIAGNOSTIC_TIME,
    ...overrides,
  }
}

describe("preflight diagnostic schema", () => {


  it.each(R3_ACTIVITY_GROUPS)("rejects the full R3 activity matrix for %s", (group) => {
    for (const { label, stage } of R3_ACTIVITY_CASES.filter((item) => item.group === group)) {
      expect(() => parsePreflightDiagnostics(diagnosticsForStage(stage)), label).toThrow("预检诊断格式无效。")
    }
  })

  it("accepts factual activity boundaries, request outcomes and independent close/exit observations", () => {
    const validStages: PreflightStage[] = [
      notSpawnedStage(), notSpawnedStage({ state: "running", finishedAt: null, elapsedMs: null, failureCode: null }),
      { ...runningStage(), spawnObserved: true, pid: 123 },
      preflightStage({ state: "failed", spawnObserved: false, pid: null, exitObserved: false, exitCode: -1, failureCode: "SPAWN_FAILED", checksMask: 0 }),
      preflightStage({ state: "failed", failureCode: "DIAGNOSTIC_SAVE_FAILED" }),
      preflightStage({ stdoutBytes: CAPTURE_LIMIT, stdoutCapturedBytes: CAPTURE_LIMIT, utf8TailMask: 1 }),
      preflightStage({ state: "cleanup_unconfirmed", cleanupState: "unconfirmed", exitObserved: false, closeObserved: false, exitCode: null, failureCode: "TIMEOUT", checksMask: 0 }),
      ...(["accepted", "refused", "threw", "unavailable"] as const).map((killRequestResult) => preflightStage({
        state: "cleanup_unconfirmed", cleanupState: "exit_only", closeObserved: false, failureCode: "TIMEOUT", checksMask: 0,
        terminationRequested: true, killRequestResult,
      })),
      preflightStage({ state: "cleanup_unconfirmed", cleanupState: "exit_only", closeObserved: false, failureCode: "TIMEOUT", checksMask: 0,
        stdoutBytes: CAPTURE_LIMIT + 1, stdoutCapturedBytes: CAPTURE_LIMIT, stdoutOmittedBytes: 1, stdoutLimited: true }),
      preflightStage({ state: "cleanup_unconfirmed", cleanupState: "exit_only", closeObserved: false, failureCode: "TIMEOUT", checksMask: 0,
        stdoutBytes: Number.MAX_SAFE_INTEGER, stdoutCapturedBytes: CAPTURE_LIMIT, stdoutOmittedBytes: Number.MAX_SAFE_INTEGER,
        stdoutLimited: true, countsSaturated: true }),
    ]
    for (const stage of validStages) expect(parsePreflightDiagnostics(diagnosticsForStage(stage)).stages.at(-1)).toEqual(stage)
  })

  it.each(INCONSISTENT_STAGE_CASES)("rejects contradictory stage evidence: $label", ({ stage }) => {
    expect(() => parsePreflightDiagnostics(preflightDiagnostics({ stages: [stage] })))
      .toThrow("预检诊断格式无效。")
  })

  it("accepts the factual cleanup matrix without treating close as exit or changing the first failure", () => {
    const validStages = [
      { ...runningStage(), cleanupState: "not_spawned" as const },
      runningStage(),
      preflightStage(),
      notSpawnedStage(),
      preflightStage({ state: "failed", spawnObserved: false, pid: null, exitObserved: false, exitCode: -1, failureCode: "SPAWN_FAILED", checksMask: 0 }),
      preflightStage({ state: "failed", spawnObserved: false, pid: null, failureCode: "ABORTED", checksMask: 0 }),
      preflightStage({ state: "cleanup_unconfirmed", cleanupState: "exit_only", closeObserved: false, exitCode: null, signal: "SIGTERM", failureCode: "TIMEOUT", checksMask: 0 }),
      preflightStage({ state: "cleanup_unconfirmed", cleanupState: "unconfirmed", exitObserved: false, closeObserved: false, exitCode: null, failureCode: "STDIN_FAILED", checksMask: 0 }),
    ]
    for (const stage of validStages) {
      expect(parsePreflightDiagnostics(preflightDiagnostics({ stages: [stage] })).stages[0]).toEqual(stage)
    }
  })

  it("projects all 26 fixed stage fields without retaining input references", () => {
    const value = preflightDiagnostics()
    const parsed = parsePreflightDiagnostics(value)
    expect(parsed).toEqual(value)
    expect(parsed).not.toBe(value)
    expect(parsed.stages[0]).not.toBe(value.stages[0])
    expect(Object.keys(parsed.stages[0])).toHaveLength(26)
    expect(Object.keys(parsed.stages[0]).every((key) => key.length <= 24)).toBe(true)
  })

  it.each([
    ["phase", "secret-tool"], ["state", "secret-state"], ["startedAt", "2026-02-30T00:00:00.000Z"],
    ["finishedAt", "secret output"], ["elapsedMs", -1], ["pid", 0], ["spawnObserved", 1],
    ["terminationRequested", "false"], ["killRequestResult", "secret error"], ["exitObserved", null],
    ["closeObserved", "true"], ["exitCode", Number.POSITIVE_INFINITY], ["signal", "SECRET_TOKEN"],
    ["cleanupState", "secret cleanup"], ["failureCode", "SECRET_TOKEN"], ["stdoutBytes", -1],
    ["stderrBytes", Number.MAX_SAFE_INTEGER + 1], ["stdoutCapturedBytes", 0.5], ["stderrCapturedBytes", NaN],
    ["stdoutOmittedBytes", "0"], ["stderrOmittedBytes", null], ["stdoutLimited", 0],
    ["stderrLimited", undefined], ["utf8TailMask", -1], ["checksMask", 0.5], ["countsSaturated", "false"],
  ])("rejects invalid %s using only the fixed safe error", (field, invalid) => {
    expect(() => parsePreflightDiagnostics({
      ...preflightDiagnostics(), stages: [{ ...preflightStage(), [field as string]: invalid }],
    })).toThrow("预检诊断格式无效。")
  })

  it("rejects unknown keys, missing fields, and secret-bearing strings without echoing them", () => {
    const secret = "SECRET_TOKEN_DO_NOT_EXPOSE"
    const values: unknown[] = [
      { ...preflightDiagnostics(), [secret]: secret },
      { ...preflightDiagnostics(), stages: [{ ...preflightStage(), [secret]: secret }] },
      { ...preflightDiagnostics(), runId: secret },
      { ...preflightDiagnostics({ source: "cached", runId: SHARED_RUN_ID, sourceRunId: RUN_ID }), sourceAttemptId: secret + "/raw-path" },
      { ...preflightDiagnostics(), stages: [{ ...preflightStage(), signal: secret }] },
      { ...preflightDiagnostics(), stages: [{ ...preflightStage(), failureCode: secret }] },
    ]
    const missing = { ...preflightStage() } as Partial<PreflightStage>
    delete missing.countsSaturated
    values.push({ ...preflightDiagnostics(), stages: [missing] })
    for (const value of values) {
      let error: unknown
      try { parsePreflightDiagnostics(value) } catch (cause) { error = cause }
      expect(error).toBeInstanceOf(ReviewHandoffStoreError)
      expect((error as Error).message).toBe("预检诊断格式无效。")
      expect((error as Error).message).not.toContain(secret)
    }
  })

  it("rejects sparse arrays, accessors, schema extras, invalid UUIDs and unsafe source IDs", () => {
    const sparse = Array<PreflightStage>(1)
    const accessor = { ...preflightStage() }
    Object.defineProperty(accessor, "failureCode", { enumerable: true, get: () => "SECRET_TOKEN" })
    const values: unknown[] = [
      null, [], { ...preflightDiagnostics(), schemaVersion: 2 },
      { ...preflightDiagnostics(), runId: RUN_ID.toUpperCase() },
      { ...preflightDiagnostics(), stages: sparse },
      { ...preflightDiagnostics(), stages: [accessor] },
      preflightDiagnostics({ source: "cached", runId: SHARED_RUN_ID, sourceRunId: RUN_ID, sourceAttemptId: "x".repeat(65) }),
      preflightDiagnostics({ source: "joined", runId: SHARED_RUN_ID, sourceRunId: RUN_ID, sourceAttemptId: "非ASCII" }),
    ]
    for (const value of values) expect(() => parsePreflightDiagnostics(value)).toThrow("预检诊断格式无效。")
  })

  it("requires fixed order, at most three stages, and only passed predecessors", () => {
    const values = [
      [preflightStage({ phase: "tools_list" })],
      [preflightStage(), preflightStage({ phase: "invalid_toolset" })],
      [runningStage(), preflightStage({ phase: "tools_list" })],
      [preflightStage({ state: "failed" }), preflightStage({ phase: "tools_list" })],
      [preflightStage(), preflightStage({ phase: "tools_list" }), preflightStage({ phase: "invalid_toolset" }), preflightStage()],
    ]
    for (const stages of values) expect(() => parsePreflightDiagnostics(preflightDiagnostics({ stages }))).toThrow("预检诊断格式无效。")
    expect(parsePreflightDiagnostics(preflightDiagnostics({ stages: [] })).stages).toEqual([])
  })

  it("keeps executed and shared source bindings explicit and preserves original timestamps", () => {
    for (const source of ["cached", "joined"] as const) {
      const value = preflightDiagnostics({ source, runId: SHARED_RUN_ID, sourceRunId: RUN_ID, sourceAttemptId: "attempt-1" })
      expect(parsePreflightDiagnostics(value)).toEqual(value)
      expect(parsePreflightDiagnostics({ ...value, sourceAttemptId: null }).sourceAttemptId).toBeNull()
      expect(() => parsePreflightDiagnostics({ ...value, sourceRunId: null })).toThrow(ReviewHandoffStoreError)
      expect(() => parsePreflightDiagnostics({ ...value, sourceRunId: SHARED_RUN_ID })).toThrow(ReviewHandoffStoreError)
      expect(() => parsePreflightDiagnostics({ ...value, stages: [runningStage()] })).toThrow(ReviewHandoffStoreError)
    }
    expect(() => parsePreflightDiagnostics(preflightDiagnostics({ sourceRunId: RUN_ID }))).toThrow(ReviewHandoffStoreError)
    expect(() => parsePreflightDiagnostics(preflightDiagnostics({ sourceAttemptId: "attempt-1" }))).toThrow(ReviewHandoffStoreError)
  })

  it("fits the fixed schema below 8 KiB with factual adapter boundary metadata", () => {
    const capturedLimit = 8 * 1024 * 1024
    const numericBounds: Partial<PreflightStage> = {
      elapsedMs: Number.MAX_SAFE_INTEGER, pid: 0xffffffff,
      stdoutBytes: capturedLimit, stderrBytes: capturedLimit,
      stdoutCapturedBytes: capturedLimit, stderrCapturedBytes: capturedLimit,
      stdoutOmittedBytes: 0, stderrOmittedBytes: 0,
      utf8TailMask: 3, failureCode: null, signal: null, cleanupState: "closed",
      killRequestResult: "not_requested", countsSaturated: false,
      spawnObserved: true, terminationRequested: false, exitObserved: true, closeObserved: true,
      stdoutLimited: false, stderrLimited: false,
    }
    const value = preflightDiagnostics({
      runId: SHARED_RUN_ID, source: "joined", sourceRunId: RUN_ID, sourceAttemptId: "a".repeat(64),
      stages: ["help", "tools_list", "invalid_toolset"].map((phase, index) =>
        preflightStage({
          ...numericBounds, phase: phase as PreflightStage["phase"],
          ...(index === 2 ? {
            state: "cleanup_unconfirmed" as const, cleanupState: "exit_only" as const, closeObserved: false,
            exitCode: null, signal: "SIGTERM" as const, failureCode: "TIMEOUT" as const,
            terminationRequested: true, killRequestResult: "accepted" as const,
            stdoutBytes: Number.MAX_SAFE_INTEGER, stderrBytes: Number.MAX_SAFE_INTEGER,
            stdoutOmittedBytes: Number.MAX_SAFE_INTEGER - capturedLimit,
            stderrOmittedBytes: Number.MAX_SAFE_INTEGER - capturedLimit,
            stdoutLimited: true, stderrLimited: true, countsSaturated: true, checksMask: 0,
          } : { state: "passed" as const, exitCode: 0, checksMask: index === 0 ? 7 : 9 }),
        })),
    })
    const parsed = parsePreflightDiagnostics(value)
    const size = Buffer.byteLength(JSON.stringify(parsed, null, 2), "utf8")
    expect(size).toBeLessThanOrEqual(7852)
    expect(size).toBeLessThan(8192)
    expect(Object.values(parsed.stages[0]).filter((item) => typeof item === "string")
      .every((item) => item.length <= 64 && /^[\x00-\x7f]*$/.test(item))).toBe(true)
  })
})

describe("review handoff store", () => {
  let root: string
  let paths: ReviewRuntimePaths

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "dcos-handoff-store-"))
    paths = createReviewRuntimePaths({ DCOS_RUNTIME_DIR: root })
    await paths.ensureSafe()
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it("lists handoffs read-only and does not create a missing runtime root", async () => {
    const missingRoot = path.join(root, "missing-runtime")
    const missingPaths = createReviewRuntimePaths({ DCOS_RUNTIME_DIR: missingRoot })
    const missingStore = createReviewHandoffStore({ paths: missingPaths })
    await expect(missingStore.listHandoffs()).resolves.toEqual([])
    await expect(lstat(missingRoot)).rejects.toMatchObject({ code: "ENOENT" })

    const store = createReviewHandoffStore({ paths })
    const value = handoff()
    await store.createHandoff(value)
    await expect(store.listHandoffs()).resolves.toEqual([value])
  })

  it("creates one immutable handoff and reuses the same snapshot id", async () => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff()

    await expect(store.createHandoff(value)).resolves.toMatchObject({ reused: false })
    await expect(store.createHandoff(value)).resolves.toMatchObject({ reused: true })
    await expect(store.getHandoff(value.snapshot.snapshotId)).resolves.toEqual(value)
  })

  it("rejects a second snapshot body under an existing snapshot id", async () => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff()
    await store.createHandoff(value)

    await expect(store.createHandoff({
      ...value,
      snapshot: { ...value.snapshot, diffStat: "different" },
    })).rejects.toThrow(ReviewHandoffStoreError)
    await expect(store.getHandoff(value.snapshot.snapshotId)).resolves.toEqual(value)
  })

  it("atomically increments attemptNumber under concurrent starts", async () => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff()
    await store.createHandoff(value)

    const attempts = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      store.startAttempt(value.snapshot.snapshotId, "Hermes", "DeepSeek V4 Flash", new Date(1_800_000_000_000 + index)),
    ))

    expect(attempts.map((item) => item.attemptNumber).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    await expect(store.getHandoff(value.snapshot.snapshotId)).resolves.toMatchObject({ attempts: expect.any(Array) })
  })

  it("preserves failed attempts and allocates the next number on retry", async () => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff()
    await store.createHandoff(value)
    const first = await store.startAttempt(value.snapshot.snapshotId, "Hermes", "DeepSeek V4 Flash", new Date(1_800_000_000_000))
    await store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: {
        ...current,
        attempts: current.attempts.map((attempt) => attempt.attemptId === first.attemptId
          ? { ...attempt, status: "failed", error: "timeout", finishedAt: "2027-01-15T08:00:01.000Z" }
          : attempt),
      },
      result: undefined,
    }))

    const second = await store.startAttempt(value.snapshot.snapshotId, "Hermes", "DeepSeek V4 Flash", new Date(1_800_000_000_100))
    expect(second.attemptNumber).toBe(2)
    const stored = await store.getHandoff(value.snapshot.snapshotId)
    expect(stored?.attempts).toMatchObject([{ status: "failed" }, { status: "running" }])
  })

  it("rejects malformed JSON without replacing it", async () => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff()
    const filePath = paths.handoff(value.snapshot.snapshotId)
    await writeFile(filePath, "{malformed", "utf8")

    await expect(store.getHandoff(value.snapshot.snapshotId)).rejects.toThrow(ReviewHandoffStoreError)
    await expect(store.createHandoff(value)).rejects.toThrow(ReviewHandoffStoreError)
    await expect(readFile(filePath, "utf8")).resolves.toBe("{malformed")
  })

  it("writes raw output only below review-outputs", async () => {
    const store = createReviewHandoffStore({ paths })
    const outputPath = await store.writeRawOutput("attempt-1", "review output")

    expect(path.dirname(outputPath)).toBe(path.join(paths.root, "review-outputs"))
    await expect(readFile(outputPath, "utf8")).resolves.toBe("review output")
    await expect(store.writeRawOutput("../escape", "x")).rejects.toThrow(ReviewHandoffStoreError)
    await expect(store.writeRawOutput("too-large", "x".repeat(200_001))).rejects.toThrow("过长")
  })




  it.each(R3_ACTIVITY_GROUPS)("rejects the R3 activity matrix on create for %s", async (group) => {
    const store = createReviewHandoffStore({ paths })
    const cases = R3_ACTIVITY_CASES.filter((item) => item.group === group)
    for (const [index, { label, stage }] of cases.entries()) {
      const value = handoff({ snapshot: snapshot({ snapshotId: "R3-C-" + group + "-" + index }),
        attempts: [attempt({ preflightDiagnostics: diagnosticsForStage(stage) })] })
      await expect(store.createHandoff(value), label).rejects.toThrow("预检诊断格式无效。")
      await expect(lstat(paths.handoff(value.snapshot.snapshotId)), label).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it.each(R3_ACTIVITY_GROUPS)("rejects the R3 activity matrix on re-read for %s", async (group) => {
    const cases = R3_ACTIVITY_CASES.filter((item) => item.group === group)
    for (const [index, { label, stage }] of cases.entries()) {
      const value = handoff({ snapshot: snapshot({ snapshotId: "R3-R-" + group + "-" + index }),
        attempts: [attempt({ preflightDiagnostics: diagnosticsForStage(stage) })] })
      const filePath = paths.handoff(value.snapshot.snapshotId)
      const content = JSON.stringify(value)
      await writeFile(filePath, content, "utf8")
      const recreated = createReviewHandoffStore({ paths })
      await expect(recreated.getHandoff(value.snapshot.snapshotId), label).rejects.toThrow("预检诊断格式无效。")
      await expect(recreated.listHandoffs(), label).rejects.toThrow("预检诊断格式无效。")
      await expect(recreated.updateHandoff(value.snapshot.snapshotId, (current) => ({ next: current, result: undefined })), label)
        .rejects.toThrow("预检诊断格式无效。")
      await expect(readFile(filePath, "utf8"), label).resolves.toBe(content)
    }
  })

  it.each(R3_ACTIVITY_GROUPS)("rejects the R3 activity matrix on running-to-terminal update for %s", async (group) => {
    const store = createReviewHandoffStore({ paths })
    const cases = R3_ACTIVITY_CASES.filter((item) => item.group === group)
    for (const [index, { label, stage }] of cases.entries()) {
      const initial = diagnosticsForStage({ ...runningStage(), phase: stage.phase })
      const following = stage.state === "running" ? { ...stage, state: "failed" as const,
        finishedAt: "2026-10-12T00:00:00.001Z", elapsedMs: 1, failureCode: "TIMEOUT" as const } : stage
      const value = handoff({ snapshot: snapshot({ snapshotId: "R3-U-" + group + "-" + index }),
        attempts: [attempt({ preflightDiagnostics: initial })] })
      await store.createHandoff(value)
      const filePath = paths.handoff(value.snapshot.snapshotId)
      const content = await readFile(filePath, "utf8")
      await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({
        next: { ...current, attempts: [{ ...current.attempts[0], preflightDiagnostics: diagnosticsForStage(following) }] }, result: undefined,
      })), label).rejects.toThrow("预检诊断格式无效。")
      await expect(readFile(filePath, "utf8"), label).resolves.toBe(content)
      await expect(createReviewHandoffStore({ paths }).getHandoff(value.snapshot.snapshotId), label).resolves.toEqual(value)
    }
  })

  it.each(INCONSISTENT_STAGE_CASES.slice(0, 4))("rejects contradictory evidence when creating a fixture handoff: $label", async ({ stage }) => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff({ attempts: [attempt({ preflightDiagnostics: preflightDiagnostics({ stages: [stage] }) })] })
    await expect(store.createHandoff(value)).rejects.toThrow("预检诊断格式无效。")
    await expect(lstat(paths.handoff(value.snapshot.snapshotId))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each(INCONSISTENT_STAGE_CASES.slice(0, 4))("rejects contradictory running-to-terminal fixture updates without rewriting: $label", async ({ stage }) => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff({ attempts: [attempt({ preflightDiagnostics: preflightDiagnostics({ stages: [runningStage()] }) })] })
    await store.createHandoff(value)
    const filePath = paths.handoff(value.snapshot.snapshotId)
    const content = await readFile(filePath, "utf8")
    await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [{ ...current.attempts[0], preflightDiagnostics: preflightDiagnostics({ stages: [stage] }) }] },
      result: undefined,
    }))).rejects.toThrow("预检诊断格式无效。")
    await expect(readFile(filePath, "utf8")).resolves.toBe(content)
    await expect(createReviewHandoffStore({ paths }).getHandoff(value.snapshot.snapshotId)).resolves.toEqual(value)
  })

  it.each(INCONSISTENT_STAGE_CASES.slice(0, 4))("rejects contradictory persisted fixture evidence after recreating the store: $label", async ({ stage }) => {
    const value = handoff({ attempts: [attempt({ preflightDiagnostics: preflightDiagnostics({ stages: [stage] }) })] })
    const filePath = paths.handoff(value.snapshot.snapshotId)
    const content = JSON.stringify(value)
    await writeFile(filePath, content, "utf8")
    const recreated = createReviewHandoffStore({ paths })
    await expect(recreated.getHandoff(value.snapshot.snapshotId)).rejects.toThrow("预检诊断格式无效。")
    await expect(recreated.listHandoffs()).rejects.toThrow("预检诊断格式无效。")
    await expect(recreated.updateHandoff(value.snapshot.snapshotId, (current) => ({ next: current, result: undefined })))
      .rejects.toThrow("预检诊断格式无效。")
    await expect(readFile(filePath, "utf8")).resolves.toBe(content)
  })

  it("reads legacy attempts without diagnostics after recreating the fixture store", async () => {
    const value = handoff({ attempts: [attempt({ status: "failed", error: "old error" })] })
    await createReviewHandoffStore({ paths }).createHandoff(value)
    const recreated = createReviewHandoffStore({ paths })
    const stored = await recreated.getHandoff(value.snapshot.snapshotId)
    expect(stored).toEqual(value)
    expect(stored?.attempts[0]).not.toHaveProperty("preflightDiagnostics")
    expect(stored?.attempts[0]).not.toHaveProperty("cleanupUnconfirmed")
  })


  it.each([null, 1, "true", undefined])("rejects a present non-boolean cleanupUnconfirmed flag: %s", async (invalid) => {
    const store = createReviewHandoffStore({ paths })
    const malformed = handoff({ attempts: [{ ...attempt(), cleanupUnconfirmed: invalid } as unknown as ReviewAttempt] })
    await expect(store.createHandoff(malformed)).rejects.toThrow("cleanupUnconfirmed 必须是布尔值。")
    await expect(lstat(paths.handoff(malformed.snapshot.snapshotId))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("retains the optional formal cleanup flag after recreating the fixture store", async () => {
    const value = handoff({ attempts: [attempt({ status: "failed", cleanupUnconfirmed: true })] })
    await createReviewHandoffStore({ paths }).createHandoff(value)
    const recreated = createReviewHandoffStore({ paths })
    await expect(recreated.getHandoff(value.snapshot.snapshotId)).resolves.toEqual(value)
    await expect(recreated.listHandoffs()).resolves.toEqual([value])
  })

  it("allows an explicit false flag and persists a one-way true flag without a clearing path", async () => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff({ attempts: [attempt({ cleanupUnconfirmed: false })] })
    await store.createHandoff(value)
    await expect(store.getHandoff(value.snapshot.snapshotId)).resolves.toEqual(value)
    await store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [{ ...current.attempts[0], status: "failed", cleanupUnconfirmed: true }] }, result: undefined,
    }))
    const filePath = paths.handoff(value.snapshot.snapshotId)
    const content = await readFile(filePath, "utf8")
    await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [{ ...current.attempts[0], cleanupUnconfirmed: false }] }, result: undefined,
    }))).rejects.toThrow("清理未确认标记不可清除")
    await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => {
      const nextAttempt = { ...current.attempts[0] }
      delete nextAttempt.cleanupUnconfirmed
      return { next: { ...current, attempts: [nextAttempt] }, result: undefined }
    })).rejects.toThrow("清理未确认标记不可清除")
    await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [] }, result: undefined,
    }))).rejects.toThrow("清理未确认标记不可清除")
    await expect(readFile(filePath, "utf8")).resolves.toBe(content)
    await expect(createReviewHandoffStore({ paths }).getHandoff(value.snapshot.snapshotId)).resolves.toMatchObject({
      attempts: [{ status: "failed", cleanupUnconfirmed: true }],
    })
  })

  it("persists running-to-terminal and ordered append transitions in fixture storage", async () => {
    const store = createReviewHandoffStore({ paths })
    const initial = preflightDiagnostics({ stages: [runningStage()] })
    const value = handoff({ attempts: [attempt({ preflightDiagnostics: initial })] })
    await store.createHandoff(value)
    const save = async (diagnostics: PreflightDiagnostics) => store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [{ ...current.attempts[0], preflightDiagnostics: diagnostics }] }, result: undefined,
    }))
    await save(preflightDiagnostics())
    await save(preflightDiagnostics({ stages: [preflightStage(), { ...runningStage(), phase: "tools_list" }] }))
    await save(preflightDiagnostics({ stages: [preflightStage(), preflightStage({ phase: "tools_list" })] }))
    const final = preflightDiagnostics({ stages: [
      preflightStage(), preflightStage({ phase: "tools_list" }), preflightStage({ phase: "invalid_toolset" }),
    ] })
    await save(final)
    await expect(createReviewHandoffStore({ paths }).getHandoff(value.snapshot.snapshotId))
      .resolves.toMatchObject({ attempts: [{ preflightDiagnostics: final }] })
  })

  it("rejects report rebinding, deletion, running rewrites, and changed terminal evidence", async () => {
    const store = createReviewHandoffStore({ paths })
    const initial = preflightDiagnostics({ stages: [runningStage()] })
    const value = handoff({ attempts: [attempt({ preflightDiagnostics: initial })] })
    await store.createHandoff(value)
    const replace = async (diagnostics: PreflightDiagnostics | undefined) => store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [{ ...current.attempts[0], preflightDiagnostics: diagnostics }] }, result: undefined,
    }))
    await expect(replace({ ...initial, runId: SHARED_RUN_ID })).rejects.toThrow(ReviewHandoffStoreError)
    await expect(replace({ ...initial, source: "joined", sourceRunId: SHARED_RUN_ID, sourceAttemptId: "attempt-2", stages: [preflightStage()] }))
      .rejects.toThrow(ReviewHandoffStoreError)
    await expect(replace(undefined)).rejects.toThrow("不可删除")
    await expect(replace({ ...initial, stages: [{ ...runningStage(), spawnObserved: true, pid: 123 }] }))
      .rejects.toThrow("状态转移无效")
    await expect(replace({ ...initial, stages: [preflightStage({ startedAt: "2026-10-12T00:00:01.000Z" })] }))
      .rejects.toThrow("状态转移无效")
    await expect(replace({ ...initial, stages: [runningStage(), preflightStage({ phase: "tools_list" })] }))
      .rejects.toThrow(ReviewHandoffStoreError)
    const completed = preflightDiagnostics()
    await replace(completed)
    const bytes = await readFile(paths.handoff(value.snapshot.snapshotId), "utf8")
    await expect(replace({ ...completed, stages: [preflightStage({ stdoutBytes: 21, stdoutCapturedBytes: 21 })] })).rejects.toThrow("状态转移无效")
    await expect(replace({ ...completed, stages: [] })).rejects.toThrow("状态转移无效")
    await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({ next: { ...current, attempts: [] }, result: undefined })))
      .rejects.toThrow("不可删除")
    await expect(readFile(paths.handoff(value.snapshot.snapshotId), "utf8")).resolves.toBe(bytes)
  })

  it.each(["executed", "cached", "joined"] as const)("keeps repeated %s terminal events read-only", async (source) => {
    const store = createReviewHandoffStore({ paths })
    const diagnostics = source === "executed" ? preflightDiagnostics() : preflightDiagnostics({
      source, runId: SHARED_RUN_ID, sourceRunId: RUN_ID, sourceAttemptId: "original-attempt",
    })
    const value = handoff({ attempts: [attempt({ preflightDiagnostics: diagnostics })] })
    await store.createHandoff(value)
    const filePath = paths.handoff(value.snapshot.snapshotId)
    const sentinel = new Date("2000-01-01T00:00:00.000Z")
    await utimes(filePath, sentinel, sentinel)
    const content = await readFile(filePath, "utf8")
    await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [{ ...current.attempts[0], preflightDiagnostics: structuredClone(diagnostics) }] },
      result: "same-event",
    }))).resolves.toBe("same-event")
    expect((await lstat(filePath)).mtimeMs).toBe(sentinel.getTime())
    await expect(readFile(filePath, "utf8")).resolves.toBe(content)
    await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [{ ...current.attempts[0], preflightDiagnostics: {
        ...diagnostics, stages: [preflightStage({ elapsedMs: 2 })],
      } }] }, result: undefined,
    }))).rejects.toThrow("状态转移无效")
  })

  it("rejects shared source rebinding and reuse of a run ID on another attempt", async () => {
    const store = createReviewHandoffStore({ paths })
    const diagnostics = preflightDiagnostics({
      source: "joined", runId: SHARED_RUN_ID, sourceRunId: RUN_ID, sourceAttemptId: "original-attempt",
    })
    const value = handoff({ attempts: [attempt({ preflightDiagnostics: diagnostics })] })
    await store.createHandoff(value)
    for (const changed of [
      { ...diagnostics, source: "cached" as const },
      { ...diagnostics, sourceAttemptId: "different-attempt" },
      { ...diagnostics, sourceAttemptId: null },
      { ...diagnostics, sourceRunId: "11111111-2222-4333-8444-555555555555" },
    ]) {
      await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({
        next: { ...current, attempts: [{ ...current.attempts[0], preflightDiagnostics: changed }] }, result: undefined,
      }))).rejects.toThrow("状态转移无效")
    }
    await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [...current.attempts, attempt({ attemptId: "attempt-2", attemptNumber: 2, preflightDiagnostics: diagnostics })] },
      result: undefined,
    }))).rejects.toThrow("绑定无效")
  })

  it("preserves incomplete diagnostics when only the enclosing attempt fails", async () => {
    const store = createReviewHandoffStore({ paths })
    const diagnostics = preflightDiagnostics({ stages: [runningStage()] })
    const value = handoff({ attempts: [attempt({ preflightDiagnostics: diagnostics })] })
    await store.createHandoff(value)
    await store.updateHandoff(value.snapshot.snapshotId, (current) => ({
      next: { ...current, attempts: [{ ...current.attempts[0], status: "failed", error: "DIAGNOSTIC_SAVE_FAILED" }] }, result: undefined,
    }))
    await expect(createReviewHandoffStore({ paths }).getHandoff(value.snapshot.snapshotId)).resolves.toMatchObject({
      attempts: [{ status: "failed", preflightDiagnostics: diagnostics }],
    })
  })

  it("retains cleanup flags and output counters when a fixture store is recreated", async () => {
    const diagnostics = preflightDiagnostics({ stages: [preflightStage({
      state: "cleanup_unconfirmed", terminationRequested: true, killRequestResult: "refused",
      exitObserved: true, closeObserved: false, exitCode: null, signal: "SIGTERM",
      cleanupState: "exit_only", failureCode: "TIMEOUT", stdoutBytes: 8 * 1024 * 1024 + 6,
      stdoutCapturedBytes: 8 * 1024 * 1024, stdoutOmittedBytes: 6, stdoutLimited: true,
      utf8TailMask: 1, checksMask: 0, countsSaturated: false,
    })] })
    const value = handoff({ attempts: [attempt({ status: "failed", preflightDiagnostics: diagnostics })] })
    await createReviewHandoffStore({ paths }).createHandoff(value)
    const recreated = createReviewHandoffStore({ paths })
    await expect(recreated.getHandoff(value.snapshot.snapshotId)).resolves.toEqual(value)
    await expect(recreated.listHandoffs()).resolves.toEqual([value])
  })

  it("rejects malformed stored diagnostics without replacing fixture content", async () => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff({ attempts: [attempt()] })
    const poisoned = { ...value, attempts: [{ ...attempt(), preflightDiagnostics: {
      ...preflightDiagnostics(), stages: [{ ...preflightStage(), rawOutput: "SECRET_TOKEN" }],
    } }] }
    const filePath = paths.handoff(value.snapshot.snapshotId)
    const content = JSON.stringify(poisoned)
    await writeFile(filePath, content, "utf8")
    await expect(store.getHandoff(value.snapshot.snapshotId)).rejects.toThrow("预检诊断格式无效。")
    await expect(store.listHandoffs()).rejects.toThrow("预检诊断格式无效。")
    await expect(store.updateHandoff(value.snapshot.snapshotId, (current) => ({ next: current, result: undefined })))
      .rejects.toThrow("预检诊断格式无效。")
    await expect(readFile(filePath, "utf8")).resolves.toBe(content)
  })

  it("marks only one submitted handoff active for a task", async () => {
    const store = createReviewHandoffStore({ paths })
    const first = handoff({ status: "submitted", submittedAt: "2026-08-04T12:00:03+08:00" })
    const secondSnapshot = snapshot({
      snapshotId: `DCOS-AUTO-REVIEW-1B-${OTHER_HASH}`,
      headCommit: OTHER_HASH,
    })
    const second = handoff({ snapshot: secondSnapshot })
    await store.createHandoff(first)
    await store.createHandoff(second)

    await expect(store.updateHandoff(second.snapshot.snapshotId, (current) => ({
      next: { ...current, status: "submitted", submittedAt: "2026-08-04T12:01:00+08:00" },
      result: undefined,
    }))).rejects.toThrow("已有待审核快照")
    await expect(store.getActiveHandoffForTask(first.snapshot.taskId)).resolves.toEqual(first)
  })

  it.each(["completed", "escalated"] as const)("keeps %s handoffs available to history without making them active", async (status) => {
    const store = createReviewHandoffStore({ paths })
    const value = handoff({ status })
    await store.createHandoff(value)
    await expect(store.getActiveHandoffForTask(value.snapshot.taskId)).resolves.toBeNull()
    await expect(store.listHandoffs()).resolves.toEqual([value])
  })
})
