import { NextRequest } from "next/server"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
vi.mock("@/lib/court-board-api", () => ({
  fetchCourtBoardItems: vi.fn(async () => []),
  fetchReviewQueue: vi.fn(),
  fetchReviewState: vi.fn(),
  fetchScheduledWorkflowProjection: vi.fn(),
  fetchTriggerRegistry: vi.fn(),
  migrateLegacyCourtBoardItems: vi.fn(async () => null),
  upsertCourtBoardItem: vi.fn(),
}))
vi.mock("@/app/court-board/decision-controls", () => ({
  DecisionControls: () => null,
  useDecisionApprovalVerification: () => "none",
}))
vi.mock("@/app/court-board/review-controls", () => ({
  ReviewControls: () => null,
}))

import { createCourtBoardPostHandler } from "@/app/api/court-board/handler"
import { CourtBoardWorkspace } from "@/app/court-board/court-board-workspace"
import {
  filterBoardItemsByView,
  getUnresolvedBlockers,
  groupBoardItemsByConvoy,
  isReadyToClaim,
} from "@/lib/court-board"
import type { CourtBoardStore } from "@/lib/court-board-store"
import type { CourtBoardItem } from "@/lib/types"

function itemFixture(overrides: Partial<CourtBoardItem> & { id: string }): CourtBoardItem {
  return {
    threadId: `thread-${overrides.id.toLowerCase()}`,
    fromOfficialId: "secretariat",
    toOfficialId: "works",
    type: "task",
    projectId: "douchain",
    project: "BeanLink",
    status: "open",
    title: `Title for ${overrides.id}`,
    body: "Body",
    createdAt: "2026-11-27T01:00:00.000Z",
    updatedAt: "2026-11-27T01:00:00.000Z",
    comments: [],
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("court-board dependency filter, needs_human view, and convoy grouping (DCOS-UX-T7)", () => {
  it("resolves blockers strictly and filters ready_to_claim / needs_human / convoy views", () => {
    const doneDep = itemFixture({ id: "DEP-DONE", status: "done", convoyId: "BEAN-ALPHA" })
    const openDep = itemFixture({ id: "DEP-OPEN", status: "in_progress", convoyId: "BEAN-ALPHA" })
    const readyTask = itemFixture({
      id: "TASK-READY",
      status: "open",
      blockedBy: ["DEP-DONE"],
      convoyId: "BEAN-ALPHA",
    })
    const waitingDepTask = itemFixture({
      id: "TASK-WAIT-DEP",
      status: "open",
      blockedBy: ["DEP-OPEN", "MISSING-EXT"],
      convoyId: "BEAN-ALPHA",
    })
    const humanTask = itemFixture({
      id: "TASK-HUMAN",
      status: "needs_human",
      convoyId: "BEAN-BETA",
    })
    const ungroupedOpen = itemFixture({
      id: "TASK-UNGROUPED",
      status: "open",
    })

    const all = [doneDep, openDep, readyTask, waitingDepTask, humanTask, ungroupedOpen]

    expect(getUnresolvedBlockers(readyTask, all)).toEqual([])
    expect(getUnresolvedBlockers(waitingDepTask, all)).toEqual(["DEP-OPEN", "MISSING-EXT"])

    expect(isReadyToClaim(readyTask, all)).toBe(true)
    expect(isReadyToClaim(waitingDepTask, all)).toBe(false)
    expect(isReadyToClaim(openDep, all)).toBe(false)
    expect(isReadyToClaim(ungroupedOpen, all)).toBe(true)

    expect(filterBoardItemsByView(all, "ready_to_claim").map((i) => i.id)).toEqual([
      "TASK-READY",
      "TASK-UNGROUPED",
    ])
    expect(filterBoardItemsByView(all, "needs_human").map((i) => i.id)).toEqual(["TASK-HUMAN"])

    const convoySorted = filterBoardItemsByView(all, "convoy")
    expect(convoySorted.at(-1)?.id).toBe("TASK-UNGROUPED")

    const groups = groupBoardItemsByConvoy(all)
    expect(groups.map((g) => g.label)).toEqual(["BEAN-ALPHA", "BEAN-BETA", "未编组"])
    expect(groups[0]).toMatchObject({
      isNamed: true,
      doneCount: 1,
      readyCount: 1,
      blockedCount: 1,
    })
  })

  it("validates optional blockedBy and convoyId on POST /api/court-board", async () => {
    vi.stubEnv("DCOS_API_KEY", "test-key")
    let stored: CourtBoardItem[] = []
    const mockStore: CourtBoardStore = {
      read: vi.fn(async () => stored),
      update: vi.fn(async (mutator) => {
        const outcome = mutator(stored)
        if (outcome.next) stored = outcome.next
        return outcome.result
      }),
      appendReviewVerdictAndTransition: vi.fn(),
    } as unknown as CourtBoardStore

    const handler = createCourtBoardPostHandler(mockStore)

    const badBlockedBy = await handler(
      new NextRequest("http://localhost/api/court-board", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dcos-api-key": "test-key" },
        body: JSON.stringify(itemFixture({ id: "BAD-1", blockedBy: [""] })),
      }),
    )
    expect(badBlockedBy.status).toBe(400)
    expect(await badBlockedBy.json()).toMatchObject({ error: "blockedBy 必须是非空字符串数组" })

    const badConvoy = await handler(
      new NextRequest("http://localhost/api/court-board", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dcos-api-key": "test-key" },
        body: JSON.stringify(itemFixture({ id: "BAD-2", convoyId: "   " })),
      }),
    )
    expect(badConvoy.status).toBe(400)
    expect(await badConvoy.json()).toMatchObject({ error: "convoyId 必须是非空字符串" })

    const validRes = await handler(
      new NextRequest("http://localhost/api/court-board", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dcos-api-key": "test-key" },
        body: JSON.stringify(
          itemFixture({ id: "GOOD-1", blockedBy: ["DEP-1"], convoyId: "CONVOY-1" }),
        ),
      }),
    )
    expect(validRes.status).toBe(200)
    expect(stored[0]).toMatchObject({
      id: "GOOD-1",
      blockedBy: ["DEP-1"],
      convoyId: "CONVOY-1",
    })
  })

  it("renders search landmark, view filter buttons, convoy badge, and blocker cue in CourtBoardWorkspace", () => {
    const dep = itemFixture({ id: "DEP-A", status: "in_progress", convoyId: "BATCH-01" })
    const child = itemFixture({
      id: "TASK-B",
      status: "open",
      blockedBy: ["DEP-A"],
      convoyId: "BATCH-01",
    })
    const human = itemFixture({ id: "TASK-C", status: "needs_human" })

    const html = renderToStaticMarkup(
      React.createElement(CourtBoardWorkspace, {
        initialItems: [dep, child, human],
        initialGeneratedAt: "2026-11-27T07:00:00.000Z",
      }),
    )

    expect(html).toContain('<search aria-label="议事厅工单筛选"')
    expect(html).toContain("全部 (3)")
    expect(html).toContain("可立即领取 (0)")
    expect(html).toContain("待人工 / 朱批 (1)")
    expect(html).toContain("按批次分组 (1)")
    expect(html).toContain("批次 BATCH-01")
    expect(html).toContain("前置未结：DEP-A")
  })
})
