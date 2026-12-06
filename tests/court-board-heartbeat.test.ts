import { describe, expect, it } from "vitest"

import {
  HEARTBEAT_ROLE,
  buildHeartbeatSuggestion,
  calculateCourtBoardDraft,
  calculateCourtBoardHeartbeat,
  hasHeartbeatSuggestionOn,
  toIsoSecondsBeijing,
} from "@/lib/court-board"
import type { Comment, CourtBoardItem, CourtBoardStatus } from "@/lib/types"

const FIXED_NOW = new Date("2026-07-27T01:00:00+08:00")

function makeItem(id: string, status: CourtBoardStatus, overrides: Partial<CourtBoardItem> = {}): CourtBoardItem {
  return {
    id,
    threadId: `THREAD-${id}`,
    fromOfficialId: "secretariat",
    toOfficialId: "works",
    type: "task",
    projectId: "digital-court-os",
    status,
    title: `工单 ${id}`,
    body: "正文",
    createdAt: "2026-07-01T10:00:00+08:00",
    updatedAt: "2026-07-01T10:00:00+08:00",
    ...overrides,
  }
}

describe("calculateCourtBoardHeartbeat", () => {
  it("未结统计排除 done，并按状态分类计数", () => {
    const heartbeat = calculateCourtBoardHeartbeat(
      [
        makeItem("A", "open"),
        makeItem("B", "in_progress"),
        makeItem("C", "review_pending"),
        makeItem("D", "blocked"),
        makeItem("E", "needs_human"),
        makeItem("F", "done"),
      ],
      FIXED_NOW,
    )

    expect(heartbeat.summary).toContain("5 条未结工单")
    expect(heartbeat.summary).toContain("1 条待领取")
    expect(heartbeat.summary).toContain("1 条待审核")
    expect(heartbeat.summary).toContain("1 条阻塞")
    expect(heartbeat.summary).toContain("1 条待朱批")
    expect(heartbeat.mode).toBe("dry-run")
  })

  it("needs_human 权重最高，决定焦点线程", () => {
    const heartbeat = calculateCourtBoardHeartbeat(
      [makeItem("A", "open"), makeItem("B", "needs_human"), makeItem("C", "review_pending")],
      FIXED_NOW,
    )
    expect(heartbeat.focusThreadId).toBe("THREAD-B")
    expect(heartbeat.humanApprovals.map((item) => item.id)).toEqual(["B"])
  })

  it("review_pending 权重高于 open，产出御史台催审 action", () => {
    const heartbeat = calculateCourtBoardHeartbeat(
      [makeItem("A", "open"), makeItem("C", "review_pending")],
      FIXED_NOW,
    )
    expect(heartbeat.focusThreadId).toBe("THREAD-C")

    const reviewAction = heartbeat.actions.find((action) => action.linkedBoardItemIds.includes("C"))
    expect(reviewAction?.targetOfficialId).toBe("censorate")
    expect(reviewAction?.title).toContain("御史台审查")
  })

  it("全部 done 时无焦点线程且无待朱批", () => {
    const heartbeat = calculateCourtBoardHeartbeat([makeItem("F", "done")], FIXED_NOW)
    expect(heartbeat.focusThreadId).toBeNull()
    expect(heartbeat.humanApprovals).toEqual([])
    expect(heartbeat.summary).toContain("0 条未结工单")
  })

  it("action 数量上限为 6", () => {
    const items = Array.from({ length: 10 }, (_, i) => makeItem(`ITEM-${i}`, "open"))
    expect(calculateCourtBoardHeartbeat(items, FIXED_NOW).actions).toHaveLength(6)
  })
})

describe("calculateCourtBoardDraft", () => {
  it("起居注区分未结与已交付，并带安全约束", () => {
    const items = [makeItem("A", "review_pending"), makeItem("F", "done")]
    const heartbeat = calculateCourtBoardHeartbeat(items, FIXED_NOW)
    const draft = calculateCourtBoardDraft(items, heartbeat, FIXED_NOW)

    expect(draft.chronicleMarkdown).toContain("## 未结工单")
    expect(draft.chronicleMarkdown).toContain("[review_pending] 工单 A")
    expect(draft.chronicleMarkdown).toContain("[done] 工单 F")
    expect(draft.chronicleMarkdown).toContain("不自动修改 court_board.json")
    expect(draft.combinedMarkdown).toContain(draft.decisionMarkdown)
  })

  it("无待朱批时决策草稿给出明确空态", () => {
    const items = [makeItem("A", "open")]
    const heartbeat = calculateCourtBoardHeartbeat(items, FIXED_NOW)
    const draft = calculateCourtBoardDraft(items, heartbeat, FIXED_NOW)
    expect(draft.decisionMarkdown).toContain("本轮无待朱批事项")
  })

  it("待朱批工单进入决策候选并标注证据", () => {
    const items = [makeItem("E", "needs_human", { nextAction: "请中书令裁决" })]
    const heartbeat = calculateCourtBoardHeartbeat(items, FIXED_NOW)
    const draft = calculateCourtBoardDraft(items, heartbeat, FIXED_NOW)

    expect(draft.decisionMarkdown).toContain("DECISION-CANDIDATE-001")
    expect(draft.decisionMarkdown).toContain("请中书令裁决")
    expect(draft.decisionMarkdown).toContain("工单状态为 needs_human")
  })
})

describe("toIsoSecondsBeijing", () => {
  it("输出秒级精度 + +08:00 后缀", () => {
    expect(toIsoSecondsBeijing(new Date("2026-07-27T01:00:00+08:00"))).toBe("2026-07-27T01:00:00+08:00")
  })

  it("UTC 晚间正确换算为北京次日（跨日）", () => {
    expect(toIsoSecondsBeijing(new Date("2026-07-26T20:30:05Z"))).toBe("2026-07-27T04:30:05+08:00")
  })
})

describe("buildHeartbeatSuggestion", () => {
  it("有 action 时包含固定头、summary、逐条优先级与免驱动声明", () => {
    const heartbeat = calculateCourtBoardHeartbeat([makeItem("C", "review_pending")], FIXED_NOW)
    const body = buildHeartbeatSuggestion(heartbeat)

    expect(body).toContain("[宰相心跳 dry-run 定时巡检]")
    expect(body).toContain(heartbeat.summary)
    expect(heartbeat.actions.length).toBeGreaterThan(0)
    expect(body).toContain(`- [${heartbeat.actions[0].priority}] ${heartbeat.actions[0].title}`)
    expect(body).toContain("只作建议、不改状态、不唤醒任何真实 Agent")
  })

  it("无 action 时输出空态行", () => {
    const heartbeat = calculateCourtBoardHeartbeat([], FIXED_NOW)
    expect(buildHeartbeatSuggestion(heartbeat)).toContain("- 本轮无可执行建议。")
  })
})

describe("hasHeartbeatSuggestionOn", () => {
  const DAY = "2026-07-27"
  const heartbeatComment: Comment = {
    ts: "2026-07-27T08:30:00+08:00",
    role: HEARTBEAT_ROLE,
    type: "建议",
    body: "巡检建议",
  }

  it("同日已有心跳建议 → true", () => {
    expect(hasHeartbeatSuggestionOn([heartbeatComment], DAY)).toBe(true)
  })

  it("仅有他日心跳建议 → false", () => {
    expect(hasHeartbeatSuggestionOn([{ ...heartbeatComment, ts: "2026-07-26T08:30:00+08:00" }], DAY)).toBe(false)
  })

  it("同日同角色但非建议类型 → false", () => {
    expect(hasHeartbeatSuggestionOn([{ ...heartbeatComment, type: "汇报" }], DAY)).toBe(false)
  })

  it("同日建议但角色不是心跳 → false", () => {
    expect(hasHeartbeatSuggestionOn([{ ...heartbeatComment, role: "御史台" }], DAY)).toBe(false)
  })

  it("comments 为 undefined → false", () => {
    expect(hasHeartbeatSuggestionOn(undefined, DAY)).toBe(false)
  })
})
