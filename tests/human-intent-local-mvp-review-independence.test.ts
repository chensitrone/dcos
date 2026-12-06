import { existsSync, promises as fs } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import type { CourtBoardStore } from "@/lib/court-board-store"
import {
  AgentDockAdapter,
  canonicalJsonStringify,
  computeExecutorEvidenceDigest,
  createLocalMvpStore,
  deepCloneAndFreeze,
  LocalMvpOrchestrator,
  LocalMvpStore,
  MockAgentDockTransport,
} from "@/lib/human-intent-local-mvp"
import type { Comment, CourtBoardItem, CourtBoardStatus } from "@/lib/types"

describe("Human Intent Local MVP - Reviewer Independence & Governed Finalization", () => {
  let testDir: string
  let store: LocalMvpStore
  let mockTransport: MockAgentDockTransport
  let adapter: AgentDockAdapter
  let boardItems: CourtBoardItem[]
  let mockCourtBoardStore: CourtBoardStore
  let orchestrator: LocalMvpOrchestrator

  beforeEach(() => {
    testDir = join(process.cwd(), ".data", `test_lmvp_review_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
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

  it("strictly ensures executor session ID differs from reviewer session ID", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "添加只读工具函数",
      projectId: "digital-court-os",
    })

    const run = await orchestrator.startRun({ runId: draft.runId })
    expect(run.executorSessionId).toBeDefined()
    expect(run.reviewerSessionId).toBeDefined()
    expect(run.executorSessionId).not.toEqual(run.reviewerSessionId)
    expect(run.executorSessionId).toMatch(/^ad-exec-/)
    expect(run.reviewerSessionId).toMatch(/^ad-rev-/)
  })

  it("reviewer PASS verdict does NOT automatically settle or complete the run", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "添加辅助计算模块",
      projectId: "digital-court-os",
    })

    const run = await orchestrator.startRun({ runId: draft.runId })
    expect(run.reviewerEvidence?.verdict).toBe("PASS")
    // Reviewer PASS must only move to human_decision_pending, NEVER to human_approved or done
    expect(run.state).toBe("human_decision_pending")
    expect(run.humanDecision).toBeUndefined()
    expect(run.reviewVerdictId).toBeDefined()
  })

  it("verifies governed finalization ordering: Court Board failure prevents local state update", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试受控决议失败阻断",
      projectId: "digital-court-os",
    })

    const run = await orchestrator.startRun({ runId: draft.runId })

    // Simulate Court Board transition failure
    mockCourtBoardStore.appendReviewVerdictAndTransition = async () => {
      throw new Error("Court Board 存储不可用（模拟写入故障）")
    }

    await expect(
      orchestrator.submitHumanDecision({
        runId: run.runId,
        decision: "approve",
        boundProposalDigest: run.proposalDigest,
        boundExecutorEvidenceDigest: run.executorEvidence!.evidenceDigest,
        boundReviewerEvidenceDigest: run.reviewerEvidence!.evidenceDigest,
      }),
    ).rejects.toThrow("Court Board 存储不可用")

    // The run in LocalMvpStore must remain human_decision_pending and NOT be marked approved
    const afterFailed = await store.getRun(run.runId)
    expect(afterFailed?.state).toBe("human_decision_pending")
    expect(afterFailed?.humanDecision).toBeUndefined()
  })

  it("verifies domain-separated canonical serialization and normalization", () => {
    // Normalization test: CRLF vs LF, NFC normalization
    const str1 = "hello\r\nworld"
    const str2 = "hello\nworld"
    expect(canonicalJsonStringify(str1)).toBe(canonicalJsonStringify(str2))

    const execEvidence = {
      schemaVersion: 1 as const,
      sessionId: "ad-exec-123456",
      workspaceRoot: "C:/project",
      changedFiles: ["b.ts", "a.ts"],
      diffStat: "2 files changed",
      unifiedDiff: "--- diff",
      exitCode: 0,
      outputSummary: "ok",
      frozenAt: "2026-09-03T12:00:00.000Z",
    }

    const digest1 = computeExecutorEvidenceDigest(execEvidence)
    // Order of changedFiles is normalized by sorting
    const execEvidenceReordered = {
      ...execEvidence,
      changedFiles: ["a.ts", "b.ts"],
    }
    const digest2 = computeExecutorEvidenceDigest(execEvidenceReordered)
    expect(digest1).toBe(digest2)

    // Altering exitCode alters digest
    const digest3 = computeExecutorEvidenceDigest({ ...execEvidence, exitCode: 1 })
    expect(digest1).not.toBe(digest3)
  })

  it("enforces deep freeze immutability on digest-bound state", () => {
    const data = {
      title: "test",
      nested: { count: 1, list: ["a", "b"] },
    }
    const frozen = deepCloneAndFreeze(data)
    expect(Object.isFrozen(frozen)).toBe(true)
    expect(Object.isFrozen(frozen.nested)).toBe(true)
    expect(Object.isFrozen(frozen.nested.list)).toBe(true)

    expect(() => {
      // @ts-expect-error test mutation rejection
      frozen.title = "modified"
    }).toThrow()
  })

  it("strictly rejects decisions with stale or mismatched evidence digests", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "添加安全边界拦截器",
      projectId: "digital-court-os",
    })

    const run = await orchestrator.startRun({ runId: draft.runId })

    // 1. Stale proposalDigest
    await expect(
      orchestrator.submitHumanDecision({
        runId: run.runId,
        decision: "approve",
        boundProposalDigest: "stale-tampered-proposal-digest-123456",
        boundExecutorEvidenceDigest: run.executorEvidence!.evidenceDigest,
        boundReviewerEvidenceDigest: run.reviewerEvidence!.evidenceDigest,
      }),
    ).rejects.toThrow("人工决议绑定的提案指纹与当前工单不一致")

    // 2. Stale executorEvidenceDigest
    await expect(
      orchestrator.submitHumanDecision({
        runId: run.runId,
        decision: "approve",
        boundProposalDigest: run.proposalDigest,
        boundExecutorEvidenceDigest: "stale-executor-evidence-digest-123456",
        boundReviewerEvidenceDigest: run.reviewerEvidence!.evidenceDigest,
      }),
    ).rejects.toThrow("人工决议绑定的执行证据指纹与当前工单不一致")

    // 3. Stale reviewerEvidenceDigest
    await expect(
      orchestrator.submitHumanDecision({
        runId: run.runId,
        decision: "approve",
        boundProposalDigest: run.proposalDigest,
        boundExecutorEvidenceDigest: run.executorEvidence!.evidenceDigest,
        boundReviewerEvidenceDigest: "stale-reviewer-evidence-digest-123456",
      }),
    ).rejects.toThrow("人工决议绑定的审查证据指纹与当前工单不一致")
  })

  it("strictly forbids decision replay once a human decision is recorded", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "配置本地日志格式化",
      projectId: "digital-court-os",
    })

    const run = await orchestrator.startRun({ runId: draft.runId })

    await orchestrator.submitHumanDecision({
      runId: run.runId,
      decision: "approve",
      boundProposalDigest: run.proposalDigest,
      boundExecutorEvidenceDigest: run.executorEvidence!.evidenceDigest,
      boundReviewerEvidenceDigest: run.reviewerEvidence!.evidenceDigest,
    })

    // Replay attempt must be rejected
    await expect(
      orchestrator.submitHumanDecision({
        runId: run.runId,
        decision: "reject",
        boundProposalDigest: run.proposalDigest,
        boundExecutorEvidenceDigest: run.executorEvidence!.evidenceDigest,
        boundReviewerEvidenceDigest: run.reviewerEvidence!.evidenceDigest,
      }),
    ).rejects.toThrow("禁止重复提交")
  })
})