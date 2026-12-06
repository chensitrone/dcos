import { existsSync, promises as fs } from "node:fs"
import { join } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }))

import { handlePost, handleGet } from "@/app/api/human-intent-local-mvp/route"
import { handleRunGet } from "@/app/api/human-intent-local-mvp/[runId]/route"
import { handleDecisionPost } from "@/app/api/human-intent-local-mvp/[runId]/decision/route"
import { HumanIntentLocalMvp } from "@/app/human-intent/human-intent-local-mvp"
import type { CourtBoardStore } from "@/lib/court-board-store"
import {
  AgentDockAdapter,
  createLocalMvpStore,
  LocalMvpOrchestrator,
  LocalMvpStore,
  MockAgentDockTransport,
  presentLocalMvpRun,
} from "@/lib/human-intent-local-mvp"
import type { Comment, CourtBoardItem, CourtBoardStatus, Project } from "@/lib/types"
import { NextRequest } from "next/server"
import projectsData from "@/data/projects.json"

describe("Human Intent Local MVP - End-to-End API Route Handlers & UI Component Flow", () => {
  let testDir: string
  let store: LocalMvpStore
  let mockTransport: MockAgentDockTransport
  let adapter: AgentDockAdapter
  let boardItems: CourtBoardItem[]
  let mockCourtBoardStore: CourtBoardStore
  let orchestrator: LocalMvpOrchestrator

  beforeEach(() => {
    testDir = join(process.cwd(), ".data", `test_lmvp_e2e_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
    store = createLocalMvpStore({ stateDir: testDir })
    mockTransport = new MockAgentDockTransport()
    adapter = new AgentDockAdapter(mockTransport)
    boardItems = []

    mockCourtBoardStore = {
      read: async () => [...boardItems],
      update: async <T>(mutate: (items: CourtBoardItem[]) => { next?: CourtBoardItem[]; result: T }) => {
        const res = mutate(boardItems)
        if (res.next) boardItems = res.next
        return res.result
      },
      appendReviewVerdictAndTransition: async ({
        taskId,
        comment,
        nextStatus,
      }: {
        taskId: string
        comment: Comment
        nextStatus: CourtBoardStatus
      }) => {
        const idx = boardItems.findIndex((i) => i.id === taskId)
        if (idx >= 0) {
          boardItems[idx] = {
            ...boardItems[idx],
            status: nextStatus,
            comments: [...(boardItems[idx].comments ?? []), comment],
          }
          return { item: boardItems[idx], items: boardItems, reused: false }
        }
        throw new Error("Task not found on Court Board")
      },
    }

    orchestrator = new LocalMvpOrchestrator({
      store,
      adapter,
      courtBoard: mockCourtBoardStore,
      verdictsDir: join(testDir, "verdicts"),
    })
  })

  afterEach(async () => {
    if (existsSync(testDir)) {
      await fs.rm(testDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("completes full Route Handler sequence: create_draft -> start_run -> GET detail -> valid approve", async () => {
    const routeDeps = {
      orchestrator,
      checkAuth: () => null,
      resolveActor: (req: NextRequest) => req.headers.get("x-dcos-operator") ?? "authenticated_operator",
    }

    // 1. POST create_draft via NextRequest
    const createReq = new NextRequest("http://localhost:3000/api/human-intent-local-mvp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-dcos-operator": "court_censor_operator",
      },
      body: JSON.stringify({
        action: "create_draft",
        humanText: "为本地工单创建审计探针",
        projectId: "digital-court-os",
      }),
    })

    const createRes = await handlePost(createReq, routeDeps)
    expect(createRes.status).toBe(200)
    const createJson = await createRes.json()
    expect(createJson.ok).toBe(true)
    expect(createJson.run.state).toBe("ready")
    const runId = createJson.run.runId
    expect(runId).toMatch(/^lmvp-/)

    // 2. GET /api/human-intent-local-mvp list
    const listReq = new NextRequest("http://localhost:3000/api/human-intent-local-mvp")
    const listRes = await handleGet(listReq, routeDeps)
    expect(listRes.status).toBe(200)
    const listJson = await listRes.json()
    expect(listJson.ok).toBe(true)
    expect(listJson.runs.some((r: { runId: string }) => r.runId === runId)).toBe(true)

    // 3. POST start_run via NextRequest
    const startReq = new NextRequest("http://localhost:3000/api/human-intent-local-mvp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-dcos-operator": "court_censor_operator",
      },
      body: JSON.stringify({
        action: "start_run",
        runId,
      }),
    })

    const startRes = await handlePost(startReq, routeDeps)
    expect(startRes.status).toBe(200)
    const startJson = await startRes.json()
    expect(startJson.ok).toBe(true)
    expect(startJson.run.state).toBe("human_decision_pending")
    expect(startJson.presentation.reviewReport.verdict).toBe("PASS")

    // 4. GET /api/human-intent-local-mvp/[runId] detail
    const detailReq = new NextRequest(`http://localhost:3000/api/human-intent-local-mvp/${runId}`)
    const detailRes = await handleRunGet(detailReq, Promise.resolve({ runId }), routeDeps)
    expect(detailRes.status).toBe(200)
    const detailJson = await detailRes.json()
    expect(detailJson.ok).toBe(true)
    expect(detailJson.run.runId).toBe(runId)

    // 5. POST decision with mismatched digest -> 409 Conflict
    const badDecisionReq = new NextRequest(`http://localhost:3000/api/human-intent-local-mvp/${runId}/decision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        decision: "approve",
        boundProposalDigest: "stale-digest",
        boundExecutorEvidenceDigest: startJson.run.executorEvidence.evidenceDigest,
        boundReviewerEvidenceDigest: startJson.run.reviewerEvidence.evidenceDigest,
      }),
    })
    const badRes = await handleDecisionPost(badDecisionReq, Promise.resolve({ runId }), routeDeps)
    expect(badRes.status).toBe(409)

    // 6. POST decision with valid exact bound digests -> 200 Approved
    const goodDecisionReq = new NextRequest(`http://localhost:3000/api/human-intent-local-mvp/${runId}/decision`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-dcos-operator": "censor_officer_1",
      },
      body: JSON.stringify({
        decision: "approve",
        boundProposalDigest: startJson.run.proposalDigest,
        boundExecutorEvidenceDigest: startJson.run.executorEvidence.evidenceDigest,
        boundReviewerEvidenceDigest: startJson.run.reviewerEvidence.evidenceDigest,
        operatorNote: "端到端接口校验通过",
      }),
    })
    const goodRes = await handleDecisionPost(goodDecisionReq, Promise.resolve({ runId }), routeDeps)
    expect(goodRes.status).toBe(200)
    const goodJson = await goodRes.json()
    expect(goodJson.ok).toBe(true)
    expect(goodJson.run.state).toBe("human_approved")
    expect(goodJson.run.humanDecision.actor).toBe("censor_officer_1")

    // Assert Court Board item reached "done" status
    const finalBoardItem = boardItems.find((b) => b.id === goodJson.run.boardItemId)
    expect(finalBoardItem?.status).toBe("done")
  })

  it("renders UI component and verifies single-operator zero-copy-paste presentation flow", async () => {
    // 1. Create and present a completed draft run
    const draft = await orchestrator.createDraft({
      humanText: "在本地工单系统中支持中文意图解析",
      projectId: "digital-court-os",
    })
    const run = await orchestrator.startRun({ runId: draft.runId })
    const presentation = presentLocalMvpRun(run)

    // 2. Render React client component to static markup
    const html = renderToStaticMarkup(
      React.createElement(HumanIntentLocalMvp, {
        projects: (projectsData as unknown as Project[]),
        initialRun: run,
        initialPresentation: presentation,
      }),
    )

    // Verify key single-operator UI elements exist in DOM without clipboard copy/paste instructions
    expect(html).toContain("在本地工单系统中支持中文意图解析")
    expect(html).toContain("自然语言意图输入")
    expect(html).toContain("暂不可办理")
    expect(html).toContain("重新检查")
    expect(html).toContain("LOCAL MVP / 单机实验 / 非生产授权")
    expect(html).toContain("独立审查代理会话")
    expect(html).toContain("建议通过 (PASS)")
    expect(html).toContain("通过 (Approve)")
    expect(html).toContain("打回 (Reject)")
    expect(html).toContain("依据 RULE-REVIEW-004")

    // Zero copy-paste verification: No instructions telling operator to copy/paste tokens or code
    expect(html).not.toContain("请手动复制")
    expect(html).not.toContain("请将上述内容粘贴到")
  })
})
