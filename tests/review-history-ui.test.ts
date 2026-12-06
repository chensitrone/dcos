import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/court-board-api", () => ({
  escalateCourtBoardReview: vi.fn(),
  returnCourtBoardReview: vi.fn(),
  runCourtBoardReview: vi.fn(),
}))

import { ReviewControls } from "@/app/court-board/review-controls"
import type { PublicReviewState, ReviewHandoffStatus, ReviewVerdictName } from "@/lib/review/types"
import type { CourtBoardItem, CourtBoardStatus } from "@/lib/types"

const item: CourtBoardItem = {
  id: "TASK-REVIEW-RECEIPT", threadId: "thread-receipt", projectId: "digital-court-os", project: "DCOS", type: "task",
  status: "done", fromOfficialId: "secretariat", toOfficialId: "works", title: "Review receipt", body: "Read-only receipt",
  createdAt: "2026-10-10T01:00:00.000Z", updatedAt: "2026-10-10T06:36:52.146Z", comments: [],
}

function receipt(handoffStatus: ReviewHandoffStatus = "completed", verdict: ReviewVerdictName = "approved"): PublicReviewState {
  return {
    taskId: item.id, snapshotId: "snapshot-receipt-12345678901234567890", baseCommit: "f".repeat(40), headCommit: "a".repeat(40),
    branch: "master", changedFileCount: 2, verification: { passed: 4, failed: 0 }, warnings: [], handoffStatus,
    latestAttempt: { attemptId: "attempt-receipt-1", attemptNumber: 1, status: "completed", startedAt: "2026-10-10T06:34:26.871Z", finishedAt: "2026-10-10T06:36:52.146Z" },
    latestVerdict: {
      schemaVersion: 1, snapshotId: "snapshot-receipt-12345678901234567890", verdict, summary: "冻结证据完整，审查通过。",
      evidence: [{ file: "docs/guide.md", claim: "全部变更已核对。" }], risks: [{ severity: "low", finding: "读取计数可能随时间变化。" }],
      requiredFixes: [], suggestions: ["后续保存脱敏读取回证。"],
    },
  }
}

function render(status: CourtBoardStatus, reviewState: PublicReviewState | null, error?: string) {
  return renderToStaticMarkup(React.createElement(ReviewControls, { item: { ...item, status }, reviewState, error, onChanged: vi.fn() }))
}

function expectNoActions(html: string) {
  expect(html).not.toContain("<button")
  expect(html).not.toContain("<input")
  expect(html).not.toContain("开始御史审查")
  expect(html).not.toContain("打回 Codex 返工")
  expect(html).not.toContain("保持待审核")
}

describe("Court Board read-only formal review receipt", () => {
  it("keeps the approved result, frozen evidence and attempt times visible after the Board task is done", () => {
    const state = receipt()
    const frozen = JSON.stringify(state)
    const html = render("done", state)
    expect(html).toContain("审查回证（只读）")
    expect(html).toContain("approved")
    expect(html).toContain("冻结证据完整，审查通过。")
    expect(html).toContain("收单完成。")
    expect(html).toContain("冻结提交：ffffffff..aaaaaaaa")
    expect(html).toContain("变更文件：2；验证通过：4")
    expect(html).toContain('dateTime="2026-10-10T06:34:26.871Z"')
    expect(html).toContain('dateTime="2026-10-10T06:36:52.146Z"')
    expect(html).toContain("最近审查：第 1 次，已结束")
    expect(html).toContain("必须修复：0；风险：1；建议：1")
    expect(html).toContain("查看裁定详情")
    expect(html).toContain("docs/guide.md：全部变更已核对。")
    expect(html).toContain("读取计数可能随时间变化。")
    expect(html).toContain("后续保存脱敏读取回证。")
    expectNoActions(html)
    expect(JSON.stringify(state)).toBe(frozen)
  })

  it("shows escalated handoff history even when the reviewer verdict remains needs-revision", () => {
    const html = render("needs_human", receipt("escalated", "needs-revision"))
    expect(html).toContain("审查回证（只读）")
    expect(html).toContain("needs-revision")
    expect(html).toContain("该快照已升级中书令。")
    expect(html).not.toContain("收单完成。")
    expectNoActions(html)
  })

  it.each(["completed", "escalated", "returned", "ready"] as const)("does not offer review actions for a pending task with a %s handoff", (handoffStatus) => {
    const html = render("review_pending", receipt(handoffStatus, "needs-revision"))
    expect(html).toContain("审查回证（只读）")
    expectNoActions(html)
  })

  it.each(["done", "needs_human"] as const)("keeps a %s Board row read-only even if its handoff is submitted", (status) => {
    expectNoActions(render(status, receipt("submitted", "rejected")))
  })

  it("does not claim that an approved historical snapshot completed a reopened pending task", () => {
    const html = render("review_pending", receipt())
    expect(html).toContain("该快照审查通过。")
    expect(html).not.toContain("收单完成。")
    expectNoActions(html)
  })

  it("preserves the human start button for a submitted pending task and disposition controls for a non-approved verdict", () => {
    const state = receipt("submitted", "needs-revision")
    const initial = { ...state, latestAttempt: null, latestVerdict: null }
    expect(render("review_pending", initial)).toContain("开始御史审查")
    const html = render("review_pending", state)
    expect(html).toContain("开始御史审查")
    expect(html).toContain("打回 Codex 返工")
    expect(html).toContain("升级中书令")
    expect(html).toContain("保持待审核")
    expect(html).not.toContain("审查回证（只读）")
  })

  it("uses an explicit empty receipt instead of a loading message when no history exists", () => {
    const empty: PublicReviewState = { taskId: item.id, snapshotId: null, baseCommit: null, headCommit: null, branch: null, changedFileCount: null, verification: null, warnings: [], handoffStatus: null, latestAttempt: null, latestVerdict: null }
    const html = render("done", empty)
    expect(html).toContain("暂无审查回证。")
    expect(html).not.toContain("正在加载")
    expectNoActions(html)
  })

  it("shows read failures without pretending the receipt is still loading", () => {
    const html = render("done", null, "读取鉴权失败")
    expect(html).toContain("审查回证读取失败：读取鉴权失败")
    expect(html).not.toContain("正在加载")
    expectNoActions(html)
  })

  it("does not truncate the reviewer text inside the collapsed receipt details", () => {
    const state = receipt()
    const fullFinding = "完整裁定记录。".repeat(300)
    state.latestVerdict!.risks[0].finding = fullFinding
    expect(render("done", state)).toContain(fullFinding)
  })
})
