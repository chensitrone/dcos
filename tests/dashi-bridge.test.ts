import { describe, expect, it } from "vitest"

import {
  DASHI_TASK_STATUSES,
  isDashiTaskStatus,
  mirrorDcosStatusToDashi,
  planDashiInboundStatus,
  type DashiTaskStatus,
} from "@/lib/dashi-bridge"

describe("dashi status contract", () => {
  it.each(DASHI_TASK_STATUSES)("识别 dashi 状态 %s", (status) => {
    expect(isDashiTaskStatus(status)).toBe(true)
  })

  it.each(["已完成", "review_pending", "unknown", null, 1])("拒绝非 dashi 状态 %s", (status) => {
    expect(isDashiTaskStatus(status)).toBe(false)
  })

  it.each<[
    DashiTaskStatus,
    ReturnType<typeof planDashiInboundStatus>["requestedTaskStatus"],
    ReturnType<typeof planDashiInboundStatus>["requestedCourtBoardStatus"],
  ]>([
    ["backlog", "待分配", null],
    ["todo", "待执行", "open"],
    ["in_progress", "执行中", "in_progress"],
    ["in_review", "待审核", "review_pending"],
    ["blocked", null, "blocked"],
  ])("把 %s 解释为 DCOS 状态请求", (status, taskStatus, courtBoardStatus) => {
    expect(planDashiInboundStatus(status)).toMatchObject({
      accepted: true,
      requestedTaskStatus: taskStatus,
      requestedCourtBoardStatus: courtBoardStatus,
    })
  })

  describe("完成权分离", () => {
    it.each<DashiTaskStatus>(["done", "canceled"])("拒绝外部 %s 驱动 DCOS 终态", (status) => {
      expect(planDashiInboundStatus(status)).toMatchObject({
        accepted: false,
        requestedTaskStatus: null,
        requestedCourtBoardStatus: null,
      })
    })

    it("只在 DCOS 已完成时向 dashi 镜像 done", () => {
      expect(mirrorDcosStatusToDashi("已完成")).toBe("done")
      expect(mirrorDcosStatusToDashi("执行中", "done")).toBe("done")
      expect(mirrorDcosStatusToDashi("已完成", "review_pending")).toBe("in_review")
    })
  })

  it("议事厅阻塞优先于任务执行状态", () => {
    expect(mirrorDcosStatusToDashi("执行中", "blocked")).toBe("blocked")
  })

  it.each(["已驳回", "已归档"] as const)("不猜测 %s 的外部语义", (status) => {
    expect(mirrorDcosStatusToDashi(status)).toBeNull()
  })
})
