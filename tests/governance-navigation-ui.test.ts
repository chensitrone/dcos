import { readFile } from "node:fs/promises"
import path from "node:path"

import { describe, expect, it } from "vitest"

async function source(...parts: string[]) {
  return readFile(path.join(process.cwd(), ...parts), "utf8")
}

describe("P3 governance navigation UI boundary", () => {
  it("renders one consistent authority map with explicit non-truth surfaces", async () => {
    const text = await source("components", "governance-navigation.tsx")
    expect(text).toContain("治理导航 / Authority Map")
    expect(text).toContain("权威任务状态")
    expect(text).toContain("只读派生投影")
    expect(text).toContain("运营决策记录 · truth=false")
    expect(text).toContain("证据解释 · truth=false")
    expect(text).toContain("不推断缺失的 taskId / ticketId / executionId")
  })

  it("adds Board focus and review-queue anchors without adding a new write path", async () => {
    const page = await source("app", "court-board", "page.tsx")
    const text = await source("app", "court-board", "court-board-workspace.tsx")
    expect(page).toContain("linkedFocusedItems.length === 1")
    expect(text).toContain('id="board-focus"')
    expect(text).toContain('id="review-queue"')
    expect(text).toContain('id="trigger-registry"')
    expect(text).toContain('id="scheduled-workflow"')
    expect(text).toContain("查看 Decision Ledger")
    expect(text).toContain("查看 Task Authority")
    expect(text).toContain("只按明确的 Board item id 或 linkedTaskId 聚焦")
  })

  it("links Decision Ledger tickets back to Board/Review Queue but not to guessed executions", async () => {
    const text = await source("app", "decisions", "operational-decision-ledger.tsx")
    expect(text).toContain("Ticket / Navigation")
    expect(text).toContain('link.id === "court_board"')
    expect(text).toContain('link.id === "review_queue"')
    expect(text).not.toContain("executionId: record.ticketId")
  })

  it("makes execution queries shareable by URL without changing Governance Query authority", async () => {
    const text = await source("app", "executions", "execution-explanation-workspace.tsx")
    expect(text).toContain("window.history.replaceState")
    expect(text).toContain("executionExplanationHref(id")
    expect(text).toContain("GET-only")
    expect(text).toContain("不改变 Board 或 reconciliation")
  })

  it("supports explicit task focus while preserving task authority wording", async () => {
    const text = await source("app", "tasks", "task-workspace.tsx")
    expect(text).toContain("深链任务聚焦")
    expect(text).toContain("不会把本地/历史状态提升为 Court Board authority")
    expect(text).toContain("rows={displayTasks}")
    expect(text).toContain("不等于 Court Board done")
  })
})
