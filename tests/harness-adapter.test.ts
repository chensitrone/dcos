import { describe, expect, it } from "vitest"

import { validatePublicTransition, validateTransition } from "@/lib/court-board-state"
import {
  executeHarnessDispatch,
  MockHarnessAdapter,
  prepareHarnessDispatch,
} from "@/lib/harness/adapter"
import { planHarnessResultIngestion, planHarnessStatus } from "@/lib/harness/result-policy"
import {
  HARNESS_EXECUTION_STATUSES,
  type HarnessExecutionRequest,
  type HarnessExecutionResult,
} from "@/lib/harness/types"
import type { Comment } from "@/lib/types"

const executionId = "HARNESS-EXEC-20260814-001"
const taskId = "DCOS-HARNESS-PILOT-1"
const projectId = "digital-court-os"
const issuedAt = "2026-08-14T14:05:31+08:00"
const receivedAt = "2026-08-14T14:06:00+08:00"

function makeRequest(overrides: Partial<HarnessExecutionRequest> = {}): HarnessExecutionRequest {
  return {
    dcosTaskId: taskId,
    projectId,
    instruction: "运行受控 Harness Pilot。",
    workspace: ".",
    ...overrides,
  }
}

function makeDispatch(request = makeRequest()) {
  return prepareHarnessDispatch(request, {
    projectRoot: process.cwd(),
    executionId,
    now: issuedAt,
  })
}

function makeResult(overrides: Partial<HarnessExecutionResult> = {}): HarnessExecutionResult {
  return {
    executionId,
    status: "succeeded",
    reportedTaskId: taskId,
    output: "执行完成，等待 DCOS 审核。",
    ...overrides,
  }
}

describe("DeepSeek Harness controlled runtime pilot", () => {
  it("Harness succeeded 只能请求 review_pending，不能请求 done", async () => {
    const dispatch = makeDispatch()
    const adapter = new MockHarnessAdapter((request) => makeResult({
      executionId: request.externalExecutionId,
      evidence: [{ type: "test", summary: "Vitest passed" }],
    }))

    const result = await executeHarnessDispatch(adapter, dispatch)
    const plan = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: taskId,
      result,
      currentCourtBoardStatus: "in_progress",
      processedExecutionIds: new Set(),
      receivedAt,
    })

    expect(plan).toMatchObject({
      accepted: true,
      reused: false,
      requestedCourtBoardStatus: "review_pending",
      processedExecutionId: executionId,
    })
    expect(plan.requestedCourtBoardStatus).not.toBe("done")
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]).toMatchObject({
      externalExecutionId: executionId,
      dcosTaskId: taskId,
      projectId,
    })
  })

  it("Harness failed 保留错误和 evidence，并请求 blocked", () => {
    const dispatch = makeDispatch()
    const result = makeResult({
      status: "failed",
      output: undefined,
      error: { code: "TEST_FAILED", message: "unit test failed" },
      evidence: [{ type: "test", summary: "1 test failed", metadata: { exitCode: 1 } }],
    })

    const plan = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: taskId,
      result,
      currentCourtBoardStatus: "in_progress",
      processedExecutionIds: new Set(),
      receivedAt,
    })

    expect(plan.requestedCourtBoardStatus).toBe("blocked")
    expect(plan.auditRecord?.error).toEqual({ code: "TEST_FAILED", message: "unit test failed" })
    expect(plan.evidence.map((evidence) => evidence.type)).toEqual(["test", "log"])
    expect(plan.evidence.map((evidence) => evidence.taskId)).toEqual([taskId, taskId])
  })

  it("相同 executionId 重复回调不生成重复副作用", () => {
    const dispatch = makeDispatch()
    const first = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: taskId,
      result: makeResult(),
      currentCourtBoardStatus: "in_progress",
      processedExecutionIds: new Set(),
      receivedAt,
    })
    const replay = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: taskId,
      result: makeResult(),
      currentCourtBoardStatus: "review_pending",
      processedExecutionIds: new Set([first.processedExecutionId!]),
      receivedAt,
    })

    expect(replay).toEqual({
      accepted: true,
      reused: true,
      reason: "相同 executionId 已处理；本次不生成状态、evidence 或审计副作用。",
      requestedCourtBoardStatus: null,
      evidence: [],
      auditRecord: null,
      processedExecutionId: null,
    })
  })

  it("错误 callback taskId 或 Harness 自报 taskId 都不能污染其他 Task", () => {
    const dispatch = makeDispatch()
    const wrongCallback = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: "OTHER-TASK",
      result: makeResult(),
      currentCourtBoardStatus: "in_progress",
      processedExecutionIds: new Set(),
      receivedAt,
    })
    const wrongReportedTask = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: taskId,
      result: makeResult({ reportedTaskId: "OTHER-TASK" }),
      currentCourtBoardStatus: "in_progress",
      processedExecutionIds: new Set(),
      receivedAt,
    })

    for (const plan of [wrongCallback, wrongReportedTask]) {
      expect(plan).toMatchObject({
        accepted: false,
        requestedCourtBoardStatus: null,
        evidence: [],
        auditRecord: null,
      })
    }
  })

  it("Harness success 后仍须经过现有 review/verdict，通用完成操作无权收单", () => {
    const dispatch = makeDispatch()
    const plan = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: taskId,
      result: makeResult(),
      currentCourtBoardStatus: "in_progress",
      processedExecutionIds: new Set(),
      receivedAt,
    })
    const approvedReview: Comment = {
      ts: receivedAt,
      role: "御史台",
      type: "审核",
      body: "通过",
      verdict: "通过",
    }

    expect(plan.requestedCourtBoardStatus).toBe("review_pending")
    expect(validatePublicTransition("review_pending", "done", [approvedReview])).toContain("服务端终审编排")
    expect(validateTransition("review_pending", "done", [])).toContain("审核·通过")
    expect(validateTransition("review_pending", "done", [approvedReview])).toBeNull()
  })

  it("规范化 test/command/file/tool evidence，且不复制 raw payload", () => {
    const dispatch = makeDispatch()
    const plan = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: taskId,
      result: makeResult({
        evidence: [
          { type: "test", summary: "390 tests passed" },
          { type: "command", summary: "npm run typecheck exited 0" },
          { type: "file", summary: "updated adapter", uri: "lib/harness/adapter.ts" },
        ],
        toolCalls: [{ kind: "mcp", name: "mcp__github__search", status: "succeeded" }],
        rawReference: "harness://sessions/exec-001",
        raw: { secret: "must-not-enter-dcos-audit" },
      }),
      currentCourtBoardStatus: "in_progress",
      processedExecutionIds: new Set(),
      receivedAt,
    })

    expect(plan.evidence.map((evidence) => evidence.type)).toEqual([
      "test",
      "command",
      "file",
      "tool",
      "message",
    ])
    expect(plan.evidence.every((evidence) => (
      evidence.executionId === executionId
      && evidence.source === "deepseek-harness"
      && evidence.taskId === taskId
      && evidence.timestamp === receivedAt
    ))).toBe(true)
    expect(plan.auditRecord?.rawReference).toBe("harness://sessions/exec-001")
    expect(JSON.stringify(plan.auditRecord)).not.toContain("must-not-enter-dcos-audit")
  })

  it("集中状态映射永远不把 Harness 状态映射成 done", () => {
    const statuses = HARNESS_EXECUTION_STATUSES.map((status) => planHarnessStatus(status))
    expect(statuses.map((plan) => plan.requestedCourtBoardStatus)).toEqual([
      "open",
      "in_progress",
      "review_pending",
      "blocked",
      "blocked",
    ])
    expect(statuses.some((plan) => plan.requestedCourtBoardStatus === "done")).toBe(false)
  })

  it("workspace 越界与跨项目 capability 在调用 adapter 前 fail-closed", () => {
    expect(() => makeDispatch(makeRequest({ workspace: ".." }))).toThrow("超出 DCOS 授权")
    expect(() => makeDispatch(makeRequest({
      capabilities: [{
        provider: "deepseek-harness",
        kind: "tool",
        name: "foreign-tool",
        projectId: "other-project",
      }],
    }))).toThrow("不属于项目")
  })

  it("拒绝非法 runtime status 与错误 executionId", async () => {
    const dispatch = makeDispatch()
    const invalidStatusAdapter = new MockHarnessAdapter({
      executionId,
      status: "done",
    } as never)
    const wrongExecutionAdapter = new MockHarnessAdapter(makeResult({ executionId: "OTHER-EXEC" }))

    await expect(executeHarnessDispatch(invalidStatusAdapter, dispatch)).rejects.toThrow("status 非法")
    await expect(executeHarnessDispatch(wrongExecutionAdapter, dispatch)).rejects.toThrow("execution mapping")
  })
})
