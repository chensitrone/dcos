import { EventEmitter } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createCourtBoardStore } from "@/lib/court-board-store"
import { createReviewHandoffStore, type ReviewHandoffStore } from "@/lib/review/handoff-store"
import { createHermesReviewer, HermesReviewerError, type HermesReviewer } from "@/lib/review/hermes-reviewer"
import { createReviewOrchestrator, type ReviewOrchestratorDeps } from "@/lib/review/review-orchestrator"
import { createReviewAuthorityService } from "@/lib/review-authority/apply"
import { ReviewVerdictStore } from "@/lib/review-authority/store"
import type { ReviewAuthorityResult, ReviewVerdict as DurableVerdict } from "@/lib/review-authority/types"
import { createReviewRuntimePaths } from "@/lib/review/runtime-paths"
import type { PreflightDiagnostics, PreflightStage, ReviewHandoff, ReviewSnapshot, ReviewVerdict } from "@/lib/review/types"
import type { CourtBoardItem } from "@/lib/types"

const HASH = "0123456789abcdef0123456789abcdef01234567"
const SNAPSHOT_ID = `DCOS-AUTO-REVIEW-1B-${HASH}`
const SECRET = "secret-token C:\\private\\credentials.env stack:password"

function diagnosticStage(phase: PreflightStage["phase"] = "help", state: PreflightStage["state"] = "passed"): PreflightStage {
  const running = state === "running"
  return {
    phase, state, startedAt: "2026-08-04T04:10:00.000Z",
    finishedAt: running ? null : "2026-08-04T04:10:01.000Z", elapsedMs: running ? null : 1000,
    pid: running ? null : 42, spawnObserved: !running, terminationRequested: false,
    killRequestResult: "not_requested", exitObserved: !running, closeObserved: !running,
    exitCode: running ? null : phase === "invalid_toolset" ? 2 : 0, signal: null,
    cleanupState: running ? "pending" : "closed", failureCode: null,
    stdoutBytes: running ? 0 : 4, stderrBytes: 0, stdoutCapturedBytes: running ? 0 : 4, stderrCapturedBytes: 0,
    stdoutOmittedBytes: 0, stderrOmittedBytes: 0, stdoutLimited: false, stderrLimited: false,
    utf8TailMask: 0, checksMask: running ? 0 : phase === "help" ? 7 : phase === "tools_list" ? 9 : 1, countsSaturated: false,
  }
}

function diagnostics(stages: PreflightStage[] = [diagnosticStage()]): PreflightDiagnostics {
  return { schemaVersion: 1, runId: "12345678-1234-4234-8234-123456789abc", source: "executed",
    sourceRunId: null, sourceAttemptId: null, stages }
}

function snapshot(): ReviewSnapshot {
  return {
    schemaVersion: 1,
    snapshotId: SNAPSHOT_ID,
    taskId: "DCOS-AUTO-REVIEW-1B",
    projectId: "digital-court-os",
    sessionId: "session-1",
    repositoryRoot: "C:\\repo",
    branch: "feat/dcos-auto-review-1b",
    baseCommit: "8".repeat(40),
    headCommit: HASH,
    commits: [{ hash: HASH, committedAt: "2026-08-04T12:00:00+08:00", subject: "feat: work [DCOS-AUTO-REVIEW-1B]" }],
    changedFiles: [{ path: "lib/value.ts", status: "M", safeToExpand: true }],
    diffStat: "1 file changed",
    unifiedDiff: "diff --git a/lib/value.ts b/lib/value.ts",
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
  }
}

function handoff(): ReviewHandoff {
  return {
    schemaVersion: 1,
    snapshot: snapshot(),
    status: "submitted",
    submittedAt: "2026-08-04T12:00:03+08:00",
    attempts: [],
  }
}

function boardItem(status: CourtBoardItem["status"] = "review_pending"): CourtBoardItem {
  return {
    id: "DCOS-AUTO-REVIEW-1B",
    threadId: "thread-1",
    fromOfficialId: "works",
    toOfficialId: "censorate",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status,
    title: "自动交审",
    body: "实现自动交审闭环。",
    createdAt: "2026-08-04T12:00:00+08:00",
    updatedAt: "2026-08-04T12:00:00+08:00",
    comments: [],
  }
}

function verdict(name: ReviewVerdict["verdict"]): ReviewVerdict {
  return {
    schemaVersion: 1,
    snapshotId: SNAPSHOT_ID,
    verdict: name,
    summary: `${name} 结论。`,
    evidence: [{ file: "lib/value.ts", claim: "证据。" }],
    risks: [],
    requiredFixes: [],
    suggestions: [],
  }
}

describe("review orchestrator", () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "dcos-orchestrator-"))
    await writeFile(path.join(root, "court_board.json"), `${JSON.stringify([boardItem()], null, 2)}\n`, "utf8")
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(root, { recursive: true, force: true })
  })

  function harness(options: {
    reviewer?: HermesReviewer["run"]
    authority?: boolean
    overrides?: Partial<ReviewOrchestratorDeps>
  } = {}) {
    const boardStore = createCourtBoardStore({
      filePath: path.join(root, "court_board.json"),
      backupDir: path.join(root, "backups"),
    })
    const handoffStore = createReviewHandoffStore({
      paths: createReviewRuntimePaths({ DCOS_RUNTIME_DIR: path.join(root, "runtime") }),
    })
    const reviewer = vi.fn(options.reviewer ?? (async () => JSON.stringify(verdict("approved"))))
    const buildPrompt = vi.fn(({ handoff, item }: { handoff: ReviewHandoff; item: CourtBoardItem }) =>
      `prompt ${handoff.snapshot.snapshotId} ${item.title}`)
    const verdictStore = new ReviewVerdictStore(path.join(root, "authority"))
    const authority = createReviewAuthorityService({ verdicts: verdictStore })
    const createOrchestrator = () => createReviewOrchestrator({
      boardStore,
      handoffStore,
      reviewer: { run: reviewer },
      buildPrompt,
      runtimeName: "Hermes",
      model: "DeepSeek V4 Flash",
      now: () => new Date("2026-08-04T04:10:00.000Z"),
      ...(options.authority ? { authority, reviewerId: "censorate", reviewerRuntimeId: "hermes" } : {}),
      ...options.overrides,
    })
    return { boardStore, handoffStore, orchestrator: createOrchestrator(), createOrchestrator, reviewer,
      buildPrompt, verdictStore, authority }
  }

  async function seedSubmitted(h: ReviewHandoffStore) {
    await h.createHandoff(handoff())
  }

  const settlements = [
    { name: "approved", decision: "approve", board: "done", handoff: "completed", comment: "通过" },
    { name: "needs-revision", decision: "reject", board: "review_pending", handoff: "submitted", comment: "打回" },
    { name: "rejected", decision: "reject", board: "review_pending", handoff: "submitted", comment: "打回" },
    { name: "escalated", decision: "needs_human", board: "needs_human", handoff: "escalated", comment: "升级" },
  ] as const

  it.each(settlements)("settles $name through the real durable authority and replays without another review", async (settlement) => {
    const h = harness({ authority: true, reviewer: async () => JSON.stringify(verdict(settlement.name)) })
    const gate = vi.spyOn(h.authority, "checkFinalization")
    await seedSubmitted(h.handoffStore)
    const result = await h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
    const durable = await h.verdictStore.listByTicket("DCOS-AUTO-REVIEW-1B")
    expect(durable).toHaveLength(1)
    expect(durable[0]).toMatchObject({ decision: settlement.decision, ticketId: "DCOS-AUTO-REVIEW-1B",
      executionId: SNAPSHOT_ID, operationId: SNAPSHOT_ID, reviewerId: "censorate", reviewerRuntimeId: "hermes",
      evidenceDigest: snapshot().diffSha256 })
    expect(result).toMatchObject({ item: { status: settlement.board }, attempt: { status: "completed",
      finishedAt: "2026-08-04T04:10:00.000Z", verdict: { verdict: settlement.name } } })
    const stored = await h.handoffStore.getHandoff(SNAPSHOT_ID)
    expect(stored?.status).toBe(settlement.handoff)
    const rawPath = stored?.attempts.at(-1)?.rawOutputPath
    expect(rawPath).toBeTruthy()
    expect(await readFile(rawPath!, "utf8")).toBe(JSON.stringify(verdict(settlement.name)))
    const [item] = await h.boardStore.read()
    expect(item.comments).toHaveLength(1)
    expect(item.comments?.[0]).toMatchObject({ role: "御史台", type: "审核", verdict: settlement.comment })
    expect(item.comments?.[0].body).toContain(`verdictId：${durable[0].verdictId}`)
    expect(gate).toHaveBeenCalledTimes(settlement.name === "approved" ? 1 : 0)
    expect(await h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })).toEqual(result)
    expect(h.reviewer).toHaveBeenCalledOnce()
    expect((await h.boardStore.read())[0].comments).toHaveLength(1)
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts).toHaveLength(1)
  })

  async function expectAuthorityFailure(h: ReturnType<typeof harness>, status: number, code: string) {
    const failure = await h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
      .catch((error: unknown) => error)
    expect(failure).toMatchObject({ code, status })
    expect(String(failure)).not.toContain(SECRET)
    const stored = await h.handoffStore.getHandoff(SNAPSHOT_ID)
    expect(stored?.status).toBe("submitted")
    expect(stored?.attempts.at(-1)).toMatchObject({ status: "failed", finishedAt: "2026-08-04T04:10:00.000Z" })
    expect(stored?.attempts.at(-1)?.verdict).toBeUndefined()
    expect(stored?.attempts.at(-1)?.rawOutputPath).toBeTruthy()
    expect(await readFile(stored!.attempts.at(-1)!.rawOutputPath!, "utf8")).toBe(JSON.stringify(verdict("approved")))
    expect(stored?.attempts.at(-1)?.error).toBe((failure as Error).message)
    expect(JSON.stringify(stored)).not.toContain(SECRET)
    expect((await h.boardStore.read())[0]).toEqual(boardItem())
  }

  it.each(["save", "load"] as const)("fails closed and ends the attempt when real authority %s fails", async (operation) => {
    const h = harness({ authority: true })
    await seedSubmitted(h.handoffStore)
    vi.spyOn(h.verdictStore, operation === "save" ? "saveVerdict" : "loadVerdict").mockRejectedValue(new Error(SECRET))
    await expectAuthorityFailure(h, 500, "review-store-unavailable")
  })

  const nonSuccessRecords: Array<{ result: ReviewAuthorityResult; status: number }> = [
    { result: { kind: "denied", code: "REVIEWER_WRITE_FORBIDDEN", detail: SECRET }, status: 403 },
    { result: { kind: "verdict_required", code: "REVIEW_VERDICT_REQUIRED", detail: SECRET }, status: 403 },
    { result: { kind: "digest_mismatch", code: "EVIDENCE_DIGEST_MISMATCH", detail: SECRET, verdict: {} as DurableVerdict }, status: 409 },
    { result: { kind: "verdict_conflict", detail: SECRET, existing: {} as DurableVerdict }, status: 409 },
    { result: { kind: "store_unavailable", detail: SECRET }, status: 500 },
  ]

  it.each(nonSuccessRecords)("rejects record $result.kind without Board writes or a running attempt", async ({ result, status }) => {
    const h = harness({ authority: true })
    await seedSubmitted(h.handoffStore)
    vi.spyOn(h.authority, "recordVerdict").mockResolvedValue(result)
    const gate = vi.spyOn(h.authority, "checkFinalization")
    const write = vi.spyOn(h.boardStore, "appendReviewVerdictAndTransition")
    await expectAuthorityFailure(h, status, status === 500 ? "review-store-unavailable" : "review-authority-denied")
    expect(gate).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })

  it.each(["record", "gate", "digest resolver", "identity resolver"] as const)("safely ends the attempt when %s throws", async (point) => {
    const h = harness({ authority: true, overrides: {
      ...(point === "digest resolver" ? { resolveEvidenceDigest: async () => { throw new Error(SECRET) } } : {}),
      ...(point === "identity resolver" ? { resolveExecutionIdentity: async () => { throw new Error(SECRET) } } : {}),
    } })
    await seedSubmitted(h.handoffStore)
    if (point === "record") vi.spyOn(h.authority, "recordVerdict").mockRejectedValue(new Error(SECRET))
    if (point === "gate") vi.spyOn(h.authority, "checkFinalization").mockRejectedValue(new Error(SECRET))
    await expectAuthorityFailure(h, 500, "review-store-unavailable")
  })

  it.each(["missing", "digest", "reject"] as const)("preserves the real approve gate when stored verdict is %s", async (point) => {
    const h = harness({ authority: true })
    await seedSubmitted(h.handoffStore)
    if (point === "missing") vi.spyOn(h.verdictStore, "loadVerdict").mockResolvedValue(null)
    else {
      const load = h.verdictStore.loadVerdict.bind(h.verdictStore)
      vi.spyOn(h.verdictStore, "loadVerdict").mockImplementation(async (id) => {
        const stored = await load(id)
        return stored ? { ...stored, ...(point === "digest" ? { evidenceDigest: "b".repeat(64) } : { decision: "reject" as const }) } : null
      })
    }
    await expectAuthorityFailure(h, point === "digest" ? 409 : 403, "review-authority-denied")
  })

  it.each(["ticketId", "executionId", "operationId", "reviewerId", "reviewerRuntimeId", "evidenceDigest", "decision", "verdictId"] as const)(
    "rejects a recorded verdict with a mismatched %s before finalization", async (field) => {
      const h = harness({ authority: true })
      await seedSubmitted(h.handoffStore)
      const record = h.authority.recordVerdict.bind(h.authority)
      vi.spyOn(h.authority, "recordVerdict").mockImplementation(async (input) => {
        const result = await record(input)
        return result.kind === "verdict_recorded" ? { ...result, verdict: { ...result.verdict,
          [field]: field === "decision" ? "reject" : "mismatched" } } : result
      })
      const gate = vi.spyOn(h.authority, "checkFinalization")
      await expectAuthorityFailure(h, 409, "review-authority-denied")
      expect(gate).not.toHaveBeenCalled()
    },
  )

  it("rejects a mismatched identity loaded by the real approve gate", async () => {
    const h = harness({ authority: true })
    await seedSubmitted(h.handoffStore)
    const load = h.verdictStore.loadVerdict.bind(h.verdictStore)
    vi.spyOn(h.verdictStore, "loadVerdict").mockImplementation(async (id) => {
      const stored = await load(id)
      return stored ? { ...stored, ticketId: "another-ticket" } : null
    })
    await expectAuthorityFailure(h, 409, "review-authority-denied")
  })

  it.each(["needs-revision", "rejected", "escalated"] as const)("rejects a mismatched durable decision for %s without the done gate", async (name) => {
    const h = harness({ authority: true, reviewer: async () => JSON.stringify(verdict(name)) })
    await seedSubmitted(h.handoffStore)
    const record = h.authority.recordVerdict.bind(h.authority)
    vi.spyOn(h.authority, "recordVerdict").mockImplementation(async (input) => {
      const result = await record(input)
      return result.kind === "verdict_recorded" ? { ...result, verdict: { ...result.verdict, decision: "approve" } } : result
    })
    const gate = vi.spyOn(h.authority, "checkFinalization")
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-authority-denied", status: 409 })
    const stored = await h.handoffStore.getHandoff(SNAPSHOT_ID)
    expect(stored?.attempts.at(-1)).toMatchObject({ status: "failed", finishedAt: "2026-08-04T04:10:00.000Z" })
    expect(await readFile(stored!.attempts.at(-1)!.rawOutputPath!, "utf8")).toBe(JSON.stringify(verdict(name)))
    expect((await h.boardStore.read())[0]).toEqual(boardItem())
    expect(gate).not.toHaveBeenCalled()
  })

  it("allows an explicit retry after authority failure while reusing the original durable verdict", async () => {
    let clock = new Date("2026-08-04T04:10:00.000Z")
    const h = harness({ authority: true, overrides: { now: () => clock } })
    await seedSubmitted(h.handoffStore)
    vi.spyOn(h.authority, "checkFinalization").mockRejectedValueOnce(new Error(SECRET))
    await expectAuthorityFailure(h, 500, "review-store-unavailable")
    const [firstVerdict] = await h.verdictStore.listByTicket("DCOS-AUTO-REVIEW-1B")
    clock = new Date("2026-08-04T04:20:00.000Z")
    const result = await h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
    expect(result).toMatchObject({ item: { status: "done" }, attempt: { status: "completed", attemptNumber: 2 } })
    expect(await h.verdictStore.listByTicket("DCOS-AUTO-REVIEW-1B")).toEqual([firstVerdict])
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts.map((attempt) => attempt.status)).toEqual(["failed", "completed"])
    expect((await h.boardStore.read())[0].comments).toHaveLength(1)
    expect(h.reviewer).toHaveBeenCalledTimes(2)
  })

  it("keeps diagnostics and cleanup guards after an authority failure", async () => {
    const h = harness({ authority: true, reviewer: async (_prompt, context) => {
      await context!.onDiagnostic(diagnostics())
      await h.handoffStore.updateHandoff(SNAPSHOT_ID, (current) => ({ next: { ...current,
        attempts: current.attempts.map((attempt) => ({ ...attempt, cleanupUnconfirmed: true })) }, result: undefined }))
      return JSON.stringify(verdict("approved"))
    } })
    await seedSubmitted(h.handoffStore)
    vi.spyOn(h.authority, "recordVerdict").mockRejectedValue(new Error(SECRET))
    await expectAuthorityFailure(h, 500, "review-store-unavailable")
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts.at(-1)).toMatchObject({
      preflightDiagnostics: diagnostics(), cleanupUnconfirmed: true,
    })
    await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-cleanup-unconfirmed", status: 409 })
    expect(h.reviewer).toHaveBeenCalledOnce()
  })

  it("reports safe Store failure when the authority failure cannot close its attempt", async () => {
    const h = harness({ authority: true })
    await seedSubmitted(h.handoffStore)
    vi.spyOn(h.authority, "recordVerdict").mockRejectedValue(new Error(SECRET))
    const update = h.handoffStore.updateHandoff.bind(h.handoffStore)
    vi.spyOn(h.handoffStore, "updateHandoff").mockImplementation((id, mutate) => update(id, async (current) => {
      const mutation = await mutate(current)
      if (mutation.next?.attempts.at(-1)?.status === "failed") throw new Error(SECRET)
      return mutation
    }))
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-store-unavailable", status: 500, message: "交审运行态不可用，已停止审查。" })
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts.at(-1)?.status).toBe("running")
    expect((await h.boardStore.read())[0]).toEqual(boardItem())
  })

  it("writes approved verdict plus done in one board transaction", async () => {
    const { boardStore, handoffStore, orchestrator, buildPrompt } = harness()
    await seedSubmitted(handoffStore)

    const outcome = await orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })

    expect(outcome.verdict?.verdict).toBe("approved")
    expect(outcome.item?.status).toBe("done")
    expect(buildPrompt).toHaveBeenCalledOnce()
    const [item] = await boardStore.read()
    expect(item.status).toBe("done")
    expect(item.comments?.at(-1)).toMatchObject({ type: "审核", verdict: "通过" })
    const stored = await handoffStore.getHandoff(SNAPSHOT_ID)
    expect(stored?.status).toBe("completed")
    expect(stored?.attempts.at(-1)).toMatchObject({ status: "completed", verdict: { verdict: "approved" } })
  })

  it("keeps review_pending and writes 打回 for needs-revision", async () => {
    const { boardStore, handoffStore, orchestrator } = harness({
      reviewer: async () => JSON.stringify(verdict("needs-revision")),
    })
    await seedSubmitted(handoffStore)

    const outcome = await orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })

    expect(outcome.item?.status).toBe("review_pending")
    const [item] = await boardStore.read()
    expect(item.status).toBe("review_pending")
    expect(item.comments?.at(-1)).toMatchObject({ type: "审核", verdict: "打回" })
    const stored = await handoffStore.getHandoff(SNAPSHOT_ID)
    expect(stored?.status).toBe("submitted")
    expect(stored?.attempts.at(-1)).toMatchObject({ status: "completed", verdict: { verdict: "needs-revision" } })
  })

  it("keeps review_pending and writes 打回 for rejected", async () => {
    const { boardStore, handoffStore, orchestrator } = harness({
      reviewer: async () => JSON.stringify(verdict("rejected")),
    })
    await seedSubmitted(handoffStore)

    const outcome = await orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })

    expect(outcome.item?.status).toBe("review_pending")
    const [item] = await boardStore.read()
    expect(item.comments?.at(-1)).toMatchObject({ verdict: "打回" })
    expect(await handoffStore.getHandoff(SNAPSHOT_ID)).toMatchObject({ status: "submitted" })
  })

  it("escalates to needs_human and settles the handoff", async () => {
    const { boardStore, handoffStore, orchestrator } = harness({
      reviewer: async () => JSON.stringify(verdict("escalated")),
    })
    await seedSubmitted(handoffStore)

    const outcome = await orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })

    expect(outcome.item?.status).toBe("needs_human")
    const [item] = await boardStore.read()
    expect(item.status).toBe("needs_human")
    expect(item.comments?.at(-1)).toMatchObject({ verdict: "升级" })
    expect(await handoffStore.getHandoff(SNAPSHOT_ID)).toMatchObject({ status: "escalated" })
  })

  it("marks malformed output failed without touching the board", async () => {
    const { boardStore, handoffStore, orchestrator } = harness({
      reviewer: async () => "结论：approved",
    })
    await seedSubmitted(handoffStore)

    const outcome = await orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })

    expect(outcome.verdict).toBeNull()
    expect(outcome.attempt.status).toBe("failed")
    const [item] = await boardStore.read()
    expect(item.status).toBe("review_pending")
    expect(item.comments).toHaveLength(0)
    expect(await handoffStore.getHandoff(SNAPSHOT_ID)).toMatchObject({
      status: "submitted",
      attempts: [{ status: "failed" }],
    })
  })

  it("marks a snapshot-mismatch verdict failed without a board verdict", async () => {
    const { boardStore, handoffStore, orchestrator } = harness({
      reviewer: async () => JSON.stringify({ ...verdict("approved"), snapshotId: "OTHER" }),
    })
    await seedSubmitted(handoffStore)

    const outcome = await orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })

    expect(outcome.verdict).toBeNull()
    expect(outcome.attempt.status).toBe("failed")
    const [item] = await boardStore.read()
    expect(item.comments).toHaveLength(0)
  })

  it("reuses a completed attempt without re-running the reviewer", async () => {
    const { boardStore, handoffStore, orchestrator, reviewer } = harness()
    await seedSubmitted(handoffStore)

    const first = await orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
    const second = await orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })

    expect(first.verdict?.verdict).toBe("approved")
    expect(second).toEqual(first)
    expect(reviewer).toHaveBeenCalledTimes(1)
    const [item] = await boardStore.read()
    expect(item.comments?.filter((comment) => comment.type === "审核")).toHaveLength(1)
  })

  it("marks the attempt stale when the active snapshot changes mid-review", async () => {
    const { boardStore, handoffStore, orchestrator } = harness({
      reviewer: async () => {
        await handoffStore.updateHandoff(SNAPSHOT_ID, (current) => ({
          next: { ...current, status: "returned", returnedAt: "2026-08-04T04:10:01.000Z" },
          result: undefined,
        }))
        return JSON.stringify(verdict("approved"))
      },
    })
    await seedSubmitted(handoffStore)

    const outcome = await orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })

    expect(outcome.verdict).toBeNull()
    expect(outcome.attempt.status).toBe("stale")
    const [item] = await boardStore.read()
    expect(item.status).toBe("review_pending")
    expect(item.comments).toHaveLength(0)
  })

  it("binds diagnostics to the server attempt and saves each phase before continuing", async () => {
    const h = harness({ reviewer: async (_prompt, context) => {
      expect(context).toBeDefined()
      const attempt = (await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts.at(-1)
      expect(context?.attemptId).toBe(attempt?.attemptId)
      const phases = ["help", "tools_list", "invalid_toolset"] as const
      const stages: PreflightStage[] = []
      for (const phase of phases) {
        await context!.onDiagnostic(diagnostics([...stages, diagnosticStage(phase, "running")]))
        expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts.at(-1)?.preflightDiagnostics?.stages.at(-1)?.state).toBe("running")
        stages.push(diagnosticStage(phase))
        await context!.onDiagnostic(diagnostics([...stages]))
      }
      return JSON.stringify(verdict("approved"))
    } })
    await seedSubmitted(h.handoffStore)
    const outcome = await h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
    expect(outcome.attempt.preflightDiagnostics).toEqual(diagnostics([
      diagnosticStage("help"), diagnosticStage("tools_list"), diagnosticStage("invalid_toolset"),
    ]))
    expect(outcome.attempt).not.toHaveProperty("rawOutputPath")
    expect(outcome.attempt).not.toHaveProperty("runtimeName")
  })

  it.each(["cached", "joined"] as const)("preserves %s provenance in the projected attempt", async (source) => {
    const report: PreflightDiagnostics = { ...diagnostics(), source,
      sourceRunId: "abcdefab-1234-4234-8234-123456789abc", sourceAttemptId: "attempt-owner" }
    const h = harness({ reviewer: async (_prompt, context) => {
      await context!.onDiagnostic(report)
      return JSON.stringify(verdict("approved"))
    } })
    await seedSubmitted(h.handoffStore)
    const outcome = await h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
    expect(outcome.attempt.preflightDiagnostics).toEqual(report)
  })

  it("never invokes the reviewer when attempt creation fails", async () => {
    const h = harness()
    await seedSubmitted(h.handoffStore)
    vi.spyOn(h.handoffStore, "startAttempt").mockRejectedValue(new Error(SECRET))
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-store-unavailable", message: "交审运行态不可用，已停止审查。" })
    expect(h.reviewer).not.toHaveBeenCalled()
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts).toEqual([])
  })

  it.each(["start", "end"] as const)("stops on %s diagnostic persistence failure without raw error retention", async (point) => {
    const afterSave = vi.fn()
    const h = harness({ reviewer: async (_prompt, context) => {
      await context!.onDiagnostic(diagnostics([diagnosticStage("help", "running")]))
      if (point === "end") await context!.onDiagnostic(diagnostics())
      afterSave()
      return JSON.stringify(verdict("approved"))
    } })
    await seedSubmitted(h.handoffStore)
    const update = h.handoffStore.updateHandoff.bind(h.handoffStore)
    let fail = true
    vi.spyOn(h.handoffStore, "updateHandoff").mockImplementation((snapshotId, mutate) => update(snapshotId, async (current) => {
      const mutation = await mutate(current)
      const stage = mutation.next?.attempts.at(-1)?.preflightDiagnostics?.stages.at(-1)
      if (fail && stage && stage.state === (point === "start" ? "running" : "passed")) {
        fail = false
        throw new Error(SECRET)
      }
      return mutation
    }))
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-store-unavailable", message: "交审运行态不可用，已停止审查。" })
    expect(afterSave).not.toHaveBeenCalled()
    const stored = await h.handoffStore.getHandoff(SNAPSHOT_ID)
    expect(JSON.stringify(stored)).not.toContain(SECRET)
    expect(stored?.attempts.at(-1)?.preflightDiagnostics?.stages.at(-1)?.state)
      .toBe(point === "start" ? undefined : "running")
    expect((await h.boardStore.read())[0].comments).toEqual([])
    if (point === "end") {
      await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
        .rejects.toMatchObject({ code: "review-cleanup-unconfirmed" })
      expect(h.reviewer).toHaveBeenCalledTimes(1)
    }
  })

  it("rejects diagnostic raw fields before saving and does not retain a secret exception", async () => {
    const afterSave = vi.fn()
    const h = harness({ reviewer: async (_prompt, context) => {
      await context!.onDiagnostic({ ...diagnostics(), stderr: SECRET } as PreflightDiagnostics)
      afterSave()
      return JSON.stringify(verdict("approved"))
    } })
    await seedSubmitted(h.handoffStore)
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-store-unavailable" })
    expect(afterSave).not.toHaveBeenCalled()
    expect(JSON.stringify(await h.handoffStore.getHandoff(SNAPSHOT_ID))).not.toContain(SECRET)
  })

  it.each(["hermes", "unexpected"] as const)("uses fixed public and persisted errors for %s failures", async (kind) => {
    const h = harness({ reviewer: async () => {
      const error = kind === "hermes" ? new HermesReviewerError(SECRET, "TIMEOUT") : new Error(SECRET)
      error.stack = SECRET
      throw error
    } })
    await seedSubmitted(h.handoffStore)
    const failure = await h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: "review-hermes-failed" })
    expect(String(failure)).not.toContain(SECRET)
    const stored = await h.handoffStore.getHandoff(SNAPSHOT_ID)
    expect(stored?.attempts.at(-1)?.error).toBe(kind === "hermes" ? "御史审查进程超时。" : "御史审查调用失败，未产生审查结论。")
    const persisted = await readFile(path.join(root, "runtime", "review-handoffs", `${SNAPSHOT_ID}.json`), "utf8")
    expect(persisted).not.toContain(SECRET)
  })

  it("keeps raw-output save failures in the store failure domain", async () => {
    const h = harness()
    await seedSubmitted(h.handoffStore)
    vi.spyOn(h.handoffStore, "writeRawOutput").mockRejectedValue(new Error(SECRET))
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-store-unavailable", message: "交审运行态不可用，已停止审查。" })
    expect(JSON.stringify(await h.handoffStore.getHandoff(SNAPSHOT_ID))).not.toContain(SECRET)
    expect((await h.boardStore.read())[0].comments).toEqual([])
  })

  it("uses a fixed parse failure message when output contains a secret unknown field", async () => {
    const h = harness({ reviewer: async () => JSON.stringify({ ...verdict("approved"), [SECRET]: SECRET }) })
    await seedSubmitted(h.handoffStore)
    const outcome = await h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
    expect(outcome.attempt.error).toBe("御史输出未通过结论校验，未产生审查结论。")
    expect(JSON.stringify(outcome)).not.toContain(SECRET)
    expect(JSON.stringify(await h.handoffStore.getHandoff(SNAPSHOT_ID))).not.toContain(SECRET)
    expect((await h.boardStore.read())[0].comments).toEqual([])
  })

  it("blocks a second local run while the first reviewer is still active", async () => {
    let release!: () => void
    let started!: () => void
    const startedPromise = new Promise<void>((resolve) => { started = resolve })
    const finishPromise = new Promise<void>((resolve) => { release = resolve })
    const h = harness({ reviewer: async () => {
      started()
      await finishPromise
      return JSON.stringify(verdict("approved"))
    } })
    await seedSubmitted(h.handoffStore)
    const first = h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
    await startedPromise
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-already-running" })
    release()
    await first
    expect(h.reviewer).toHaveBeenCalledTimes(1)
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts).toHaveLength(1)
  })

  it.each(["unconfirmed", "exit_only", "incomplete"] as const)("blocks %s history across snapshots after recreating the orchestrator", async (kind) => {
    const h = harness()
    const stage = kind === "incomplete" ? diagnosticStage("help", "running") : {
      ...diagnosticStage(), state: "cleanup_unconfirmed" as const, closeObserved: false,
      checksMask: 0,
      exitObserved: kind === "exit_only", exitCode: kind === "exit_only" ? 0 : null,
      cleanupState: kind, failureCode: "CLEANUP_UNCONFIRMED" as const,
    }
    await h.handoffStore.createHandoff({ ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "OLD-SNAPSHOT", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "old-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: diagnostics([stage]) }] })
    await seedSubmitted(h.handoffStore)
    await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-cleanup-unconfirmed" })
    expect(h.reviewer).not.toHaveBeenCalled()
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts).toEqual([])
  })

  it("blocks a persisted running attempt while accepting legacy failed history without diagnostics", async () => {
    const h = harness()
    await h.handoffStore.createHandoff({ ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "LEGACY-SNAPSHOT", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "legacy-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z" }] })
    await seedSubmitted(h.handoffStore)
    await h.handoffStore.startAttempt(SNAPSHOT_ID, "Hermes", "mock", new Date("2026-08-04T04:09:00.000Z"))
    await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-already-running" })
    expect(h.reviewer).not.toHaveBeenCalled()
  })

  it("does not invent diagnostics for legacy failed attempts or unrelated-task cleanup", async () => {
    const h = harness()
    await h.handoffStore.createHandoff({ ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "LEGACY-SNAPSHOT", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "legacy-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z" }] })
    await h.handoffStore.createHandoff({ ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "OTHER-SNAPSHOT", taskId: "OTHER-TASK", headCommit: "4".repeat(40),
    }, attempts: [{ attemptId: "other-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: diagnostics([
        { ...diagnosticStage(), state: "cleanup_unconfirmed", closeObserved: false,
          checksMask: 0,
          exitObserved: false, exitCode: null,
          cleanupState: "unconfirmed", failureCode: "CLEANUP_UNCONFIRMED" },
      ]) }] })
    await seedSubmitted(h.handoffStore)
    const outcome = await h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
    expect(outcome.verdict?.verdict).toBe("approved")
    expect((await h.handoffStore.getHandoff("LEGACY-SNAPSHOT"))?.attempts[0]).not.toHaveProperty("preflightDiagnostics")
  })

  it("checks task cleanup again at diagnostic start", async () => {
    const h = harness({ reviewer: async (_prompt, context) => {
      await h.handoffStore.createHandoff({ ...handoff(), status: "returned", snapshot: {
        ...snapshot(), snapshotId: "RECOVERED-SNAPSHOT", headCommit: "3".repeat(40),
      }, attempts: [{ attemptId: "recovered-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
        status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: diagnostics([
          { ...diagnosticStage(), state: "cleanup_unconfirmed", closeObserved: false,
            checksMask: 0,
            exitObserved: false, exitCode: null,
            cleanupState: "unconfirmed", failureCode: "CLEANUP_UNCONFIRMED" },
        ]) }] })
      await context!.onDiagnostic(diagnostics([diagnosticStage("help", "running")]))
      return JSON.stringify(verdict("approved"))
    } })
    await seedSubmitted(h.handoffStore)
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-cleanup-unconfirmed" })
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts.at(-1)?.preflightDiagnostics).toBeUndefined()
    expect((await h.boardStore.read())[0].comments).toEqual([])
  })

  it("checks cleanup after the final phase is saved and before the model stage starts", async () => {
    const modelStage = vi.fn()
    const completed = diagnostics([
      diagnosticStage("help"), diagnosticStage("tools_list"), diagnosticStage("invalid_toolset"),
    ])
    const h = harness({ reviewer: async (_prompt, context) => {
      await context!.onDiagnostic(completed)
      await h.handoffStore.createHandoff({ ...handoff(), status: "returned", snapshot: {
        ...snapshot(), snapshotId: "RECOVERED-BEFORE-MODEL", headCommit: "3".repeat(40),
      }, attempts: [{ attemptId: "recovered-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
        status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: {
          ...diagnostics([
            { ...diagnosticStage(), state: "cleanup_unconfirmed", closeObserved: false,
              checksMask: 0,
              exitObserved: false, exitCode: null,
              cleanupState: "unconfirmed", failureCode: "CLEANUP_UNCONFIRMED" },
          ]), runId: "abcdefab-1234-4234-8234-123456789abc",
        } }] })
      expect(context?.beforeSpawn).toBeTypeOf("function")
      await context!.beforeSpawn!()
      modelStage()
      return JSON.stringify(verdict("approved"))
    } })
    await seedSubmitted(h.handoffStore)
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-cleanup-unconfirmed", status: 409 })
    expect(modelStage).not.toHaveBeenCalled()
    const attempt = (await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts.at(-1)
    expect(attempt?.status).toBe("failed")
    expect(attempt?.preflightDiagnostics).toEqual(completed)
    expect((await h.boardStore.read())[0].comments).toEqual([])
  })

  it("persists formal-process cleanup uncertainty while preserving the first failure and preflight proof", async () => {
    const completed = diagnostics([
      diagnosticStage("help"), diagnosticStage("tools_list"), diagnosticStage("invalid_toolset"),
    ])
    const h = harness({ reviewer: async (_prompt, context) => {
      await context!.onDiagnostic(completed)
      await context!.beforeSpawn!()
      throw new HermesReviewerError(SECRET, "TIMEOUT", completed, true)
    } })
    await seedSubmitted(h.handoffStore)
    await expect(h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-hermes-failed", message: "御史审查进程超时。" })
    const stored = await h.handoffStore.getHandoff(SNAPSHOT_ID)
    expect(stored?.attempts.at(-1)).toMatchObject({
      status: "failed", error: "御史审查进程超时。", cleanupUnconfirmed: true, preflightDiagnostics: completed,
    })
    expect(JSON.stringify(stored)).not.toContain(SECRET)
    await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-cleanup-unconfirmed", status: 409 })
    expect(h.reviewer).toHaveBeenCalledTimes(1)
    expect((await h.boardStore.read())[0].comments).toEqual([])
  })

  it("does not claim a persisted formal cleanup flag when the attempt save fails", async () => {
    const completed = diagnostics([
      diagnosticStage("help"), diagnosticStage("tools_list"), diagnosticStage("invalid_toolset"),
    ])
    const h = harness({ reviewer: async (_prompt, context) => {
      await context!.onDiagnostic(completed)
      await context!.beforeSpawn!()
      throw new HermesReviewerError(SECRET, "TIMEOUT", completed, true)
    } })
    await seedSubmitted(h.handoffStore)
    const update = h.handoffStore.updateHandoff.bind(h.handoffStore)
    vi.spyOn(h.handoffStore, "updateHandoff").mockImplementation((snapshotId, mutate) => update(snapshotId, async (current) => {
      const mutation = await mutate(current)
      if (mutation.next?.attempts.at(-1)?.cleanupUnconfirmed === true) throw new Error(SECRET)
      return mutation
    }))
    const failure = await h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: "review-store-unavailable", message: "交审运行态不可用，已停止审查。" })
    expect(failure).not.toHaveProperty("diagnosticsSaved")
    expect(String(failure)).not.toContain(SECRET)
    const attempt = (await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts.at(-1)
    expect(attempt?.preflightDiagnostics).toEqual(completed)
    expect(attempt).not.toHaveProperty("cleanupUnconfirmed")
    expect(attempt?.status).toBe("running")
    await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-already-running" })
    expect(h.reviewer).toHaveBeenCalledTimes(1)
  })

  it("blocks an explicit cleanup flag on another snapshot even when it has no preflight report", async () => {
    const h = harness()
    await h.handoffStore.createHandoff({ ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "FORMAL-CLEANUP-SNAPSHOT", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "old-formal-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z", cleanupUnconfirmed: true }] })
    await seedSubmitted(h.handoffStore)
    await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-cleanup-unconfirmed", status: 409 })
    expect(h.reviewer).not.toHaveBeenCalled()
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts).toEqual([])
    expect((await h.handoffStore.getHandoff("FORMAL-CLEANUP-SNAPSHOT"))?.attempts[0]).not.toHaveProperty("preflightDiagnostics")
  })

  it.each([
    { name: "failed-pending", state: "failed", cleanupState: "pending", closeObserved: false, failureCode: "TIMEOUT" },
    { name: "failed-closed-without-close", state: "failed", cleanupState: "closed", closeObserved: false, failureCode: "TIMEOUT" },
    { name: "passed-unconfirmed", state: "passed", cleanupState: "unconfirmed", closeObserved: false, failureCode: null },
  ] as const)("blocks contradictory $name history from a reconstructed guard even with a loose Store", async (row) => {
    const h = harness()
    await seedSubmitted(h.handoffStore)
    const corrupt: ReviewHandoff = { ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "CORRUPT-HISTORY", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "old-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: diagnostics([
        { ...diagnosticStage(), state: row.state, cleanupState: row.cleanupState,
          closeObserved: row.closeObserved, failureCode: row.failureCode },
      ]) }] }
    // Deliberately bypass the parser at this mocked read boundary to exercise the guard itself.
    const list = h.handoffStore.listHandoffs.bind(h.handoffStore)
    vi.spyOn(h.handoffStore, "listHandoffs").mockImplementation(async () => [...await list(), corrupt])
    await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-cleanup-unconfirmed", status: 409 })
    expect(h.reviewer).not.toHaveBeenCalled()
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts).toEqual([])
    expect((await h.boardStore.read())[0].comments).toEqual([])
  })

  it("fails closed on contradictory disk history after reconstructing Store and orchestrator", async () => {
    const h = harness()
    await seedSubmitted(h.handoffStore)
    const corrupt = { ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "CORRUPT-DISK", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "old-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: diagnostics([
        { ...diagnosticStage(), state: "failed", cleanupState: "pending", closeObserved: false, failureCode: "TIMEOUT" },
      ]) }] }
    const paths = createReviewRuntimePaths({ DCOS_RUNTIME_DIR: path.join(root, "runtime") })
    await writeFile(paths.handoff("CORRUPT-DISK"), JSON.stringify(corrupt), "utf8")
    const rebuilt = harness()
    await expect(rebuilt.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-store-unavailable", status: 500 })
    expect(rebuilt.reviewer).not.toHaveBeenCalled()
    expect((await rebuilt.boardStore.read())[0].comments).toEqual([])
  })

  function helpChild() {
    const child = Object.assign(new EventEmitter(), {
      pid: 42, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(() => false),
    })
    queueMicrotask(() => {
      child.emit("spawn")
      child.stdout.emit("data", Buffer.from("usage: hermes --oneshot --toolsets"))
      child.emit("exit", 0, null)
      child.emit("close", 0, null)
    })
    return child
  }

  it.each(["review-cleanup-unconfirmed", "review-already-running"] as const)(
    "keeps actual adapter diagnostic-start %s as 409 across ChildProcess and Store", async (code) => {
      vi.useFakeTimers()
      const spawn = vi.fn(helpChild)
      const adapter = createHermesReviewer({ spawn, env: { HERMES_REVIEW_COMMAND: "hermes" } })
      const h = harness({ reviewer: adapter.run })
      await seedSubmitted(h.handoffStore)
      const update = h.handoffStore.updateHandoff.bind(h.handoffStore)
      let injected = false
      vi.spyOn(h.handoffStore, "updateHandoff").mockImplementation(async (snapshotId, mutate) => {
        const result = await update(snapshotId, mutate)
        const stored = await h.handoffStore.getHandoff(snapshotId)
        if (!injected && stored?.attempts.at(-1)?.preflightDiagnostics?.stages[0]?.state === "passed") {
          injected = true
          await h.handoffStore.createHandoff({ ...handoff(), status: "returned", snapshot: {
            ...snapshot(), snapshotId: "RECOVERED-AFTER-HELP", headCommit: "3".repeat(40),
          }, attempts: [{ attemptId: "recovered-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
            status: code === "review-already-running" ? "running" : "failed",
            startedAt: "2026-08-04T04:00:00.000Z",
            ...(code === "review-cleanup-unconfirmed" ? { cleanupUnconfirmed: true } : {}),
          }] })
        }
        return result
      })
      const failure = await h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
        .catch((error: unknown) => error)
      expect(failure).toMatchObject({ code, status: 409 })
      expect(spawn).toHaveBeenCalledTimes(1)
      const attempt = (await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts.at(-1)
      expect(attempt).toMatchObject({ status: "failed", preflightDiagnostics: { stages: [
        { phase: "help", state: "passed", cleanupState: "closed", closeObserved: true },
        { phase: "tools_list", state: "failed", cleanupState: "not_spawned", closeObserved: false },
      ] } })
      expect(attempt?.error).toBe((failure as Error).message)
      expect(JSON.stringify(attempt)).not.toContain(SECRET)
      expect((await h.boardStore.read())[0].comments).toEqual([])
    },
  )

  it("keeps actual adapter persistence failure as safe Store 500 without spawning", async () => {
    const spawn = vi.fn(helpChild)
    const adapter = createHermesReviewer({ spawn, env: { HERMES_REVIEW_COMMAND: "hermes" } })
    const h = harness({ reviewer: adapter.run })
    await seedSubmitted(h.handoffStore)
    const update = h.handoffStore.updateHandoff.bind(h.handoffStore)
    vi.spyOn(h.handoffStore, "updateHandoff").mockImplementation((snapshotId, mutate) => update(snapshotId, async (current) => {
      const mutation = await mutate(current)
      if (mutation.next?.attempts.at(-1)?.preflightDiagnostics) throw new Error(SECRET)
      return mutation
    }))
    const failure = await h.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
      .catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: "review-store-unavailable", status: 500 })
    expect(String(failure)).not.toContain(SECRET)
    expect(spawn).not.toHaveBeenCalled()
    expect((await h.boardStore.read())[0].comments).toEqual([])
  })

  const activityCases: Array<{ label: string; activity: Partial<PreflightStage> }> = [
    ...(["accepted", "refused", "threw", "unavailable"] as const).map((killRequestResult) => ({
      label: `termination with ${killRequestResult}`, activity: { terminationRequested: true, killRequestResult },
    })),
    { label: "termination without a kill result", activity: { terminationRequested: true } },
    { label: "kill without a termination request", activity: { killRequestResult: "accepted" } },
    { label: "stdout activity", activity: { stdoutBytes: 1, stdoutCapturedBytes: 1 } },
    { label: "stderr activity", activity: { stderrBytes: 1, stderrCapturedBytes: 1 } },
    { label: "stdout captured only", activity: { stdoutCapturedBytes: 1 } },
    { label: "stderr captured only", activity: { stderrCapturedBytes: 1 } },
    { label: "stdout omitted only", activity: { stdoutOmittedBytes: 1 } },
    { label: "stderr omitted only", activity: { stderrOmittedBytes: 1 } },
    { label: "stdout limited only", activity: { stdoutLimited: true } },
    { label: "stderr limited only", activity: { stderrLimited: true } },
    { label: "stdout tail only", activity: { utf8TailMask: 1 } },
    { label: "stderr tail only", activity: { utf8TailMask: 2 } },
    { label: "saturation only", activity: { countsSaturated: true } },
    { label: "exit payload without exit or close", activity: { exitCode: 0 } },
    { label: "signal without exit or close", activity: { signal: "SIGTERM" } },
    { label: "checks without a process", activity: { checksMask: 1 } },
    { label: "termination and both streams", activity: {
      terminationRequested: true, killRequestResult: "accepted", stdoutBytes: 4, stdoutCapturedBytes: 4,
      stderrBytes: 2, stderrCapturedBytes: 2,
    } },
  ]

  function noProcessStage(activity: Partial<PreflightStage> = {}): PreflightStage {
    return { ...diagnosticStage(), state: "failed", cleanupState: "not_spawned", failureCode: "SPAWN_FAILED",
      spawnObserved: false, pid: null, exitObserved: false, closeObserved: false, exitCode: null,
      stdoutBytes: 0, stdoutCapturedBytes: 0, checksMask: 0, ...activity }
  }

  it.each(activityCases)("blocks reconstructed not_spawned with $label at a loose Store boundary", async ({ activity }) => {
    const h = harness()
    await seedSubmitted(h.handoffStore)
    const old: ReviewHandoff = { ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "R3-OLD-ACTIVITY", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "old-activity-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: diagnostics([noProcessStage(activity)]) }] }
    const list = h.handoffStore.listHandoffs.bind(h.handoffStore)
    vi.spyOn(h.handoffStore, "listHandoffs").mockImplementation(async () => [...await list(), old])
    await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-cleanup-unconfirmed", status: 409 })
    expect(h.reviewer).not.toHaveBeenCalled()
    expect((await h.handoffStore.getHandoff(SNAPSHOT_ID))?.attempts).toEqual([])
    expect((await h.boardStore.read())[0].comments).toEqual([])
  })

  it.each(activityCases)("blocks reconstructed disk not_spawned with $label before starting an attempt", async ({ activity }) => {
    const h = harness()
    await seedSubmitted(h.handoffStore)
    const old = { ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "R3-OLD-DISK", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "old-activity-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: diagnostics([noProcessStage(activity)]) }] }
    const paths = createReviewRuntimePaths({ DCOS_RUNTIME_DIR: path.join(root, "runtime") })
    await writeFile(paths.handoff("R3-OLD-DISK"), JSON.stringify(old), "utf8")
    const rebuilt = harness()
    await expect(rebuilt.orchestrator.runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-store-unavailable", status: 500 })
    expect(rebuilt.reviewer).not.toHaveBeenCalled()
    expect((await rebuilt.boardStore.read())[0].comments).toEqual([])
  })

  it("allows a factual not_spawned failure with no activity after reconstruction", async () => {
    const h = harness()
    await h.handoffStore.createHandoff({ ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "R3-NO-PROCESS", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "no-process-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: diagnostics([noProcessStage()]) }] })
    await seedSubmitted(h.handoffStore)
    const result = await h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID })
    expect(result.verdict?.verdict).toBe("approved")
    expect(h.reviewer).toHaveBeenCalledOnce()
  })

  const cleanupContradictions = (["closed", "pending", "exit_only", "unconfirmed"] as const).flatMap((cleanupState) => [
    { cleanupState, label: "termination without result", fields: { terminationRequested: true, killRequestResult: "not_requested" as const } },
    { cleanupState, label: "kill result without request", fields: { terminationRequested: false, killRequestResult: "accepted" as const } },
    { cleanupState, label: "stdout count mismatch", fields: { stdoutBytes: 1, stdoutCapturedBytes: 0, stdoutOmittedBytes: 0 } },
    { cleanupState, label: "stderr count mismatch", fields: { stderrBytes: 1, stderrCapturedBytes: 0, stderrOmittedBytes: 0 } },
  ])

  it.each(cleanupContradictions)("rejects reconstructed $cleanupState with $label", async ({ cleanupState, fields }) => {
    const h = harness()
    await seedSubmitted(h.handoffStore)
    const stage: PreflightStage = cleanupState === "pending" ? diagnosticStage("help", "running") : {
      ...diagnosticStage(), state: cleanupState === "closed" ? "failed" : "cleanup_unconfirmed",
      cleanupState, closeObserved: cleanupState === "closed", exitObserved: cleanupState !== "unconfirmed",
      exitCode: cleanupState === "unconfirmed" ? null : 0, failureCode: "TIMEOUT", checksMask: 0,
    }
    const old: ReviewHandoff = { ...handoff(), status: "returned", snapshot: {
      ...snapshot(), snapshotId: "R3-CLEANUP-MATRIX", headCommit: "3".repeat(40),
    }, attempts: [{ attemptId: "matrix-attempt", attemptNumber: 1, runtimeName: "Hermes", model: "mock",
      status: "failed", startedAt: "2026-08-04T04:00:00.000Z", preflightDiagnostics: diagnostics([{ ...stage, ...fields }]) }] }
    const list = h.handoffStore.listHandoffs.bind(h.handoffStore)
    vi.spyOn(h.handoffStore, "listHandoffs").mockImplementation(async () => [...await list(), old])
    await expect(h.createOrchestrator().runReview({ taskId: "DCOS-AUTO-REVIEW-1B", snapshotId: SNAPSHOT_ID }))
      .rejects.toMatchObject({ code: "review-cleanup-unconfirmed", status: 409 })
    expect(h.reviewer).not.toHaveBeenCalled()
    expect((await h.boardStore.read())[0].comments).toEqual([])
  })
})
