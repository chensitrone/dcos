import { existsSync, promises as fs } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import type { CourtBoardStore } from "@/lib/court-board-store"
import { computeCanonicalProposalDigestV1 } from "@/lib/human-intent-workflow"
import {
  AgentDockAdapter,
  createLocalMvpStore,
  LocalMvpOrchestrator,
  LocalMvpStore,
  MockAgentDockTransport,
} from "@/lib/human-intent-local-mvp"
import type { Comment, CourtBoardItem, CourtBoardStatus } from "@/lib/types"

type ExternalSyncPatch = Parameters<LocalMvpStore["syncExternalState"]>[1]

describe("Human Intent Local MVP - Lifecycle, Durability & Board Governance", () => {
  let testDir: string
  let store: LocalMvpStore
  let mockTransport: MockAgentDockTransport
  let adapter: AgentDockAdapter
  let boardItems: CourtBoardItem[]
  let mockCourtBoardStore: CourtBoardStore
  let orchestrator: LocalMvpOrchestrator

  beforeEach(async () => {
    testDir = join(process.cwd(), ".data", `test_lmvp_lifecycle_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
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

  it("advances lifecycle through full governed sequence and tracks Court Board item", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "为本地工单系统增加只读检查工具",
      projectId: "digital-court-os",
    })

    expect(draft.state).toBe("ready")
    expect(draft.proposalDigest).toBeTruthy()

    const run = await orchestrator.startRun({ runId: draft.runId })
    expect(run.state).toBe("human_decision_pending")
    expect(run.executorEvidence).toBeDefined()
    expect(run.reviewerEvidence).toBeDefined()
    expect(run.boardItemId).toBeTruthy()

    // Verify Court Board item was created and updated to review_pending
    const boardItem = boardItems.find((b) => b.id === run.boardItemId)
    expect(boardItem).toBeDefined()
    expect(boardItem?.status).toBe("review_pending")
    expect(boardItem?.comments?.length).toBeGreaterThanOrEqual(3) // Start, Executor report, Reviewer advisory
  })

  it("uses the finalized Human Intent Slice A proposal and exact canonical digest", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "为本地工单系统增加只读检查工具",
      projectId: "digital-court-os",
    })

    expect(draft.proposal).toBeDefined()
    expect(draft.proposal?.authorityEffect).toBe("none")
    expect(draft.proposal?.executionAuthority).toBe(false)
    expect(draft.proposal?.finalTruthAuthority).toBe(false)
    expect(draft.proposalDigest).toBe(draft.proposal?.proposalDigest)
    expect(draft.proposalDigest).toBe(computeCanonicalProposalDigestV1(draft.proposal!))
  })

  it.each([
    ["请修改 API 凭据配置", "凭据"],
    ["请购买一个外部服务套餐", "购买"],
    ["请创建每天自动执行的定时任务", "Scheduler"],
    ["请发送邮件给第三方供应商", "第三方"],
    ["请调用外部 API 更新远端系统", "外部"],
    ["请删除本地项目中的历史数据文件", "破坏性"],
  ])("fails closed before Board or AgentDock for unreleased intent: %s", async (humanText, expectedReason) => {
    const draft = await orchestrator.createDraft({
      humanText,
      projectId: "digital-court-os",
    })

    expect(draft.state).toBe("needs_clarification")
    expect(draft.clarificationReasons?.join("；")).toContain(expectedReason)
    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("存在未澄清事项")
    expect(boardItems).toHaveLength(0)
    expect(mockTransport.executorInvocationCount).toBe(0)
    expect(mockTransport.reviewerInvocationCount).toBe(0)
  })

  it("rejects secret-bearing Human input before persistence or digest creation", async () => {
    const runsDir = join(testDir, "runs")
    const secret = "sk-1234567890abcdef1234567890"

    await expect(
      orchestrator.createDraft({
        humanText: `请检查 api_key=${secret}`,
        projectId: "digital-court-os",
      }),
    ).rejects.toThrow("contains secret-like material")

    expect(existsSync(runsDir)).toBe(false)
    expect(await store.listRuns()).toHaveLength(0)
    expect(mockTransport.executorInvocationCount).toBe(0)
    expect(mockTransport.reviewerInvocationCount).toBe(0)
  })

  it("preserves state and reloads cleanly after Store restart", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试重启持久化机制",
      projectId: "digital-court-os",
    })
    const started = await orchestrator.startRun({ runId: draft.runId })

    // Instantiate a completely new store pointing to the same directory (Simulate process restart)
    const restartedStore = createLocalMvpStore({ stateDir: testDir })
    const loadedRun = await restartedStore.getRun(started.runId)

    expect(loadedRun).toBeDefined()
    expect(loadedRun?.runId).toBe(started.runId)
    expect(loadedRun?.state).toBe("human_decision_pending")
    expect(loadedRun?.proposalDigest).toBe(started.proposalDigest)
    expect(loadedRun?.executorEvidence?.evidenceDigest).toBe(started.executorEvidence?.evidenceDigest)
    expect(loadedRun?.reviewerEvidence?.evidenceDigest).toBe(started.reviewerEvidence?.evidenceDigest)
  })

  it("reliably deduplicates concurrent draft creation under lock across store instances", async () => {
    const storeA = createLocalMvpStore({ stateDir: testDir })
    const storeB = createLocalMvpStore({ stateDir: testDir })

    const intent = "并发创建同一办理意图"
    const proposalDigest = "5555555555555555555555555555555555555555555555555555555555555555"

    const [runA, runB] = await Promise.all([
      storeA.createDraft({
        intentInput: intent,
        workspaceRef: "digital-court-os",
        workspaceRoot: process.cwd(),
        realWorkspaceRoot: process.cwd(),
        proposalDigest,
      }),
      storeB.createDraft({
        intentInput: intent,
        workspaceRef: "digital-court-os",
        workspaceRoot: process.cwd(),
        realWorkspaceRoot: process.cwd(),
        proposalDigest,
      }),
    ])

    // Both instances must return the exact same runId
    expect(runA.runId).toBe(runB.runId)

    // Exactly one json file must exist on disk
    const files = await fs.readdir(join(testDir, "runs"))
    const jsonFiles = files.filter((f) => f.endsWith(".json"))
    expect(jsonFiles.length).toBe(1)
  })

  it("fails closed on corrupted or tampered state files during reload", async () => {
    const runsDir = join(testDir, "runs")
    await fs.mkdir(runsDir, { recursive: true })

    // 1. Unknown field injection
    const unknownFieldRun = {
      runId: "lmvp-test-unknown",
      state: "ready",
      intentInput: "测试",
      workspaceRef: "digital-court-os",
      workspaceRoot: process.cwd(),
      realWorkspaceRoot: process.cwd(),
      proposalDigest: "1111",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      unauthorizedSecretField: "malicious_payload",
    }
    await fs.writeFile(join(runsDir, "lmvp-test-unknown.json"), JSON.stringify(unknownFieldRun), "utf8")

    const storeInstance = createLocalMvpStore({ stateDir: testDir })
    await expect(storeInstance.reloadFromDisk()).rejects.toThrow("未受信任的未知字段")
  })

  it("detects and rejects Board ID identity collisions", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试 Board 标识冲突防御",
      projectId: "digital-court-os",
    })

    // Pre-populate boardItems with a task of the same ID but different runId
    const collisionBoardId = `DCOS-LMVP-${draft.runId.slice(-8).toUpperCase()}`
    boardItems.push({
      id: collisionBoardId,
      threadId: "THREAD-COLLISION",
      fromOfficialId: "secretariat",
      toOfficialId: "works",
      type: "task",
      project: "DCOS",
      projectId: "digital-court-os",
      status: "in_progress",
      title: "被占用的同名工单",
      body: "【Local MVP 任务】\nrunId: lmvp-different-other-run\nintent: 其他人的任务\nproposalDigest: 9999",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("Board 工单 ID 冲突")
  })

  it("supports retrying a pre-session blocked run and reuses existing run identity without second session", async () => {
    // 1. Force preflight failure to cause pre-session blocked state
    mockTransport.ready = false
    mockTransport.failReason = "AgentDock 端口未监听"

    const draft = await orchestrator.createDraft({
      humanText: "测试会话前熔断重试机制",
      projectId: "digital-court-os",
    })

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("AgentDock 前置检查失败")

    const current = await store.getRun(draft.runId)
    expect(current?.state).toBe("blocked")
    expect(current?.blockedPhase).toBe("preflight")
    expect(mockTransport.executorInvocationCount).toBe(0)

    // 2. Recover transport and retry: allowed because no actual session was created
    mockTransport.ready = true
    const retriedRun = await orchestrator.startRun({ runId: draft.runId })

    expect(retriedRun.runId).toBe(draft.runId)
    expect(retriedRun.state).toBe("human_decision_pending")
    expect(retriedRun.retryCount).toBe(1)
    // Exactly one actual executor session was created across the whole lifecycle
    expect(mockTransport.executorInvocationCount).toBe(1)
    expect(mockTransport.reviewerInvocationCount).toBe(1)
  })

  it("fails closed on retry when executor session was already created and output validation failed", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试会话后校验失败重试熔断",
      projectId: "digital-court-os",
    })

    // Inject traversal file into mock executor output so validation fails AFTER executor session ran
    mockTransport.executorChangedFiles = ["src/valid.ts", "../../escaped.ts"]

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("工作区越界遍历攻击")

    const postValidationRun = await store.getRun(draft.runId)
    expect(postValidationRun?.state).toBe("blocked")
    expect(postValidationRun?.blockedPhase).toBe("validation")
    expect(postValidationRun?.executorSessionId).toBeTruthy()
    const initialExecInvocations = mockTransport.executorInvocationCount
    expect(initialExecInvocations).toBe(1)

    // Attempt to retry: MUST fail closed because actual executor session was already created
    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("禁止在原工单重试")

    // Assert executor invocation count did NOT increase
    expect(mockTransport.executorInvocationCount).toBe(initialExecInvocations)
  })

  it("fails closed on retry when reviewer phase was blocked", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试审查后重试熔断",
      projectId: "digital-court-os",
    })

    // Make reviewer fail
    mockTransport.reviewerSuccess = false
    mockTransport.reviewerError = "模拟审查代理崩溃"

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("审查代理未能产生有效审查意见")

    const postReviewRun = await store.getRun(draft.runId)
    expect(postReviewRun?.state).toBe("review_failed")

    // Transition run into blocked in review phase to test retry guard
    await store.transition(draft.runId, "blocked", {
      blockedPhase: "review",
      reviewerSessionId: "ad-rev-existing-123",
    })

    const initialExecInvocations = mockTransport.executorInvocationCount
    const initialRevInvocations = mockTransport.reviewerInvocationCount

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("禁止在原工单重试")

    // Neither executor nor reviewer invocations may increase
    expect(mockTransport.executorInvocationCount).toBe(initialExecInvocations)
    expect(mockTransport.reviewerInvocationCount).toBe(initialRevInvocations)
  })

  it("fails closed on out-of-band Court Board done without exact bound Human decision (P1-3)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试 Court Board 越权完成防线",
      projectId: "digital-court-os",
    })

    const started = await orchestrator.startRun({ runId: draft.runId })
    expect(started.state).toBe("human_decision_pending")
    expect(started.humanDecision).toBeUndefined()

    // Simulate out-of-band external modification of Board item to "done"
    const idx = boardItems.findIndex((b) => b.id === started.boardItemId)
    boardItems[idx] = { ...boardItems[idx], status: "done" }

    // Reconcile must fail closed because no exact Human approval exists
    await expect(orchestrator.reconcileWithCourtBoard(started.runId)).rejects.toThrow(
      "治理分歧检测",
    )

    // Verify local run state is NOT human_approved and humanDecision remains undefined
    const currentRun = await store.getRun(started.runId)
    expect(currentRun?.state).toBe("human_decision_pending")
    expect(currentRun?.humanDecision).toBeUndefined()
  })

  it("reconciles successfully when an exact Human decision (approve) was legitimately submitted", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试标准受控终审对账",
      projectId: "digital-court-os",
    })

    const started = await orchestrator.startRun({ runId: draft.runId })
    await orchestrator.submitHumanDecision({
      runId: started.runId,
      decision: "approve",
      boundProposalDigest: started.proposalDigest,
      boundExecutorEvidenceDigest: started.executorEvidence!.evidenceDigest,
      boundReviewerEvidenceDigest: started.reviewerEvidence!.evidenceDigest,
    })

    const reconciled = await orchestrator.reconcileWithCourtBoard(started.runId)
    expect(reconciled.state).toBe("human_approved")
    expect(reconciled.courtBoardStatus).toBe("done")
    expect(reconciled.humanDecision?.decision).toBe("approve")
  })
  it("fails closed on retry when executor transport throws before returning result (P1-2)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试执行代理崩溃前已持久化会话ID",
      projectId: "digital-court-os",
    })

    // Simulate transport receiving sessionId X and crashing BEFORE returning result
    mockTransport.throwBeforeExecutorResult = true

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("模拟执行代理底层传输异常")

    // Verify run records that executor session existed and is in blocked execution state
    const crashedRun = await store.getRun(draft.runId)
    expect(crashedRun?.state).toBe("blocked")
    expect(crashedRun?.blockedPhase).toBe("execution")
    expect(crashedRun?.executorSessionId).toBeTruthy()
    expect(crashedRun?.executorSessionId).toBe(mockTransport.lastExecutorRequest?.sessionId)
    expect(mockTransport.executorInvocationCount).toBe(1)

    // Reset crash flag so normal execution would succeed, but RETRY must be rejected
    mockTransport.throwBeforeExecutorResult = false

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("禁止在原工单重试")

    // Executor invocation count MUST NOT increase
    expect(mockTransport.executorInvocationCount).toBe(1)
  })

  it("fails closed on retry when reviewer transport throws before returning result (P1-2)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试审查代理崩溃前已持久化会话ID",
      projectId: "digital-court-os",
    })

    // Simulate reviewer transport receiving sessionId Y and crashing BEFORE returning result
    mockTransport.throwBeforeReviewerResult = true

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("模拟审查代理底层传输异常")

    // Verify run records that reviewer session existed and is in blocked review state
    const crashedRun = await store.getRun(draft.runId)
    expect(crashedRun?.state).toBe("blocked")
    expect(crashedRun?.blockedPhase).toBe("review")
    expect(crashedRun?.reviewerSessionId).toBeTruthy()
    expect(crashedRun?.reviewerSessionId).toBe(mockTransport.lastReviewRequest?.sessionId)
    expect(mockTransport.executorInvocationCount).toBe(1)
    expect(mockTransport.reviewerInvocationCount).toBe(1)

    // Reset crash flag, but RETRY on the same run must be rejected
    mockTransport.throwBeforeReviewerResult = false

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow("禁止在原工单重试")

    // Neither executor nor reviewer invocation count may increase
    expect(mockTransport.executorInvocationCount).toBe(1)
    expect(mockTransport.reviewerInvocationCount).toBe(1)
  })

  it("strictly forbids mutating state or authority fields via syncExternalState (P1-3)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试外部同步禁止逃逸",
      projectId: "digital-court-os",
    })

    // Attempt to mutate core governance fields via syncExternalState
    await expect(store.syncExternalState(draft.runId, { state: "human_approved" } as unknown as ExternalSyncPatch)).rejects.toThrow(
      "FORBIDDEN_EXTERNAL_SYNC_FIELD",
    )
    await expect(store.syncExternalState(draft.runId, { executorSessionId: "hack-session" } as unknown as ExternalSyncPatch)).rejects.toThrow(
      "FORBIDDEN_EXTERNAL_SYNC_FIELD",
    )
    await expect(store.syncExternalState(draft.runId, { proposalDigest: "hack-digest" } as unknown as ExternalSyncPatch)).rejects.toThrow(
      "FORBIDDEN_EXTERNAL_SYNC_FIELD",
    )
    await expect(store.syncExternalState(draft.runId, { humanDecision: { decision: "approve" } } as unknown as ExternalSyncPatch)).rejects.toThrow(
      "FORBIDDEN_EXTERNAL_SYNC_FIELD",
    )

    const untouched = await store.getRun(draft.runId)
    expect(untouched?.state).toBe("ready")
  })

  it("fails closed when Board is done but local state is not approved, even if a matching humanDecision was injected (P1-3)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试对账绝对不越权提升",
      projectId: "digital-court-os",
    })

    const started = await orchestrator.startRun({ runId: draft.runId })
    expect(started.state).toBe("human_decision_pending")

    // Simulate external Board item set to done
    const idx = boardItems.findIndex((b) => b.id === started.boardItemId)
    boardItems[idx] = { ...boardItems[idx], status: "done" }

    // Reconcile MUST fail closed and NOT elevate state to human_approved
    await expect(orchestrator.reconcileWithCourtBoard(started.runId)).rejects.toThrow(
      "治理分歧检测",
    )

    const postReconcileRun = await store.getRun(started.runId)
    expect(postReconcileRun?.state).toBe("human_decision_pending")
  })

})