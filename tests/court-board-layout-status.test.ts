import { readFile } from "node:fs/promises"
import path from "node:path"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/court-board-api", () => ({
  escalateCourtBoardReview: vi.fn(),
  returnCourtBoardReview: vi.fn(),
  runCourtBoardReview: vi.fn(),
}))

import { ReviewControls } from "@/app/court-board/review-controls"
import type { PublicReviewState } from "@/lib/review/types"
import type { CourtBoardItem } from "@/lib/types"

async function source(...parts: string[]) {
  return readFile(path.join(process.cwd(), ...parts), "utf8")
}

describe("Court Board responsive overflow containment and Chinese status labels (T2)", () => {
  it("enforces min-w-0 containment on Card and Table wrappers", async () => {
    const card = await source("components", "ui", "card.tsx")
    const table = await source("components", "ui", "table.tsx")

    expect(card).toContain("min-w-0 rounded-lg")
    expect(card).toContain("min-w-0 flex flex-col")
    expect(card).toContain("min-w-0 p-5 pt-0")
    expect(table).toContain("min-w-0 w-full max-w-full overflow-x-auto")
  })

  it("avoids cramped 800px grids and wraps long unbroken IDs/pre blocks in CourtBoardWorkspace", async () => {
    const workspace = await source("app", "court-board", "court-board-workspace.tsx")

    expect(workspace).not.toContain("md:grid-cols-3 xl:grid-cols-6")
    expect(workspace).not.toContain("md:grid-cols-5")
    expect(workspace).toContain("sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6")
    expect(workspace).toContain("sm:grid-cols-2 lg:grid-cols-5")
    expect(workspace).toContain("max-w-full overflow-auto whitespace-pre-wrap break-words")
    expect(workspace).toContain("handoffStatusLabels")
    expect(workspace).toContain("attemptStatusLabels")
    expect(workspace).toContain("verdictStatusLabels")
    expect(workspace).toContain("triggerObservationLabels")
    expect(workspace).toContain("scheduledDecisionLabels")
  })

  it("renders Chinese primary verdict label alongside weakened raw verdict value in ReviewControls", () => {
    const item: CourtBoardItem = {
      id: "TASK-T2-VERDICT",
      threadId: "thread-t2",
      projectId: "digital-court-os",
      project: "DCOS",
      type: "task",
      status: "done",
      fromOfficialId: "secretariat",
      toOfficialId: "works",
      title: "Verdict label check",
      body: "Body",
      createdAt: "2026-10-10T01:00:00.000Z",
      updatedAt: "2026-10-10T06:36:52.146Z",
      comments: [],
    }
    const reviewState: PublicReviewState = {
      taskId: item.id,
      snapshotId: "snapshot-12345678901234567890",
      baseCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
      branch: "master",
      changedFileCount: 1,
      verification: { passed: 1, failed: 0 },
      warnings: [],
      handoffStatus: "completed",
      latestAttempt: {
        attemptId: "attempt-1",
        attemptNumber: 1,
        status: "completed",
        startedAt: "2026-10-10T06:34:26.871Z",
        finishedAt: "2026-10-10T06:36:52.146Z",
      },
      latestVerdict: {
        schemaVersion: 1,
        snapshotId: "snapshot-12345678901234567890",
        verdict: "needs-revision",
        summary: "请补充修复。",
        evidence: [],
        risks: [],
        requiredFixes: [],
        suggestions: [],
      },
    }

    const html = renderToStaticMarkup(
      React.createElement(ReviewControls, { item, reviewState, onChanged: vi.fn() }),
    )
    expect(html).toContain("需返工")
    expect(html).toContain("needs-revision")
  })
})
