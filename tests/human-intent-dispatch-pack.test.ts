import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}))

vi.mock("@/lib/court-board-api", () => ({
  upsertCourtBoardItem: vi.fn(),
}))

import { HumanIntentLocalMvp } from "@/app/human-intent/human-intent-local-mvp"
import { parseDcosTaskContext } from "@/lib/agent-native-contract"
import {
  buildDispatchTaskId,
  buildLocalDispatchBoardItem,
  buildLocalDispatchPromptPack,
  resolveCourtBoardProject,
} from "@/lib/human-intent-dispatch-pack"
import type { Project } from "@/lib/types"

describe("human-intent local dispatch bridge (DCOS-UX-T5)", () => {
  it("maps registered projects cleanly and leaves unmapped ones undefined", () => {
    expect(resolveCourtBoardProject("douchain")).toBe("BeanLink")
    expect(resolveCourtBoardProject("digital-court-os")).toBe("DCOS")
    expect(resolveCourtBoardProject("beanlink")).toBe("BeanRecruit")
    expect(resolveCourtBoardProject("coffee-platform")).toBeUndefined()
  })

  it("builds a valid open CourtBoardItem respecting RULE-DONE-001", () => {
    const item = buildLocalDispatchBoardItem({
      taskId: buildDispatchTaskId(new Date("2026-11-27T06:00:00.000Z"), "AB12"),
      projectId: "douchain",
      projectName: "豆链 (DouChain)",
      workspacePath: "C:\\Users\\chens\\Projects\\douchain",
      intentText: "修复效期管理值班检查清单移动端的筛选按钮对齐问题",
      tier: "standard_ticket",
      allowedPaths: "src/pages/ExpiryChecklist.tsx",
      sourceRunId: "lmvp-run-123",
      nowIso: "2026-11-27T06:00:00.000Z",
    })

    expect(item.id).toBe("INTENT-20261127-060000-AB12")
    expect(item.threadId).toBe("intent-intent-20261127-060000-ab12")
    expect(item.project).toBe("BeanLink")
    expect(item.projectId).toBe("douchain")
    expect(item.status).toBe("open")
    expect(item.type).toBe("task")
    expect(item.fromOfficialId).toBe("secretariat")
    expect(item.toOfficialId).toBe("works")
    expect(item.comments).toEqual([])
    expect(item.body).toContain("标准工单")
    expect(item.body).toContain("src/pages/ExpiryChecklist.tsx")
    expect(item.body).toContain("lmvp-run-123")
    expect(item.body).toContain("review_pending")
  })

  it("omits project key for unmapped projectId and truncates long titles", () => {
    const longIntent = "A".repeat(90)
    const item = buildLocalDispatchBoardItem({
      taskId: "INTENT-CUSTOM-1",
      projectId: "coffee-platform",
      projectName: "coffee-platform",
      workspacePath: "C:\\repo\\coffee-platform",
      intentText: longIntent,
      tier: "quick_fix",
      nowIso: "2026-11-27T06:00:00.000Z",
    })

    expect("project" in item).toBe(false)
    expect(item.title.length).toBe(60)
    expect(item.title.endsWith("…")).toBe(true)
  })

  it("generates a valid stateless DCOS_TASK_CONTEXT and tier-specific WORKFLOW prompt pack", () => {
    const quick = buildLocalDispatchPromptPack({
      taskId: "INTENT-1",
      projectId: "digital-court-os",
      projectName: "Digital Court OS",
      workspacePath: "C:\\Users\\chens\\AI-Workspace\\digital-court-os",
      intentText: "优化议事厅卡片间距",
      tier: "quick_fix",
    })
    const parsedQuick = parseDcosTaskContext(quick.contextJson)
    expect(parsedQuick.ok).toBe(true)
    if (parsedQuick.ok) {
      expect(parsedQuick.context.projectId).toBe("digital-court-os")
      expect(parsedQuick.context.actor).toBe("codex")
      expect(parsedQuick.context.mode).toBe("authorized_write")
    }
    expect(quick.text).toContain("小修快道")
    expect(quick.text).toContain("先读后改")
    expect(quick.text).toContain("RULE-DONE-001")

    const standard = buildLocalDispatchPromptPack({
      projectId: "douchain",
      projectName: "豆链 (DouChain)",
      workspacePath: "C:\\Users\\chens\\Projects\\douchain",
      intentText: "新增交接班异常统计卡片",
      tier: "standard_ticket",
      allowedPaths: "src/features/shift/, tests/shift.test.ts",
    })
    expect(standard.text).toContain("标准工单")
    expect(standard.text).toContain("Plan Gate")
    expect(standard.text).toContain("src/features/shift/, tests/shift.test.ts")
  })

  it("renders semantic tier radios, dispatch buttons, and external role=status copy region in HumanIntentLocalMvp", () => {
    const projects: Project[] = [
      {
        id: "digital-court-os",
        name: "Digital Court OS",
        path: "C:\\Users\\chens\\AI-Workspace\\digital-court-os",
        type: "AI Agent OS",
        phase: "迭代",
        techStack: ["Next.js"],
        currentIssues: [],
        prohibitions: [],
        linkedAgents: ["works"],
        projectLocalPath: "C:\\Users\\chens\\AI-Workspace\\digital-court-os",
      },
    ]

    const html = renderToStaticMarkup(
      React.createElement(HumanIntentLocalMvp, {
        projects,
        preflight: { ready: false, reasonZh: "AgentDock 默认未开启" },
      }),
    )

    expect(html).toContain("本地日常派活桥接")
    expect(html).toContain("<fieldset")
    expect(html).toContain("<legend")
    expect(html).toContain("分流级别")
    expect(html).toContain("小修快道")
    expect(html).toContain("标准工单")
    expect(html).toContain("写入议事厅待领取队列")
    expect(html).toContain("复制本地派活包")
    expect(html).toContain('role="status"')
    // Ensure main intent textarea stays first and no extra textarea was added
    expect(html.match(/<textarea/g)?.length).toBe(1)
  })
})
