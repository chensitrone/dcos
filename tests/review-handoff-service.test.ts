import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createCourtBoardStore } from "@/lib/court-board-store"
import { COMPLETE_FINAL_REVIEW_PROMPT_LIMITS } from "@/lib/final-review-prompt"
import { createReviewHandoffStore } from "@/lib/review/handoff-store"
import {
  ReviewHandoffServiceError,
  createReviewHandoffService,
} from "@/lib/review/handoff-service"
import { createReviewRuntimePaths } from "@/lib/review/runtime-paths"
import type { PreflightDiagnostics, ReviewSnapshot, ReviewVerification } from "@/lib/review/types"
import type { CourtBoardItem, FinalReviewDiffInput } from "@/lib/types"

const BASE = "1".repeat(40)
const HEAD = "2".repeat(40)
const SECRET = "secret-token C:\\private\\credentials.env stack:password"

function diagnostics(): PreflightDiagnostics {
  return {
    schemaVersion: 1, runId: "12345678-1234-4234-8234-123456789abc", source: "joined",
    sourceRunId: "abcdefab-1234-4234-8234-123456789abc", sourceAttemptId: "attempt-owner",
    stages: [{
      phase: "help", state: "passed", startedAt: "2026-08-04T04:10:00.000Z",
      finishedAt: "2026-08-04T04:10:01.000Z", elapsedMs: 1000, pid: 42, spawnObserved: true,
      terminationRequested: false, killRequestResult: "not_requested", exitObserved: true,
      closeObserved: true, exitCode: 0, signal: null, cleanupState: "closed", failureCode: null,
      stdoutBytes: 4, stderrBytes: 0, stdoutCapturedBytes: 4, stderrCapturedBytes: 0,
      stdoutOmittedBytes: 0, stderrOmittedBytes: 0, stdoutLimited: false, stderrLimited: false,
      utf8TailMask: 0, checksMask: 7, countsSaturated: false,
    }],
  }
}

function boardItem(): CourtBoardItem {
  return {
    id: "DCOS-AUTO-REVIEW-1B",
    threadId: "thread-1",
    fromOfficialId: "works",
    toOfficialId: "censorate",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status: "in_progress",
    title: "Auto review",
    body: "Implement auto review",
    createdAt: "2026-08-04T12:00:00+08:00",
    updatedAt: "2026-08-04T12:00:00+08:00",
    comments: [],
  }
}

describe("review handoff service", () => {
  let root: string
  let repositoryRoot: string
  let gitHead: string
  let dirty: boolean
  let verificationExitCode: number
  let evidenceVersion: number

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "dcos-handoff-service-"))
    repositoryRoot = path.join(root, "repository")
    await writeFile(path.join(root, "court_board.json"), `${JSON.stringify([boardItem()], null, 2)}\n`, "utf8")
    await import("node:fs/promises").then(({ mkdir }) => mkdir(repositoryRoot, { recursive: true }))
    gitHead = BASE
    dirty = false
    verificationExitCode = 0
    evidenceVersion = 1
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  function harness() {
    const boardStore = createCourtBoardStore({
      filePath: path.join(root, "court_board.json"),
      backupDir: path.join(root, "backups"),
    })
    const handoffStore = createReviewHandoffStore({
      paths: createReviewRuntimePaths({ DCOS_RUNTIME_DIR: path.join(root, "runtime") }),
    })
    const verification: ReviewVerification[] = [{
      commandId: "typecheck",
      label: "TypeScript",
      exitCode: verificationExitCode,
      startedAt: "2026-08-04T12:01:00+08:00",
      finishedAt: "2026-08-04T12:01:01+08:00",
      outputSummary: verificationExitCode === 0 ? "PASS" : "FAIL",
    }]
    const collectEvidence = vi.fn(async ({ baseCommit, headCommit }: { root: string; baseCommit: string; headCommit: string }): Promise<FinalReviewDiffInput> => ({
      projectId: "digital-court-os",
      baseCommit,
      headCommit,
      changedFiles: [{ path: "lib/value.ts", status: "M", safeToExpand: true }],
      diffStat: "1 file changed",
      unifiedDiff: `diff-version-${evidenceVersion}`,
      truncated: false,
      warnings: [],
    }))
    const git = {
      head: vi.fn(async () => gitHead),
      branch: vi.fn(async () => "feat/dcos-auto-review-1b"),
      isAncestor: vi.fn(async () => true),
      commits: vi.fn(async (): Promise<Array<ReviewSnapshot["commits"][number] & { parentCount: number }>> => [{
        hash: HEAD,
        committedAt: "2026-08-04T12:02:00+08:00",
        subject: "feat: work [DCOS-AUTO-REVIEW-1B]",
        parentCount: 1,
      }]),
      hasReviewedDirtyFiles: vi.fn(async () => dirty),
    }
    const service = createReviewHandoffService({
      boardStore,
      handoffStore,
      resolveProjectRoot: (projectId) => projectId === "digital-court-os" ? repositoryRoot : null,
      collectEvidence,
      runVerification: vi.fn(async () => verification),
      git,
      now: () => new Date("2026-08-04T04:03:00.000Z"),
    })
    return { service, boardStore, handoffStore, git, collectEvidence }
  }

  async function bindAndPrepare(service: ReturnType<typeof createReviewHandoffService>) {
    await service.bindContext({
      sessionId: "session-1",
      taskId: "DCOS-AUTO-REVIEW-1B",
      projectId: "digital-court-os",
      cwd: repositoryRoot,
    })
    gitHead = HEAD
    return service.prepareSnapshot({ sessionId: "session-1", taskId: "DCOS-AUTO-REVIEW-1B", headCommit: HEAD })
  }

  async function seedVerdict(
    handoffStore: ReturnType<typeof createReviewHandoffStore>,
    snapshotId: string,
    verdict: "needs-revision" | "rejected" | "approved" | "escalated",
  ) {
    await handoffStore.updateHandoff(snapshotId, (current) => ({
      next: {
        ...current,
        attempts: [{
          attemptId: "attempt-1",
          attemptNumber: 1,
          runtimeName: "Hermes",
          model: "DeepSeek V4 Flash",
          status: "completed",
          startedAt: "2026-08-04T04:04:00.000Z",
          finishedAt: "2026-08-04T04:04:30.000Z",
          verdict: {
            schemaVersion: 1,
            snapshotId,
            verdict,
            summary: "处置测试结论。",
            evidence: [],
            risks: [],
            requiredFixes: [],
            suggestions: [],
          },
        }],
      },
      result: undefined,
    }))
  }

  it("binds a valid session to an in-progress board item and server HEAD", async () => {
    const { service } = harness()
    const context = await service.bindContext({
      sessionId: "session-1",
      taskId: "DCOS-AUTO-REVIEW-1B",
      projectId: "digital-court-os",
      cwd: repositoryRoot,
    })
    expect(context).toMatchObject({ baseCommit: BASE, repositoryRoot, active: true })
  })

  it("rejects a task outside the registered repository", async () => {
    const { service } = harness()
    await expect(service.bindContext({
      sessionId: "session-1",
      taskId: "DCOS-AUTO-REVIEW-1B",
      projectId: "digital-court-os",
      cwd: path.join(root, "outside"),
    })).rejects.toMatchObject({ code: "review-context-invalid" })
  })

  it("prepares one stable snapshot for taskId plus headCommit", async () => {
    const { service, collectEvidence } = harness()
    const first = await bindAndPrepare(service)
    const second = await service.prepareSnapshot({ sessionId: "session-1", taskId: "DCOS-AUTO-REVIEW-1B", headCommit: HEAD })
    expect(first.handoff.snapshot.snapshotId).toBe(`DCOS-AUTO-REVIEW-1B-${HEAD}`)
    expect(second).toMatchObject({ reused: true, handoff: first.handoff })
    expect(collectEvidence).toHaveBeenCalledWith({ root: repositoryRoot, baseCommit: BASE, headCommit: HEAD, profile: "generic-complete" })
  })

  it.each(["collector-error", "truncated", "unsafe", "empty", "wrong-range", "warning", "oversize-prompt"] as const)(
    "rejects %s before freezing or writing the board", async (kind) => {
      const { service, collectEvidence, handoffStore, boardStore } = harness()
      const evidence: FinalReviewDiffInput = {
        projectId: "digital-court-os", baseCommit: BASE, headCommit: HEAD,
        changedFiles: [{ path: "lib/value.ts", status: "M", safeToExpand: true }],
        diffStat: "1 file changed", unifiedDiff: "complete evidence", truncated: false, warnings: [],
      }
      if (kind === "collector-error") collectEvidence.mockRejectedValue(new Error("U80 exceeds limit"))
      else {
        if (kind === "truncated") evidence.truncated = true
        if (kind === "unsafe") evidence.changedFiles[0].safeToExpand = false
        if (kind === "empty") evidence.unifiedDiff = ""
        if (kind === "wrong-range") evidence.headCommit = BASE
        if (kind === "warning") evidence.warnings = ["upstream 已截断"]
        if (kind === "oversize-prompt") evidence.unifiedDiff = "x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters)
        collectEvidence.mockResolvedValue(evidence)
      }
      const before = await boardStore.read()
      await expect(bindAndPrepare(service)).rejects.toMatchObject({ code: "review-evidence-mismatch" })
      expect(await handoffStore.listHandoffs()).toEqual([])
      expect(await boardStore.read()).toEqual(before)
    },
  )

  it("rejects oversized current metadata before submit and preserves the ready snapshot", async () => {
    const { service, handoffStore, boardStore } = harness()
    const prepared = await bindAndPrepare(service)
    const frozen = JSON.stringify(prepared.handoff)
    await boardStore.update((items) => ({ next: items.map((item) => ({ ...item, body: "x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters) })), result: undefined }))
    const before = await boardStore.read()
    await expect(service.submitHandoff({ taskId: "DCOS-AUTO-REVIEW-1B", sessionId: "session-1", snapshotId: prepared.handoff.snapshot.snapshotId }))
      .rejects.toMatchObject({ code: "review-evidence-mismatch" })
    expect(await boardStore.read()).toEqual(before)
    expect(JSON.stringify(await handoffStore.getHandoff(prepared.handoff.snapshot.snapshotId))).toBe(frozen)
  })

  it("rejects missing task id in commit messages", async () => {
    const { service, git } = harness()
    git.commits.mockResolvedValueOnce([{ hash: HEAD, committedAt: "2026-08-04T12:02:00+08:00", subject: "unscoped commit", parentCount: 1 }])
    await service.bindContext({ sessionId: "session-1", taskId: "DCOS-AUTO-REVIEW-1B", projectId: "digital-court-os", cwd: repositoryRoot })
    gitHead = HEAD
    await expect(service.prepareSnapshot({ sessionId: "session-1", taskId: "DCOS-AUTO-REVIEW-1B", headCommit: HEAD }))
      .rejects.toMatchObject({ code: "review-evidence-mismatch" })
  })

  it("rejects dirty reviewed files and failed required checks", async () => {
    const dirtyHarness = harness()
    dirty = true
    await dirtyHarness.service.bindContext({ sessionId: "session-1", taskId: "DCOS-AUTO-REVIEW-1B", projectId: "digital-court-os", cwd: repositoryRoot })
    gitHead = HEAD
    await expect(dirtyHarness.service.prepareSnapshot({ sessionId: "session-1", taskId: "DCOS-AUTO-REVIEW-1B", headCommit: HEAD }))
      .rejects.toMatchObject({ code: "review-evidence-mismatch" })

    dirty = false
    verificationExitCode = 1
    const failedChecks = harness()
    await failedChecks.service.bindContext({ sessionId: "session-2", taskId: "DCOS-AUTO-REVIEW-1B", projectId: "digital-court-os", cwd: repositoryRoot })
    gitHead = HEAD
    await expect(failedChecks.service.prepareSnapshot({ sessionId: "session-2", taskId: "DCOS-AUTO-REVIEW-1B", headCommit: HEAD }))
      .rejects.toMatchObject({ code: "review-verification-failed" })
  })

  it("server recomputation rejects a client snapshot hash mismatch", async () => {
    const { service } = harness()
    const prepared = await bindAndPrepare(service)
    evidenceVersion = 2
    await expect(service.submitHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      sessionId: "session-1",
      snapshotId: prepared.handoff.snapshot.snapshotId,
    })).rejects.toMatchObject({ code: "review-evidence-mismatch" })
  })

  it("submits report plus review_pending in one transaction and reuses repeats", async () => {
    const { service, boardStore } = harness()
    const prepared = await bindAndPrepare(service)
    const first = await service.submitHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      sessionId: "session-1",
      snapshotId: prepared.handoff.snapshot.snapshotId,
    })
    const second = await service.submitHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      sessionId: "session-1",
      snapshotId: prepared.handoff.snapshot.snapshotId,
    })
    const stored = (await boardStore.read())[0]
    expect(first.item.status).toBe("review_pending")
    expect(second.reused).toBe(true)
    expect(stored?.comments?.filter((entry) => entry.type === "汇报" && entry.body.includes(prepared.handoff.snapshot.snapshotId))).toHaveLength(1)
  })

  it.each(["submitted", "completed", "escalated"] as const)("returns sanitized %s review receipts without private output or repository paths", async (status) => {
    const { service, boardStore, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    await service.submitHandoff({ taskId: "DCOS-AUTO-REVIEW-1B", sessionId: "session-1", snapshotId: prepared.handoff.snapshot.snapshotId })
    await seedVerdict(handoffStore, prepared.handoff.snapshot.snapshotId, status === "escalated" ? "escalated" : "approved")
    const privateOutputPath = path.join(root, "runtime", "review-outputs", "private-review.txt")
    await handoffStore.updateHandoff(prepared.handoff.snapshot.snapshotId, (current) => ({
      next: { ...current, status, attempts: current.attempts.map((attempt) => ({ ...attempt, rawOutputPath: privateOutputPath })) },
      result: undefined,
    }))
    const before = { board: await boardStore.read(), handoffs: await handoffStore.listHandoffs() }
    const publicState = await service.getPublicReviewState("DCOS-AUTO-REVIEW-1B")
    const serialized = JSON.stringify(publicState)
    expect(publicState).toMatchObject({
      snapshotId: prepared.handoff.snapshot.snapshotId,
      handoffStatus: status,
      changedFileCount: 1,
      verification: { passed: 1, failed: 0 },
      latestAttempt: { attemptId: "attempt-1", status: "completed", finishedAt: "2026-08-04T04:04:30.000Z" },
      latestVerdict: { verdict: status === "escalated" ? "escalated" : "approved" },
    })
    expect(serialized).not.toContain("repositoryRoot")
    expect(serialized).not.toContain("rawOutputPath")
    expect(serialized).not.toContain(repositoryRoot)
    expect(serialized).not.toContain(privateOutputPath)
    expect(serialized).not.toContain(prepared.handoff.snapshot.unifiedDiff)
    expect({ board: await boardStore.read(), handoffs: await handoffStore.listHandoffs() }).toEqual(before)
  })

  it.each([null, "ready", "returned"] as const)("keeps the empty receipt when only %s history is available", async (status) => {
    const { service, handoffStore } = harness()
    if (status !== null) {
      const prepared = await bindAndPrepare(service)
      await handoffStore.updateHandoff(prepared.handoff.snapshot.snapshotId, (current) => ({ next: { ...current, status }, result: undefined }))
    }
    expect(await service.getPublicReviewState("DCOS-AUTO-REVIEW-1B")).toEqual({
      taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: null, baseCommit: null, headCommit: null,
      branch: null, changedFileCount: null, verification: null, warnings: [],
      handoffStatus: null, latestVerdict: null, latestAttempt: null,
    })
  })

  it("prefers the submitted handoff over a more recent closed receipt", async () => {
    const { service, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    await service.submitHandoff({ taskId: "DCOS-AUTO-REVIEW-1B", sessionId: "session-1", snapshotId: prepared.handoff.snapshot.snapshotId })
    const closed = { ...prepared.handoff, status: "completed" as const, completedAt: "2026-08-04T13:00:00+08:00",
      snapshot: { ...prepared.handoff.snapshot, snapshotId: `DCOS-AUTO-REVIEW-1B-${"3".repeat(40)}`, headCommit: "3".repeat(40) } }
    await handoffStore.createHandoff(closed)
    await seedVerdict(handoffStore, closed.snapshot.snapshotId, "approved")
    expect(await service.getPublicReviewState("DCOS-AUTO-REVIEW-1B")).toMatchObject({
      snapshotId: prepared.handoff.snapshot.snapshotId, handoffStatus: "submitted", latestVerdict: null,
    })
  })

  it("selects the latest closed activity without a new ready snapshot or another task hiding it", async () => {
    const { service, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    await handoffStore.updateHandoff(prepared.handoff.snapshot.snapshotId, (current) => ({
      next: { ...current, status: "completed", completedAt: "2026-08-04T12:06:00+08:00" }, result: undefined,
    }))
    const latest = { ...prepared.handoff, status: "escalated" as const, escalatedAt: "2026-08-04T12:07:00+08:00",
      snapshot: { ...prepared.handoff.snapshot, snapshotId: `DCOS-AUTO-REVIEW-1B-${"3".repeat(40)}`, headCommit: "3".repeat(40), createdAt: "2026-08-04T12:02:00+08:00" } }
    await handoffStore.createHandoff(latest)
    await seedVerdict(handoffStore, latest.snapshot.snapshotId, "escalated")
    await handoffStore.createHandoff({ ...prepared.handoff,
      snapshot: { ...prepared.handoff.snapshot, snapshotId: `DCOS-AUTO-REVIEW-1B-${"4".repeat(40)}`, headCommit: "4".repeat(40), createdAt: "2026-08-04T13:00:00+08:00" } })
    await handoffStore.createHandoff({ ...latest,
      snapshot: { ...latest.snapshot, snapshotId: "OTHER-TASK-SNAPSHOT", taskId: "OTHER-TASK", createdAt: "2026-08-04T14:00:00+08:00" } })
    expect(await service.getPublicReviewState("DCOS-AUTO-REVIEW-1B")).toMatchObject({
      snapshotId: latest.snapshot.snapshotId, handoffStatus: "escalated", latestVerdict: { verdict: "escalated" },
    })
  })

  it("breaks equal closed activity timestamps by snapshot id regardless of store order", async () => {
    const { service, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    await handoffStore.updateHandoff(prepared.handoff.snapshot.snapshotId, (current) => ({
      next: { ...current, status: "completed", completedAt: "2026-08-04T12:06:00+08:00" }, result: undefined,
    }))
    await handoffStore.createHandoff({ ...prepared.handoff, status: "escalated", escalatedAt: "2026-08-04T12:06:00+08:00",
      snapshot: { ...prepared.handoff.snapshot, snapshotId: `DCOS-AUTO-REVIEW-1B-${"3".repeat(40)}`, headCommit: "3".repeat(40) } })
    const handoffs = await handoffStore.listHandoffs()
    vi.spyOn(handoffStore, "listHandoffs").mockResolvedValue([...handoffs].reverse())
    expect(await service.getPublicReviewState("DCOS-AUTO-REVIEW-1B")).toMatchObject({ snapshotId: prepared.handoff.snapshot.snapshotId })
  })

  it("uses service errors with stable public codes", () => {
    const error = new ReviewHandoffServiceError("review-context-invalid", 400, "bad context")
    expect(error).toMatchObject({ code: "review-context-invalid", status: 400, message: "bad context" })
  })

  it("projects diagnostic metadata and removes private attempt fields from public state", async () => {
    const { service, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    const snapshotId = prepared.handoff.snapshot.snapshotId
    await handoffStore.updateHandoff(snapshotId, (current) => ({
      next: { ...current, status: "submitted" }, result: undefined,
    }))
    await seedVerdict(handoffStore, snapshotId, "needs-revision")
    await handoffStore.updateHandoff(snapshotId, (current) => ({
      next: { ...current, attempts: current.attempts.map((attempt) => ({ ...attempt,
        runtimeName: SECRET, model: SECRET, rawOutputPath: SECRET, error: SECRET,
        preflightDiagnostics: diagnostics(),
        cleanupUnconfirmed: true,
      })) }, result: undefined,
    }))
    const state = await service.getPublicReviewState("DCOS-AUTO-REVIEW-1B")
    expect(state.latestAttempt?.preflightDiagnostics).toEqual(diagnostics())
    expect(state.latestAttempt?.cleanupUnconfirmed).toBe(true)
    expect(Object.keys(state.latestAttempt!).sort()).toEqual([
      "attemptId", "attemptNumber", "cleanupUnconfirmed", "error", "finishedAt", "preflightDiagnostics", "startedAt", "status",
    ])
    expect(JSON.stringify(state)).not.toContain(SECRET)
    expect(state.latestAttempt).not.toHaveProperty("rawOutputPath")
    expect(state.latestAttempt).not.toHaveProperty("verdict")
  })

  it.each(["active", "list"] as const)("uses a fixed service error when the %s read fails", async (point) => {
    const { service, handoffStore } = harness()
    const error = Object.assign(new Error(SECRET), { code: SECRET, status: 418 })
    error.stack = SECRET
    if (point === "active") vi.spyOn(handoffStore, "getActiveHandoffForTask").mockRejectedValue(error)
    else vi.spyOn(handoffStore, "listHandoffs").mockRejectedValue(error)
    await expect(service.getPublicReviewState("DCOS-AUTO-REVIEW-1B"))
      .rejects.toMatchObject({ code: "review-store-unavailable", status: 500, message: "交审状态服务不可用。" })
  })

  it("rejects unexpected diagnostic fields at the public service boundary", async () => {
    const { service, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    const privateHandoff = { ...prepared.handoff, attempts: [{ attemptId: "attempt-1", attemptNumber: 1,
      runtimeName: "Hermes", model: "mock", status: "failed" as const, startedAt: "2026-08-04T04:00:00.000Z",
      preflightDiagnostics: { ...diagnostics(), stderr: SECRET },
    }] }
    vi.spyOn(handoffStore, "getActiveHandoffForTask").mockResolvedValue(privateHandoff)
    await expect(service.getPublicReviewState("DCOS-AUTO-REVIEW-1B"))
      .rejects.toMatchObject({ code: "review-store-unavailable", message: "交审状态服务不可用。" })
  })

  it("returns a needs-revision handoff to in_progress and deactivates the session", async () => {
    const { service, boardStore, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    await service.submitHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      sessionId: "session-1",
      snapshotId: prepared.handoff.snapshot.snapshotId,
    })
    await seedVerdict(handoffStore, prepared.handoff.snapshot.snapshotId, "needs-revision")

    const result = await service.returnHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      snapshotId: prepared.handoff.snapshot.snapshotId,
      reason: "请收紧错误边界。",
    })

    expect(result.item.status).toBe("in_progress")
    expect(result.reused).toBe(false)
    const [item] = await boardStore.read()
    expect(item.status).toBe("in_progress")
    expect(item.comments?.at(-1)).toMatchObject({
      type: "审核",
      verdict: "打回",
      body: expect.stringContaining("请收紧错误边界。"),
    })
    const stored = await handoffStore.getHandoff(prepared.handoff.snapshot.snapshotId)
    expect(stored?.status).toBe("returned")
    expect(await handoffStore.getContext("session-1")).toMatchObject({ active: false })
  })

  it("rejects return when the latest verdict is approved", async () => {
    const { service, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    await service.submitHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      sessionId: "session-1",
      snapshotId: prepared.handoff.snapshot.snapshotId,
    })
    await seedVerdict(handoffStore, prepared.handoff.snapshot.snapshotId, "approved")

    await expect(service.returnHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      snapshotId: prepared.handoff.snapshot.snapshotId,
      reason: "不应允许。",
    })).rejects.toMatchObject({ code: "review-disposition-invalid" })
  })

  it("escalates to needs_human and settles the handoff", async () => {
    const { service, boardStore, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    await service.submitHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      sessionId: "session-1",
      snapshotId: prepared.handoff.snapshot.snapshotId,
    })
    await seedVerdict(handoffStore, prepared.handoff.snapshot.snapshotId, "rejected")

    const result = await service.escalateHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      snapshotId: prepared.handoff.snapshot.snapshotId,
      reason: "需要中书令裁决。",
    })

    expect(result.item.status).toBe("needs_human")
    const [item] = await boardStore.read()
    expect(item.comments?.at(-1)).toMatchObject({ verdict: "升级", body: expect.stringContaining("需要中书令裁决。") })
    expect(await handoffStore.getHandoff(prepared.handoff.snapshot.snapshotId)).toMatchObject({ status: "escalated" })
  })

  it("reuses a duplicate return without a second disposition comment", async () => {
    const { service, boardStore, handoffStore } = harness()
    const prepared = await bindAndPrepare(service)
    await service.submitHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      sessionId: "session-1",
      snapshotId: prepared.handoff.snapshot.snapshotId,
    })
    await seedVerdict(handoffStore, prepared.handoff.snapshot.snapshotId, "rejected")
    const first = await service.returnHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      snapshotId: prepared.handoff.snapshot.snapshotId,
      reason: "返工。",
    })
    const second = await service.returnHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      snapshotId: prepared.handoff.snapshot.snapshotId,
      reason: "返工。",
    })

    expect(second.reused).toBe(true)
    expect(second.item.status).toBe("in_progress")
    const [item] = await boardStore.read()
    expect(item.comments?.filter((comment) => comment.type === "审核")).toHaveLength(1)
    expect(first.item.status).toBe("in_progress")
  })

  it("rejects stale snapshots and wrong tasks without partial writes", async () => {
    const { service, boardStore } = harness()
    const prepared = await bindAndPrepare(service)
    await service.submitHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      sessionId: "session-1",
      snapshotId: prepared.handoff.snapshot.snapshotId,
    })

    await expect(service.returnHandoff({
      taskId: "DCOS-AUTO-REVIEW-1B",
      snapshotId: "OTHER-SNAPSHOT",
      reason: "旧快照。",
    })).rejects.toMatchObject({ code: "review-snapshot-stale" })

    const [item] = await boardStore.read()
    expect(item.status).toBe("review_pending")
    expect(item.comments).toHaveLength(1)
  })
})
