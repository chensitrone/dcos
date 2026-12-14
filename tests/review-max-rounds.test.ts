import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createCourtBoardStore } from "@/lib/court-board-store"
import { createReviewHandoffService } from "@/lib/review/handoff-service"
import type { ReviewHandoffStore } from "@/lib/review/handoff-store"
import type { ReviewHandoff } from "@/lib/review/types"
import type { Comment, CourtBoardItem } from "@/lib/types"

function makeTask(priorReturns: number): CourtBoardItem {
  const comments: Comment[] = Array.from({ length: priorReturns }, (_, idx) => ({
    ts: `2026-12-11T10:0${idx}:00+08:00`,
    role: "中书省/操作员",
    type: "审核",
    verdict: "打回",
    body: `【处置·打回返工】\n快照：snap-${idx + 1}\n原因：第 ${idx + 1} 轮退回`,
  }))
  return {
    id: "TASK-REWORK-1",
    threadId: "thread-rework-1",
    fromOfficialId: "works",
    toOfficialId: "censorate",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status: "review_pending",
    title: "Rework circuit breaker test",
    body: "Verify maxReviewRounds stops infinite ping-pong",
    createdAt: "2026-12-11T10:00:00+08:00",
    updatedAt: "2026-12-11T10:00:00+08:00",
    comments,
  }
}

function makeHandoff(snapshotId: string): ReviewHandoff {
  return {
    status: "submitted",
    submittedAt: "2026-12-11T10:05:00+08:00",
    snapshot: {
      schemaVersion: 1,
      snapshotId,
      taskId: "TASK-REWORK-1",
      projectId: "digital-court-os",
      sessionId: "sess-1",
      repositoryRoot: "/tmp/repo",
      branch: "main",
      baseCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
      commits: [],
      changedFiles: [],
      diffStat: "",
      unifiedDiff: "",
      diffSha256: "c".repeat(64),
      verification: [],
      warnings: [],
      createdAt: "2026-12-11T10:04:00+08:00",
    },
    attempts: [
      {
        attemptId: "att-1",
        startedAt: "2026-12-11T10:05:10+08:00",
        finishedAt: "2026-12-11T10:05:20+08:00",
        status: "completed",
        verdict: {
          verdict: "needs-revision",
          summary: "needs rework",
          blockingIssues: [],
          warnings: [],
        },
      },
    ],
  } as unknown as ReviewHandoff
}

describe("L3 maxReviewRounds rework circuit breaker", () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  function setupService(priorReturns: number, maxReviewRounds: number) {
    const dir = mkdtempSync(path.join(tmpdir(), "dcos-max-rounds-"))
    tempDirs.push(dir)
    const boardPath = path.join(dir, "court_board.json")
    writeFileSync(boardPath, JSON.stringify([makeTask(priorReturns)], null, 2), "utf8")
    const boardStore = createCourtBoardStore({
      filePath: boardPath,
      backupDir: path.join(dir, "backups"),
    })

    let storedHandoff = makeHandoff("snap-current")
    const handoffStore = {
      getHandoff: vi.fn(async (id: string) =>
        id === storedHandoff.snapshot.snapshotId ? storedHandoff : null,
      ),
      getActiveHandoffForTask: vi.fn(async () => storedHandoff),
      updateHandoff: vi.fn(async (_id: string, fn: (h: ReviewHandoff) => { next: ReviewHandoff; result: unknown }) => {
        const res = fn(storedHandoff)
        storedHandoff = res.next
        return res.result
      }),
      deactivateContext: vi.fn(async () => {}),
    } as unknown as ReviewHandoffStore

    const service = createReviewHandoffService({
      boardStore,
      handoffStore,
      resolveProjectRoot: () => dir,
      collectEvidence: vi.fn() as never,
      runVerification: vi.fn() as never,
      git: {} as never,
      now: () => new Date("2026-12-11T10:10:00+08:00"),
      maxReviewRounds,
    })

    return { service, boardStore }
  }

  it("allows returnHandoff while prior return rounds are below maxReviewRounds and attaches meter telemetry", async () => {
    const { service, boardStore } = setupService(1, 2)
    const res = await service.returnHandoff({
      taskId: "TASK-REWORK-1",
      snapshotId: "snap-current",
      reason: "second round fix needed",
    })
    expect(res.reused).toBe(false)
    expect(res.item.status).toBe("in_progress")
    expect((await boardStore.read())[0]?.status).toBe("in_progress")
    expect(res.meter).toMatchObject({
      round: 2,
      maxReviewRounds: 2,
      remainingRounds: 0,
      exhausted: true,
    })
    const latestComment = res.item.comments?.at(-1)?.body ?? ""
    expect(latestComment).toContain("[Meter] round=2/2")

    const publicState = await service.getPublicReviewState("TASK-REWORK-1")
    expect(publicState.reworkMeter).toMatchObject({
      round: 2,
      maxReviewRounds: 2,
      exhausted: true,
    })
  })

  it("blocks returnHandoff with 409 review-max-rounds-exceeded once limit is reached, while allowing escalateHandoff", async () => {
    const { service, boardStore } = setupService(2, 2)
    await expect(
      service.returnHandoff({
        taskId: "TASK-REWORK-1",
        snapshotId: "snap-current",
        reason: "third round ping-pong",
      }),
    ).rejects.toMatchObject({
      code: "review-max-rounds-exceeded",
      status: 409,
    })

    // Task stays in review_pending and can be escalated cleanly to needs_human
    expect((await boardStore.read())[0]?.status).toBe("review_pending")
    const escalated = await service.escalateHandoff({
      taskId: "TASK-REWORK-1",
      snapshotId: "snap-current",
      reason: "hit max review rounds, escalate to human",
    })
    expect(escalated.item.status).toBe("needs_human")
  })
})
