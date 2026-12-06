import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
vi.mock("@/lib/court-board-api", () => ({
  escalateCourtBoardReview: vi.fn(),
  returnCourtBoardReview: vi.fn(),
  runCourtBoardReview: vi.fn(),
}))

import { ReviewControls } from "@/app/court-board/review-controls"
import { StepReviewPanel } from "@/app/human-intent/step-review-panel"
import { buildFinalReviewPrompt } from "@/lib/final-review-prompt"
import {
  REJECTION_REASON_OPTIONS,
  formatRejectionReason,
  parseRejectionReason,
} from "@/lib/review/rejection-taxonomy"
import type { PublicReviewState } from "@/lib/review/types"
import type { CourtBoardItem } from "@/lib/types"

describe("two-stage review checklist and structured rejection taxonomy (DCOS-UX-T6)", () => {
  it("formats and parses structured rejection codes while respecting maxLength and idempotency", () => {
    expect(formatRejectionReason("scope_drift", "  修改了无关样式文件  ")).toBe("[封驳:scope_drift 范围漂移] 修改了无关样式文件")
    expect(formatRejectionReason("missing_verification", "缺少 build 输出")).toBe("[封驳:missing_verification 缺少实跑证据] 缺少 build 输出")
    expect(formatRejectionReason("invariant_violation", "绕过 Cookie 校验")).toBe("[封驳:invariant_violation 触犯冻结不变量] 绕过 Cookie 校验")
    expect(formatRejectionReason("regression", "窄屏溢出")).toBe("[封驳:regression 回归或功能缺陷] 窄屏溢出")
    expect(formatRejectionReason("other", "自定义说明")).toBe("自定义说明")
    expect(formatRejectionReason("scope_drift", "   ")).toBe("")

    const prefixed = "[封驳:scope_drift 范围漂移] 已经带前缀"
    expect(formatRejectionReason("regression", prefixed)).toBe(prefixed)

    const longFormatted = formatRejectionReason("regression", "X".repeat(2_050), 2_000)
    expect(longFormatted.length).toBe(2_000)

    expect(parseRejectionReason(prefixed)).toEqual({
      code: "scope_drift",
      label: "范围漂移",
      detail: "已经带前缀",
    })
    expect(parseRejectionReason("普通打回原因")).toEqual({
      code: null,
      label: null,
      detail: "普通打回原因",
    })
  })

  it("structures final review prompt into two explicit stages (spec compliance before code quality)", () => {
    const prompt = buildFinalReviewPrompt({
      taskId: "DCOS-UX-T6",
      projectId: "digital-court-os",
      title: "Two stage review check",
      description: "Verify prompt stages.",
      modifiedFiles: ["lib/final-review-prompt.ts"],
      riskLevel: "中",
      snapshotId: "SNAP-TWO-STAGE",
      diff: {
        projectId: "digital-court-os",
        baseCommit: "a".repeat(40),
        headCommit: "b".repeat(40),
        changedFiles: [{ path: "lib/final-review-prompt.ts", status: "M", safeToExpand: true }],
        diffStat: " 1 file changed, 5 insertions(+)",
        unifiedDiff: "diff --git a/lib/final-review-prompt.ts b/lib/final-review-prompt.ts\n+stage",
        truncated: false,
        warnings: [],
      },
    })

    const stage1Idx = prompt.indexOf("一阶段：范围与契约合规")
    const stage2Idx = prompt.indexOf("二阶段：代码质量与安全回归")
    expect(stage1Idx).toBeGreaterThan(-1)
    expect(stage2Idx).toBeGreaterThan(stage1Idx)
  })

  it("renders structured rejection radio taxonomy in ReviewControls only when disposition is active", () => {
    const baseItem: CourtBoardItem = {
      id: "TASK-TAXONOMY",
      threadId: "thread-taxonomy",
      projectId: "digital-court-os",
      project: "DCOS",
      type: "task",
      status: "review_pending",
      fromOfficialId: "secretariat",
      toOfficialId: "works",
      title: "Taxonomy check",
      body: "Body",
      createdAt: "2026-11-27T01:00:00.000Z",
      updatedAt: "2026-11-27T01:00:00.000Z",
      comments: [],
    }
    const baseState: PublicReviewState = {
      taskId: baseItem.id,
      snapshotId: "snapshot-taxonomy-1234567890",
      baseCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
      branch: "master",
      changedFileCount: 1,
      verification: { passed: 1, failed: 0 },
      warnings: [],
      handoffStatus: "submitted",
      latestAttempt: {
        attemptId: "attempt-1",
        attemptNumber: 1,
        status: "completed",
        startedAt: "2026-11-27T01:05:00.000Z",
        finishedAt: "2026-11-27T01:06:00.000Z",
      },
      latestVerdict: {
        schemaVersion: 1,
        snapshotId: "snapshot-taxonomy-1234567890",
        verdict: "needs-revision",
        summary: "需要补充测试。",
        evidence: [],
        risks: [],
        requiredFixes: ["补充测试"],
        suggestions: [],
      },
    }

    const activeHtml = renderToStaticMarkup(
      React.createElement(ReviewControls, { item: baseItem, reviewState: baseState, onChanged: vi.fn() }),
    )
    expect(activeHtml).toContain("<fieldset")
    expect(activeHtml).toContain("封驳 / 处置原因分类")
    expect(activeHtml).toContain("具体处置说明（必填）")
    for (const option of REJECTION_REASON_OPTIONS) {
      expect(activeHtml).toContain(option.label)
    }

    const readOnlyHtml = renderToStaticMarkup(
      React.createElement(ReviewControls, {
        item: { ...baseItem, status: "done" },
        reviewState: { ...baseState, handoffStatus: "completed" },
        onChanged: vi.fn(),
      }),
    )
    expect(readOnlyHtml).not.toContain("<fieldset")
    expect(readOnlyHtml).not.toContain("<input")
    expect(readOnlyHtml).not.toContain("<button")
  })

  it("renders two-stage goal presets in StepReviewPanel", () => {
    const html = renderToStaticMarkup(React.createElement(StepReviewPanel))
    expect(html).toContain("一阶段：范围与契约合规")
    expect(html).toContain("二阶段：质量、安全与回归")
    expect(html).toContain("合并二段式独立审查")
  })
})
