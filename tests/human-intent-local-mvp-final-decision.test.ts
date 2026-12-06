import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createCourtBoardStore, type CourtBoardStore } from "@/lib/court-board-store"
import {
  AgentDockAdapter,
  createLocalMvpStore,
  LocalMvpOrchestrator,
  type LocalMvpRun,
  type LocalMvpStore,
  MockAgentDockTransport,
} from "@/lib/human-intent-local-mvp"

describe("Local MVP final decision with the real Court Board transaction", () => {
  let testDir: string
  let board: CourtBoardStore
  let store: LocalMvpStore
  let orchestrator: LocalMvpOrchestrator

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), "dcos-final-decision-"))
    board = createCourtBoardStore({
      filePath: join(testDir, "court_board.json"),
      backupDir: join(testDir, "backups"),
    })
    store = createLocalMvpStore({ stateDir: join(testDir, "runs") })
    orchestrator = new LocalMvpOrchestrator({
      store,
      courtBoard: board,
      adapter: new AgentDockAdapter(new MockAgentDockTransport()),
      verdictsDir: join(testDir, "verdicts"),
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(testDir, { recursive: true, force: true })
  })

  async function pendingRun(): Promise<LocalMvpRun> {
    const draft = await orchestrator.createDraft({
      humanText: "在已登记实验项目里修改一小段 README 说明",
      projectId: "digital-court-os",
    })
    const run = await orchestrator.startRun({ runId: draft.runId })
    expect(run.state).toBe("human_decision_pending")
    expect(run.boardItemId).toBeTruthy()
    return run
  }

  function decisionInput(run: LocalMvpRun, decision: "approve" | "reject") {
    return {
      runId: run.runId,
      decision,
      boundProposalDigest: run.proposalDigest,
      boundExecutorEvidenceDigest: run.executorEvidence!.evidenceDigest,
      boundReviewerEvidenceDigest: run.reviewerEvidence!.evidenceDigest,
      actor: "local_human_operator",
      operatorNote: "已检查冻结证据",
    }
  }

  async function finalComments(run: LocalMvpRun) {
    const item = (await board.read()).find((candidate) => candidate.id === run.boardItemId)
    expect(item).toBeDefined()
    return { item: item!, comments: (item!.comments ?? []).filter((comment) =>
      comment.type === "审核" && comment.body.includes("幂等键：finalize:lmvp:")) }
  }

  it("persists reject as one Board review verdict and one local human decision", async () => {
    const run = await pendingRun()
    const decided = await orchestrator.submitHumanDecision(decisionInput(run, "reject"))

    expect(decided.state).toBe("human_rejected")
    expect(decided.humanDecision?.decision).toBe("reject")
    const { item, comments } = await finalComments(run)
    expect(item.status).toBe("review_pending")
    expect(comments).toHaveLength(1)
    expect(comments[0].verdict).toBe("打回")
  })

  it("accepts only one of concurrent approve and reject for the same evidence", async () => {
    const run = await pendingRun()
    const outcomes = await Promise.allSettled([
      orchestrator.submitHumanDecision(decisionInput(run, "approve")),
      orchestrator.submitHumanDecision(decisionInput(run, "reject")),
    ])

    const successes = outcomes.filter((outcome): outcome is PromiseFulfilledResult<LocalMvpRun> => outcome.status === "fulfilled")
    expect(successes).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1)
    const winner = successes[0].value
    const persisted = await store.getRun(run.runId)
    const { item, comments } = await finalComments(run)
    expect(comments).toHaveLength(1)
    expect(persisted?.humanDecision?.decision).toBe(winner.humanDecision?.decision)
    expect(item.status).toBe(winner.state === "human_approved" ? "done" : "review_pending")
    expect(comments[0].verdict).toBe(winner.state === "human_approved" ? "通过" : "打回")
  })

  it("reuses a Board verdict after the local decision write fails once", async () => {
    const run = await pendingRun()
    vi.spyOn(store, "recordHumanDecision").mockRejectedValueOnce(new Error("simulated local write failure"))

    await expect(orchestrator.submitHumanDecision(decisionInput(run, "reject")))
      .rejects.toThrow("simulated local write failure")
    expect((await store.getRun(run.runId))?.state).toBe("human_decision_pending")
    expect((await finalComments(run)).comments).toHaveLength(1)

    await expect(orchestrator.submitHumanDecision(decisionInput(run, "approve")))
      .rejects.toMatchObject({ code: "DECISION_REPLAY_CONFLICT" })

    const firstComment = (await finalComments(run)).comments[0]
    const recovered = await orchestrator.submitHumanDecision({
      ...decisionInput(run, "reject"),
      actor: "operator_after_refresh",
      operatorNote: undefined,
    })
    expect(recovered.state).toBe("human_rejected")
    expect(recovered.humanDecision).toMatchObject({
      actor: "local_human_operator",
      operatorNote: "已检查冻结证据",
      decidedAt: firstComment.ts,
    })
    expect((await finalComments(run)).comments).toHaveLength(1)
  })

  it("refuses to finalize a run without its Court Board link", async () => {
    const run = await pendingRun()
    await store.syncExternalState(run.runId, { boardItemId: undefined })

    await expect(orchestrator.submitHumanDecision(decisionInput(run, "approve")))
      .rejects.toMatchObject({ code: "BOARD_ITEM_NOT_LINKED" })
    expect((await store.getRun(run.runId))?.humanDecision).toBeUndefined()
    expect((await finalComments(run)).comments).toHaveLength(0)
  })
})
