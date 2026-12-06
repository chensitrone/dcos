import { describe, expect, it } from "vitest"

import { explainTaskSurfaceStatus, linkedCourtBoardItems, resolveTaskSurfaceProvenance } from "@/lib/task-authority-surface"
import type { CourtBoardItem } from "@/lib/types"

function boardItem(overrides: Partial<CourtBoardItem> = {}): CourtBoardItem {
  return {
    id: "BOARD-1",
    threadId: "THREAD-1",
    fromOfficialId: "secretariat",
    toOfficialId: "censorate",
    type: "task",
    projectId: "dcos",
    status: "review_pending",
    title: "Board task",
    body: "body",
    linkedTaskId: "TASK-1",
    createdAt: "2026-08-24T12:00:00+08:00",
    updatedAt: "2026-08-24T12:00:00+08:00",
    ...overrides,
  }
}

describe("P3 task authority surface", () => {
  it("classifies local tasks, local overlays and legacy seed tasks separately", () => {
    expect(resolveTaskSurfaceProvenance("LOCAL-TASK-1", true).source).toBe("local_demo")
    expect(resolveTaskSurfaceProvenance("Z-DC-001", true).source).toBe("local_overlay")
    expect(resolveTaskSurfaceProvenance("Z-DC-001", false).source).toBe("legacy_seed")
  })

  it("never presents a local completed marker as authoritative Board done", () => {
    const provenance = resolveTaskSurfaceProvenance("LOCAL-TASK-1", true)
    const explanation = explainTaskSurfaceStatus("已完成", provenance)
    expect(explanation.authoritative).toBe(false)
    expect(explanation.label).toBe("本地状态：已完成")
    expect(explanation.authorityNote).toContain("不等于 Court Board done")
  })

  it("marks legacy task status as display-only historical state", () => {
    const provenance = resolveTaskSurfaceProvenance("Z-DC-001", false)
    const explanation = explainTaskSurfaceStatus("已完成", provenance)
    expect(explanation.authoritative).toBe(false)
    expect(explanation.label).toBe("历史状态：已完成")
    expect(explanation.authorityNote).toContain("不是当前 Court Board 状态")
  })

  it("keeps authoritative Board records separate and linked only by linkedTaskId", () => {
    const items = [
      boardItem({ id: "B-2", linkedTaskId: "TASK-1", status: "done" }),
      boardItem({ id: "B-1", linkedTaskId: "TASK-1", status: "review_pending" }),
      boardItem({ id: "B-3", linkedTaskId: "TASK-2", status: "done" }),
    ]
    expect(linkedCourtBoardItems("TASK-1", items).map((item) => [item.id, item.status])).toEqual([
      ["B-1", "review_pending"],
      ["B-2", "done"],
    ])
  })
})
