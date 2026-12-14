import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { parseDcosTaskContext } from "@/lib/agent-native-contract"
import { buildDispatchPackPrompt } from "@/lib/collab-board"
import { buildThinContextIndex, extractSummaryExcerpt, formatThinContextIndexMarkdown } from "@/lib/context-index"
import { buildLocalDispatchPromptPack } from "@/lib/human-intent-dispatch-pack"
import type { ReworkMeterReading } from "@/lib/review/rework-meter"

describe("Thin Context file-indexed dispatch", () => {
  it("builds a compact file index with truncated summary excerpt", () => {
    const longBody = `${"A".repeat(220)}\n第二行完整背景历史`
    expect(extractSummaryExcerpt(longBody)?.length).toBe(160)

    const index = buildThinContextIndex({
      taskId: "TASK-THIN-1",
      projectId: "digital-court-os",
      allowedPaths: ["lib/context-index.ts", "tests/thin-context-index.test.ts"],
      commentsCount: 7,
      body: longBody,
    })
    expect(index).toMatchObject({
      schemaVersion: 1,
      taskId: "TASK-THIN-1",
      projectId: "digital-court-os",
      boardFile: "data/court_board.json",
      taskLocator: "data/court_board.json#id=TASK-THIN-1",
      rulesFiles: ["AGENTS.md", "docs/contracts/task-context.md"],
      memoryInboxDir: "memory/inbox",
      commentsCount: 7,
    })

    const meter: ReworkMeterReading = {
      round: 1,
      maxReviewRounds: 3,
      remainingRounds: 2,
      exhausted: false,
      elapsedMs: 90_000,
      blockingFindingsCount: 1,
      totalFindingsCount: 2,
    }
    const md = formatThinContextIndexMarkdown(index, meter)
    expect(md).toContain("data/court_board.json#id=TASK-THIN-1")
    expect(md).toContain("AGENTS.md")
    expect(md).toContain("[Meter] round=1/3")
  })

  it("emits compact Thin Dispatch prompt while keeping valid 4-field DCOS_TASK_CONTEXT and hard gates", () => {
    const thin = buildLocalDispatchPromptPack({
      taskId: "TASK-THIN-2",
      projectId: "digital-court-os",
      projectName: "DCOS",
      workspacePath: "/workspace/dcos",
      intentText: "实现 Thin Context 文件化索引",
      tier: "standard_ticket",
      allowedPaths: "lib/context-index.ts, lib/mcp-bridge/bridge.ts",
      harnessMode: "thin",
      meter: {
        round: 0,
        maxReviewRounds: 3,
        remainingRounds: 3,
        exhausted: false,
        elapsedMs: 0,
        blockingFindingsCount: 0,
        totalFindingsCount: 0,
      },
    })
    const parsed = parseDcosTaskContext(thin.contextJson)
    expect(parsed.ok).toBe(true)
    expect(thin.text).toContain("Thin Context")
    expect(thin.text).toContain("data/court_board.json#id=TASK-THIN-2")
    expect(thin.text).toContain("[Meter] round=0/3")
    expect(thin.text).toContain("RULE-WRITE-001")
    expect(thin.text).toContain("RULE-DONE-001")
    expect(thin.text).not.toContain("Plan Gate")
  })

  it("supports thin mode in collab board buildDispatchPackPrompt without dumping full body", () => {
    const longBody = "第一行核心目标\n" + "冗长历史说明\n".repeat(40)
    const prompt = buildDispatchPackPrompt(
      {
        id: "TASK-THIN-3",
        projectId: "digital-court-os",
        title: "Thin Board Dispatch",
        body: longBody,
        comments: [
          { ts: "2026-12-14T10:00:00+08:00", role: "工部", type: "汇报", body: "old 1" },
          { ts: "2026-12-14T10:05:00+08:00", role: "御史台", type: "审核", verdict: "打回", body: "old 2" },
        ],
      },
      { harnessMode: "thin" },
    )
    expect(prompt).toContain("harnessMode: thin")
    expect(prompt).toContain("data/court_board.json#id=TASK-THIN-3")
    expect(prompt).toContain("历史评论 2 条")
    expect(prompt).not.toContain("冗长历史说明")
  })
})
