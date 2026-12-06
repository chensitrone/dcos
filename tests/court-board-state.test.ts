import { describe, expect, it } from "vitest"

import { hasApprovedReview, validateInitialStatus, validatePublicTransition, validateTransition } from "@/lib/court-board-state"
import type { Comment, CourtBoardStatus } from "@/lib/types"

const approvedReview: Comment = { ts: "2026-07-26T20:09:46+08:00", role: "御史台", type: "审核", body: "通过", verdict: "通过" }
const rejectedReview: Comment = { ts: "2026-07-26T20:09:46+08:00", role: "御史台", type: "审核", body: "打回", verdict: "打回" }
const plainReport: Comment = { ts: "2026-07-26T19:00:00+08:00", role: "工部", type: "汇报", body: "完工" }

describe("hasApprovedReview", () => {
  it("识别御史台审核通过评论", () => {
    expect(hasApprovedReview([plainReport, approvedReview])).toBe(true)
  })

  it("打回与非审核类评论都不算通过", () => {
    expect(hasApprovedReview([plainReport, rejectedReview])).toBe(false)
    expect(hasApprovedReview([])).toBe(false)
    expect(hasApprovedReview(undefined)).toBe(false)
  })

  it("汇报类评论即便带 verdict 也不算审核通过", () => {
    const disguised: Comment = { ...plainReport, verdict: "通过" }
    expect(hasApprovedReview([disguised])).toBe(false)
  })
})

describe("validateInitialStatus", () => {
  it.each<CourtBoardStatus>(["open", "in_progress", "blocked", "needs_human"])("允许新建为 %s", (status) => {
    expect(validateInitialStatus(status)).toBeNull()
  })

  it.each<CourtBoardStatus>(["done", "review_pending"])("拒绝新建即 %s", (status) => {
    expect(validateInitialStatus(status)).toContain("新建工单不允许初始状态")
  })
})

describe("validateTransition", () => {
  it("同状态写入（改标题等）不触发迁移校验", () => {
    expect(validateTransition("done", "done", [])).toBeNull()
  })

  it.each<[CourtBoardStatus, CourtBoardStatus]>([
    ["open", "in_progress"],
    ["open", "blocked"],
    ["open", "needs_human"],
    ["in_progress", "review_pending"],
    ["in_progress", "blocked"],
    ["in_progress", "needs_human"],
    ["blocked", "open"],
    ["blocked", "in_progress"],
    ["review_pending", "open"],
    ["review_pending", "in_progress"],
    ["review_pending", "needs_human"],
    ["done", "open"],
  ])("允许 %s → %s", (from, to) => {
    expect(validateTransition(from, to, [])).toBeNull()
  })

  it.each<[CourtBoardStatus, CourtBoardStatus]>([
    ["open", "done"],
    ["in_progress", "done"],
    ["blocked", "done"],
    ["blocked", "needs_human"],
    ["done", "in_progress"],
    ["done", "review_pending"],
    ["needs_human", "in_progress"],
  ])("拒绝 %s → %s", (from, to) => {
    expect(validateTransition(from, to, [approvedReview])).toContain("非法状态迁移")
  })

  describe("完成权分离（RULE-DONE-001）", () => {
    it("review_pending → done 缺审核通过评论时拒绝", () => {
      const error = validateTransition("review_pending", "done", [plainReport, rejectedReview])
      expect(error).toContain("审核·通过")
    })

    it("review_pending → done 有审核通过评论时放行", () => {
      expect(validateTransition("review_pending", "done", [plainReport, approvedReview])).toBeNull()
    })

    it("通用状态接口即使看到旧通过评论也不能收单", () => {
      expect(validatePublicTransition("review_pending", "done", [approvedReview])).toContain("服务端终审编排")
    })

    it("needs_human → done 是中书令朱批快道，不要求审核评论", () => {
      expect(validateTransition("needs_human", "done", [])).toBeNull()
    })

    it("in_progress 不能绕过审核直达 done，即便已有审核通过评论", () => {
      expect(validateTransition("in_progress", "done", [approvedReview])).toContain("非法状态迁移")
    })
  })
})
