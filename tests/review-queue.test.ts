import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createReviewQueueHandler } from "@/app/api/court-board/review-queue/handler"
import { createReviewQueueService, reviewQueueAgeBand } from "@/lib/review/queue"
import type { ReviewAttempt, ReviewHandoff, ReviewSnapshot, ReviewVerdict } from "@/lib/review/types"
import type { CourtBoardItem } from "@/lib/types"

const NOW = new Date("2026-08-24T00:00:00.000Z")
const HASH = "a".repeat(40)
const OPERATOR_TOKEN = "optest"

function board(overrides: Partial<CourtBoardItem> = {}): CourtBoardItem {
  return {
    id: "TASK-1",
    threadId: "thread-1",
    fromOfficialId: "works",
    toOfficialId: "censorate",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status: "review_pending",
    title: "Review me",
    body: "fixture",
    createdAt: "2026-08-23T20:00:00.000Z",
    updatedAt: "2026-08-23T22:00:00.000Z",
    comments: [],
    ...overrides,
  }
}

function snapshot(taskId: string, createdAt = "2026-08-23T22:00:01.000Z"): ReviewSnapshot {
  return {
    schemaVersion: 1,
    snapshotId: `${taskId}-${HASH}`,
    taskId,
    projectId: "digital-court-os",
    sessionId: `session-${taskId}`,
    repositoryRoot: "C:\\repo",
    branch: "master",
    baseCommit: "b".repeat(40),
    headCommit: HASH,
    commits: [{ hash: HASH, committedAt: createdAt, subject: `feat: fixture [${taskId}]` }],
    changedFiles: [{ path: "src/a.ts", status: "M", safeToExpand: true }],
    diffStat: "1 file changed",
    diffSha256: "c".repeat(64),
    verification: [],
    warnings: [],
    createdAt,
  }
}

function verdict(snapshotId: string, name: ReviewVerdict["verdict"]): ReviewVerdict {
  return {
    schemaVersion: 1,
    snapshotId,
    verdict: name,
    summary: "fixture",
    evidence: [],
    risks: [],
    requiredFixes: [],
    suggestions: [],
  }
}

function attempt(snapshotId: string, overrides: Partial<ReviewAttempt> = {}): ReviewAttempt {
  return {
    attemptId: `attempt-${snapshotId}`,
    attemptNumber: 1,
    runtimeName: "Hermes",
    model: "review-model",
    status: "running",
    startedAt: "2026-08-23T23:00:00.000Z",
    ...overrides,
  }
}

function handoff(taskId: string, overrides: Partial<ReviewHandoff> = {}): ReviewHandoff {
  const snap = snapshot(taskId)
  return {
    schemaVersion: 1,
    snapshot: snap,
    status: "submitted",
    submittedAt: "2026-08-23T22:00:02.000Z",
    attempts: [],
    ...overrides,
  }
}

function serviceFixture(items: CourtBoardItem[], handoffs: ReviewHandoff[]) {
  const read = vi.fn(async () => structuredClone(items))
  const listHandoffs = vi.fn(async () => structuredClone(handoffs))
  const service = createReviewQueueService({
    boardStore: { read },
    handoffStore: { listHandoffs },
    now: () => NOW,
  })
  return { service, read, listHandoffs }
}

function request(cookie?: string) {
  const headers = new Headers()
  if (cookie) {
    headers.set("cookie", cookie)
    headers.set("origin", "http://localhost")
  }
  return new NextRequest("http://localhost/api/court-board/review-queue", { method: "GET", headers })
}

afterEach(() => vi.unstubAllEnvs())

describe("review queue projection", () => {
  it("derives age bands at explicit boundaries", () => {
    expect(reviewQueueAgeBand(30 * 60_000)).toBe("lt_1h")
    expect(reviewQueueAgeBand(60 * 60_000)).toBe("1h_4h")
    expect(reviewQueueAgeBand(4 * 60 * 60_000)).toBe("4h_24h")
    expect(reviewQueueAgeBand(24 * 60 * 60_000)).toBe("1d_3d")
    expect(reviewQueueAgeBand(3 * 24 * 60 * 60_000)).toBe("gte_3d")
    expect(reviewQueueAgeBand(null)).toBe("unknown")
  })

  it("projects only review_pending/needs_human and derives queue age from board.updatedAt", async () => {
    const running = handoff("TASK-1", {
      attempts: [attempt(`TASK-1-${HASH}`)],
      snapshot: { ...snapshot("TASK-1"), warnings: ["diff truncated"] },
    })
    const { service } = serviceFixture([
      board(),
      board({ id: "TASK-2", status: "needs_human", title: "Human", updatedAt: "2026-08-23T20:00:00.000Z" }),
      board({ id: "TASK-3", status: "in_progress" }),
    ], [running])

    const queue = await service.getQueue()
    expect(queue.items.map((item) => item.taskId)).toEqual(["TASK-2", "TASK-1"])
    expect(queue.items[1]).toMatchObject({
      queueEnteredAt: "2026-08-23T22:00:00.000Z",
      queueEnteredAtSource: "board.updatedAt",
      derivedAgeMs: 2 * 60 * 60_000,
      ageBand: "1h_4h",
      latestAttemptStatus: "running",
      bottleneckCode: "review_running",
      warnings: ["diff truncated"],
    })
    expect(queue.items[1]).not.toHaveProperty("assignedReviewer")
    expect(queue.items[0]).toMatchObject({ boardStatus: "needs_human", bottleneckCode: "needs_human" })
  })

  it("classifies missing snapshot, non-submitted handoff, failed/stale, and revision bottlenecks", async () => {
    const failedSnap = snapshot("FAILED")
    const staleSnap = snapshot("STALE")
    const revisionSnap = snapshot("REVISION")
    const queue = await serviceFixture([
      board({ id: "NONE" }),
      board({ id: "READY" }),
      board({ id: "FAILED" }),
      board({ id: "STALE" }),
      board({ id: "REVISION" }),
    ], [
      handoff("READY", { status: "ready" }),
      handoff("FAILED", { snapshot: failedSnap, attempts: [attempt(failedSnap.snapshotId, { status: "failed", finishedAt: "2026-08-23T23:10:00.000Z", error: "timeout" })] }),
      handoff("STALE", { snapshot: staleSnap, attempts: [attempt(staleSnap.snapshotId, { status: "stale", finishedAt: "2026-08-23T23:10:00.000Z" })] }),
      handoff("REVISION", { snapshot: revisionSnap, attempts: [attempt(revisionSnap.snapshotId, { status: "completed", finishedAt: "2026-08-23T23:10:00.000Z", verdict: verdict(revisionSnap.snapshotId, "needs-revision") })] }),
    ]).service.getQueue()
    const byId = Object.fromEntries(queue.items.map((item) => [item.taskId, item.bottleneckCode]))
    expect(byId).toMatchObject({
      NONE: "no_snapshot",
      READY: "handoff_not_submitted",
      FAILED: "review_failed",
      STALE: "review_stale",
      REVISION: "revision_required",
    })
  })

  it("computes aggregate queue metrics and review-decision throughput from durable attempts", async () => {
    const recentSnap = snapshot("RECENT")
    const weekSnap = snapshot("WEEK")
    const oldSnap = snapshot("OLD")
    const recent = handoff("RECENT", { status: "completed", snapshot: recentSnap, attempts: [attempt(recentSnap.snapshotId, { status: "completed", finishedAt: "2026-08-23T23:30:00.000Z", verdict: verdict(recentSnap.snapshotId, "approved") })] })
    const week = handoff("WEEK", { status: "completed", snapshot: weekSnap, attempts: [attempt(weekSnap.snapshotId, { status: "completed", finishedAt: "2026-08-20T00:00:00.000Z", verdict: verdict(weekSnap.snapshotId, "rejected") })] })
    const old = handoff("OLD", { status: "completed", snapshot: oldSnap, attempts: [attempt(oldSnap.snapshotId, { status: "completed", finishedAt: "2026-08-10T00:00:00.000Z", verdict: verdict(oldSnap.snapshotId, "approved") })] })
    const runningSnap = snapshot("RUNNING")
    const { service } = serviceFixture([
      board({ id: "RUNNING", updatedAt: "2026-08-23T21:00:00.000Z" }),
      board({ id: "NO-SNAP", updatedAt: "2026-08-21T00:00:00.000Z" }),
      board({ id: "HUMAN", status: "needs_human", updatedAt: "2026-08-23T23:30:00.000Z" }),
    ], [handoff("RUNNING", { snapshot: runningSnap, attempts: [attempt(runningSnap.snapshotId)] }), recent, week, old])
    const queue = await service.getQueue()
    expect(queue.metrics).toMatchObject({
      totalQueued: 3,
      pendingCount: 2,
      needsHumanCount: 1,
      oldestTaskId: "NO-SNAP",
      runningReviewCount: 1,
      failedOrStaleReviewCount: 0,
      itemsWithoutSnapshot: 2,
      reviewDecisionsLast24h: 1,
      reviewDecisionsLast7d: 2,
      averageReviewDecisionsPerDay7d: 0.29,
    })
    expect(queue.metrics.ageBands).toMatchObject({ "1h_4h": 1, gte_3d: 1, lt_1h: 1 })
  })

  it("uses only read/list operations and does not mutate Board or handoff state", async () => {
    const fixture = serviceFixture([board()], [])
    await fixture.service.getQueue()
    expect(fixture.read).toHaveBeenCalledTimes(1)
    expect(fixture.listHandoffs).toHaveBeenCalledTimes(1)
  })
})

describe("review queue GET route", () => {
  it("requires operator auth and remains GET-only", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    const getQueue = vi.fn(async () => ({ generatedAt: NOW.toISOString(), items: [], metrics: {} }))
    const handler = createReviewQueueHandler({ getQueue } as never)
    const denied = await handler(request())
    expect(denied.status).toBe(401)
    expect(getQueue).not.toHaveBeenCalled()

    const accepted = await handler(request(`dcos_write_token=${OPERATOR_TOKEN}`))
    expect(accepted.status).toBe(200)
    expect(getQueue).toHaveBeenCalledTimes(1)
    expect(await accepted.json()).toMatchObject({ queue: { items: [] } })
  })
})
