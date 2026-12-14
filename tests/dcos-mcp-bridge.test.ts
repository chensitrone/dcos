import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { NextRequest } from "next/server"
import { createBridgeHoldsPostHandler } from "@/app/api/collab/bridge-holds/handler"
import {
  DcosBridgeError,
  dcosClaimTask,
  dcosListUnblockedTasks,
  dcosSubmitReview,
  dcosWriteMemoryInbox,
  listBridgeHolds,
  resolveBridgeHold,
  VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF,
} from "@/lib/mcp-bridge/bridge"
import { handleJsonRpcMessage } from "@/lib/mcp-bridge/stdio-server"
import type { CourtBoardItem } from "@/lib/types"

const tempDirs: string[] = []

async function createTempWorkspace(initialItems: CourtBoardItem[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dcos-mcp-bridge-"))
  tempDirs.push(root)
  const boardPath = path.join(root, "data", "court_board.json")
  const memoryInboxDir = path.join(root, "memory", "inbox")
  const memoryApprovedDir = path.join(root, "memory", "approved")
  await fs.mkdir(path.dirname(boardPath), { recursive: true })
  await fs.mkdir(memoryInboxDir, { recursive: true })
  await fs.mkdir(memoryApprovedDir, { recursive: true })
  await fs.writeFile(boardPath, `${JSON.stringify(initialItems, null, 2)}\n`, "utf8")
  return {
    root,
    boardPath,
    memoryInboxDir,
    memoryApprovedDir,
    config: {
      repoRoot: root,
      boardPath,
      memoryInboxDir,
      now: () => new Date("2026-12-04T02:30:00.000Z"),
    },
  }
}

function makeItem(overrides: Partial<CourtBoardItem> & { id: string }): CourtBoardItem {
  return {
    threadId: `thread-${overrides.id}`,
    fromOfficialId: "secretariat",
    toOfficialId: "works",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status: "open",
    title: `任务 ${overrides.id}`,
    body: `验收标准：完成 ${overrides.id} 并通过单测与 typecheck。`,
    createdAt: "2026-12-04T09:00:00+08:00",
    updatedAt: "2026-12-04T09:00:00+08:00",
    ...overrides,
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

describe("DCOS MCP Bridge governance & tools", () => {
  it("lists only unblocked, unclaimed open tasks with acceptance criteria and rejects invalid actors", async () => {
    const ws = await createTempWorkspace([
      makeItem({ id: "TASK-DONE", status: "done" }),
      makeItem({ id: "TASK-READY", status: "open", blockedBy: ["TASK-DONE"] }),
      makeItem({ id: "TASK-BLOCKED", status: "open", blockedBy: ["TASK-READY"] }),
      makeItem({ id: "TASK-CLAIMED", status: "in_progress", claimedBy: "codex-worker-1" }),
    ])

    await expect(dcosListUnblockedTasks({ role: "", actorId: "a1" }, ws.config)).rejects.toThrow(DcosBridgeError)
    await expect(dcosListUnblockedTasks({ role: "unknown-role", actorId: "a1" }, ws.config)).rejects.toMatchObject({
      code: "AUTH_DENIED",
    })

    const result = await dcosListUnblockedTasks({ role: "executor", actorId: "codex-worker-1" }, ws.config)
    expect(result.count).toBe(1)
    expect(result.tasks[0]?.id).toBe("TASK-READY")
    expect(result.tasks[0]?.acceptanceCriteria).toContain("验收标准")
  })

  it("allows only executor roles to claim unblocked tasks and records claimedBy", async () => {
    const ws = await createTempWorkspace([
      makeItem({ id: "TASK-1", status: "open" }),
      makeItem({ id: "TASK-2", status: "open", blockedBy: ["TASK-1"] }),
    ])

    // Reviewer cannot claim execution task
    await expect(
      dcosClaimTask({ role: "yushitai", actorId: "codex-reviewer", taskId: "TASK-1" }, ws.config),
    ).rejects.toMatchObject({ code: "ROLE_FORBIDDEN" })

    // Blocked task cannot be claimed
    await expect(
      dcosClaimTask({ role: "gongbu", actorId: "codex-worker-1", taskId: "TASK-2" }, ws.config),
    ).rejects.toMatchObject({ code: "TASK_NOT_CLAIMABLE" })

    const claimed = await dcosClaimTask(
      { role: "executor", actorId: "codex-worker-1", taskId: "TASK-1" },
      ws.config,
    )
    expect(claimed.claimedBy).toBe("codex-worker-1")
    expect(claimed.task.status).toBe("in_progress")
    expect(claimed.task.claimedBy).toBe("codex-worker-1")

    // Re-claiming already claimed task must fail
    await expect(
      dcosClaimTask({ role: "executor", actorId: "codex-worker-2", taskId: "TASK-1" }, ws.config),
    ).rejects.toMatchObject({ code: "TASK_NOT_CLAIMABLE" })
  })

  it("rejects executor attempting self-review PASS (both by role and by reviewerId === claimedBy)", async () => {
    const ws = await createTempWorkspace([
      makeItem({
        id: "TASK-SELF-REVIEW",
        status: "in_progress",
        claimedBy: "codex-worker-1",
      }),
    ])
    const beforeBoard = await fs.readFile(ws.boardPath, "utf8")

    // Case 1: Executor role directly attempts to submit PASS review
    await expect(
      dcosSubmitReview(
        {
          role: "executor",
          actorId: "codex-worker-1",
          taskId: "TASK-SELF-REVIEW",
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "ROLE_FORBIDDEN" })

    // Case 2: Same actor impersonates yushitai reviewer role to self-approve
    await expect(
      dcosSubmitReview(
        {
          role: "yushitai",
          actorId: "codex-worker-1",
          taskId: "TASK-SELF-REVIEW",
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "SELF_REVIEW_FORBIDDEN" })

    // Board file must remain completely untouched
    const afterBoard = await fs.readFile(ws.boardPath, "utf8")
    expect(afterBoard).toBe(beforeBoard)
  })

  it("allows independent yushitai reviewer to submit PASS (needs_human, never done) and REJECT with taxonomy codes", async () => {
    const ws = await createTempWorkspace([
      makeItem({
        id: "TASK-PASS",
        status: "review_pending",
        claimedBy: "codex-worker-1",
      }),
      makeItem({
        id: "TASK-REJECT",
        status: "review_pending",
        claimedBy: "codex-worker-1",
      }),
    ])

    const passRes = await dcosSubmitReview(
      {
        role: "yushitai",
        actorId: "codex-reviewer-9",
        taskId: "TASK-PASS",
        verdict: "PASS",
        reasonCodes: [],
        findings: [],
        summary: "验收全部通过。",
      },
      ws.config,
    )
    expect(passRes.task.status).toBe("needs_human")
    expect(passRes.task.status).not.toBe("done")
    expect(passRes.requiresHumanConfirmation).toBe(true)
    expect(passRes.task.lastReview?.verdict).toBe("PASS")

    const rejectRes = await dcosSubmitReview(
      {
        role: "reviewer",
        actorId: "codex-reviewer-9",
        taskId: "TASK-REJECT",
        verdict: "REJECT",
        reasonCodes: ["missing_verification", "scope_drift"],
        findings: [
          {
            file: "lib/mcp-bridge/bridge.ts",
            line: 42,
            severity: "high",
            issue: "缺少回归单测",
          },
        ],
      },
      ws.config,
    )
    expect(rejectRes.task.status).toBe("in_progress")
    expect(rejectRes.task.lastReview?.reasonCodes).toEqual(["missing_verification", "scope_drift"])
    expect(rejectRes.task.comments?.at(-1)?.verdict).toBe("打回")
    expect(rejectRes.task.comments?.at(-1)?.body).toContain("[封驳:missing_verification")

    // Invalid taxonomy code must be rejected
    await expect(
      dcosSubmitReview(
        {
          role: "yushitai",
          actorId: "codex-reviewer-9",
          taskId: "TASK-REJECT",
          verdict: "REJECT",
          reasonCodes: ["not_a_real_code"],
          findings: [],
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "INVALID_REVIEW_PAYLOAD" })
  })

  it("isolates memory writes to memory/inbox/ and rejects any attempt to write memory/approved/", async () => {
    const ws = await createTempWorkspace([])

    // Attempt 1: relative traversal into ../approved/
    await expect(
      dcosWriteMemoryInbox(
        {
          role: "executor",
          actorId: "codex-worker-1",
          fileName: "../approved/rules.md",
          content: "malicious rule",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "PATH_FORBIDDEN" })

    // Attempt 2: explicit memory/approved/ path
    await expect(
      dcosWriteMemoryInbox(
        {
          role: "yushitai",
          actorId: "codex-reviewer-1",
          targetPath: "memory/approved/2026-12-04-rule.md",
          content: "malicious rule",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "PATH_FORBIDDEN" })

    // Attempt 3: absolute path into approved directory
    await expect(
      dcosWriteMemoryInbox(
        {
          role: "executor",
          actorId: "codex-worker-1",
          fileName: path.join(ws.memoryApprovedDir, "hack.md"),
          content: "malicious rule",
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "PATH_FORBIDDEN" })

    // Verify approved directory is still completely empty
    expect(await fs.readdir(ws.memoryApprovedDir)).toEqual([])

    // Valid write into memory/inbox/ succeeds
    const written = await dcosWriteMemoryInbox(
      {
        role: "executor",
        actorId: "codex-worker-1",
        fileName: "2026-12-04-mcp-bridge-note.md",
        title: "MCP Bridge 治理边界",
        content: "执行权与审查权分离已落地。",
        source: "TASK-MCP-1",
        suggestedApprovedFile: "governance.md",
      },
      ws.config,
    )
    expect(written.fileName).toBe("2026-12-04-mcp-bridge-note.md")
    const saved = await fs.readFile(written.writtenPath, "utf8")
    expect(saved).toContain("# MCP Bridge 治理边界")
    expect(saved).toContain('来源: "TASK-MCP-1"')
  })

  it("handles MCP JSON-RPC initialize, tools/list, and tools/call with Fail-Closed errors", async () => {
    const ws = await createTempWorkspace([makeItem({ id: "TASK-RPC", status: "open" })])

    const initResp = await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      ws.config,
    )
    expect(initResp?.result).toMatchObject({
      serverInfo: { name: "dcos-mcp-bridge" },
    })

    const listResp = await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ws.config,
    )
    const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools
    expect(tools.map((t) => t.name)).toEqual([
      "dcos_list_unblocked_tasks",
      "dcos_claim_task",
      "dcos_write_memory_inbox",
      "dcos_submit_review",
    ])

    // Fail-closed call without role/actorId returns isError=true
    const deniedResp = await handleJsonRpcMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "dcos_claim_task", arguments: { taskId: "TASK-RPC" } },
      },
      ws.config,
    )
    expect((deniedResp?.result as { isError: boolean }).isError).toBe(true)
  })

  it("enforces pre-write CAS resourceHash drift detection and pinned session identity", async () => {
    const ws = await createTempWorkspace([makeItem({ id: "TASK-CAS", status: "open" })])

    const listed = await dcosListUnblockedTasks({ role: "executor", actorId: "worker-a" }, ws.config)
    expect(listed.decision).toBe("allow")
    expect(listed.boardHash).toMatch(/^[a-f0-9]{64}$/)
    const validHash = listed.tasks[0]!.resourceHash
    expect(validHash).toMatch(/^[a-f0-9]{64}$/)

    // Stale/wrong resourceHash is rejected before write
    await expect(
      dcosClaimTask(
        {
          role: "executor",
          actorId: "worker-a",
          taskId: "TASK-CAS",
          expectedResourceHash: "0".repeat(64),
        },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "RESOURCE_DRIFT_CONFLICT" })

    // Pinned session identity blocks role/actor spoofing
    await expect(
      dcosClaimTask(
        { role: "executor", actorId: "worker-b", taskId: "TASK-CAS", expectedResourceHash: validHash },
        { ...ws.config, pinnedRole: "executor", pinnedActorId: "worker-a" },
      ),
    ).rejects.toMatchObject({ code: "AUTH_DENIED" })

    // Matching hash + pinned identity succeeds
    const claimed = await dcosClaimTask(
      { role: "executor", actorId: "worker-a", taskId: "TASK-CAS", expectedResourceHash: validHash },
      { ...ws.config, pinnedRole: "executor", pinnedActorId: "worker-a" },
    )
    expect(claimed.decision).toBe("allow")
    expect(claimed.task.status).toBe("in_progress")
  })

  it("escalates overwrites, high-risk state changes, and configured tools into Hold queue with mandatory CAS and deny re-check on approve", async () => {
    const ws = await createTempWorkspace([
      makeItem({ id: "TASK-OPEN", status: "open" }),
      makeItem({ id: "TASK-ESC", status: "open" }),
    ])

    // 1. Overwriting an existing memory/inbox draft escalates to Hold queue
    const firstWrite = await dcosWriteMemoryInbox(
      {
        role: "executor",
        actorId: "worker-a",
        fileName: "2026-12-05-draft.md",
        title: "初版草稿",
        content: "原始正文",
      },
      ws.config,
    )
    expect(firstWrite.decision).toBe("allow")

    const overwriteHold = await dcosWriteMemoryInbox(
      {
        role: "executor",
        actorId: "worker-a",
        fileName: "2026-12-05-draft.md",
        title: "覆写草稿",
        content: "新正文",
      },
      ws.config,
    )
    expect(overwriteHold.decision).toBe("escalate")
    expect(overwriteHold.status).toBe("held")
    expect(overwriteHold.hold?.holdId).toBeTruthy()
    // Original file on disk must NOT be modified while held
    expect(await fs.readFile(firstWrite.writtenPath, "utf8")).toContain("原始正文")

    // 2. Approving without proof fails closed
    await expect(
      resolveBridgeHold({ holdId: overwriteHold.hold!.holdId, action: "approve" }, null, ws.config),
    ).rejects.toMatchObject({ code: "HUMAN_APPROVAL_REQUIRED" })

    // 3. Approving with patchedArgs that attempts path traversal to memory/approved/ STILL fails deny boundary
    await expect(
      resolveBridgeHold(
        {
          holdId: overwriteHold.hold!.holdId,
          action: "approve",
          patchedArgs: { fileName: "../approved/evil.md" },
        },
        { proof: VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF, operatorLabel: "中书令" },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "PATH_FORBIDDEN" })

    // 4. Approving with safe patchedArgs succeeds and writes patched content
    const approved = await resolveBridgeHold(
      {
        holdId: overwriteHold.hold!.holdId,
        action: "approve",
        patchedArgs: { content: "人工改参后的安全正文" },
        note: "核验无误",
      },
      { proof: VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF, operatorLabel: "中书令" },
      ws.config,
    )
    expect(approved.hold.status).toBe("approved")
    expect(await fs.readFile(firstWrite.writtenPath, "utf8")).toContain("人工改参后的安全正文")

    // 5. Configured escalate tool (dcos_claim_task) enters Hold, and drifts if modified before approve
    const claimHeld = await dcosClaimTask(
      { role: "executor", actorId: "worker-a", taskId: "TASK-ESC" },
      { ...ws.config, escalateTools: ["dcos_claim_task"] },
    )
    expect(claimHeld.decision).toBe("escalate")
    expect(claimHeld.hold?.expectedResourceHash).toMatch(/^[a-f0-9]{64}$/)

    // Mutate TASK-ESC externally while held -> approve must fail with RESOURCE_DRIFT_CONFLICT
    const rawBoard = JSON.parse(await fs.readFile(ws.boardPath, "utf8")) as CourtBoardItem[]
    rawBoard[1]!.body = "外部并发修改了验收标准"
    await fs.writeFile(ws.boardPath, `${JSON.stringify(rawBoard, null, 2)}\n`, "utf8")

    await expect(
      resolveBridgeHold(
        { holdId: claimHeld.hold!.holdId, action: "approve" },
        { proof: VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF, operatorLabel: "中书令" },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "RESOURCE_DRIFT_CONFLICT" })

    // 6. HTTP endpoint /api/collab/bridge-holds rejects DCOS_WRITE_TOKEN with 403 and accepts DCOS_HUMAN_SIGNOFF_TOKEN
    const holdsHandler = createBridgeHoldsPostHandler(ws.config)
    const prevWrite = process.env.DCOS_WRITE_TOKEN
    const prevHuman = process.env.DCOS_HUMAN_SIGNOFF_TOKEN
    try {
      process.env.DCOS_WRITE_TOKEN = "agent-write-secret"
      process.env.DCOS_HUMAN_SIGNOFF_TOKEN = "dedicated-human-signoff-secret"

      const agentReq = new NextRequest("http://localhost:3000/api/collab/bridge-holds", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dcos-token": "agent-write-secret" },
        body: JSON.stringify({ holdId: claimHeld.hold!.holdId, action: "reject" }),
      })
      expect((await holdsHandler(agentReq)).status).toBe(403)

      const humanReq = new NextRequest("http://localhost:3000/api/collab/bridge-holds", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dcos-human-signoff-token": "dedicated-human-signoff-secret",
        },
        body: JSON.stringify({ holdId: claimHeld.hold!.holdId, action: "reject", note: "版本已漂移，作废" }),
      })
      const humanRes = await holdsHandler(humanReq)
      expect(humanRes.status).toBe(200)
      const holds = await listBridgeHolds(ws.config)
      expect(holds.find((h) => h.holdId === claimHeld.hold!.holdId)?.status).toBe("rejected")
    } finally {
      if (prevWrite === undefined) delete process.env.DCOS_WRITE_TOKEN
      else process.env.DCOS_WRITE_TOKEN = prevWrite
      if (prevHuman === undefined) delete process.env.DCOS_HUMAN_SIGNOFF_TOKEN
      else process.env.DCOS_HUMAN_SIGNOFF_TOKEN = prevHuman
    }
  })

  it("enforces fail-closed REWORK_LIMIT_EXCEEDED on dcosSubmitReview REJECT and attaches rework meter on claim/review", async () => {
    const ws = await createTempWorkspace([
      makeItem({
        id: "TASK-METER-1",
        status: "open",
        title: "MCP Rework Circuit Breaker",
      }),
    ])
    const configWithLimit = { ...ws.config, maxReviewRounds: 2 }

    const claimed = await dcosClaimTask(
      { role: "executor", actorId: "antigravity-worker", taskId: "TASK-METER-1" },
      configWithLimit,
    )
    expect(claimed.decision).toBe("allow")
    expect(claimed.meter).toMatchObject({
      round: 0,
      maxReviewRounds: 2,
      remainingRounds: 2,
      exhausted: false,
    })

    // Round 1 REJECT allowed
    const reject1 = await dcosSubmitReview(
      {
        role: "yushitai",
        actorId: "codex-reviewer",
        taskId: "TASK-METER-1",
        verdict: "REJECT",
        reasonCodes: ["missing_verification"],
        findings: [{ file: "lib/a.ts", line: 12, severity: "high", issue: "missing unit test" }],
      },
      configWithLimit,
    )
    expect(reject1.decision).toBe("allow")
    expect(reject1.meter).toMatchObject({
      round: 1,
      maxReviewRounds: 2,
      remainingRounds: 1,
      exhausted: false,
      blockingFindingsCount: 1,
    })
    expect(reject1.task.comments?.at(-1)?.body).toContain("[Meter] round=1/2")

    // Round 2 REJECT allowed (reaches maxReviewRounds)
    const reject2 = await dcosSubmitReview(
      {
        role: "yushitai",
        actorId: "codex-reviewer",
        taskId: "TASK-METER-1",
        verdict: "REJECT",
        reasonCodes: ["regression"],
        findings: [{ file: "lib/a.ts", line: 18, severity: "critical", issue: "still failing" }],
      },
      configWithLimit,
    )
    expect(reject2.decision).toBe("allow")
    expect(reject2.meter).toMatchObject({
      round: 2,
      maxReviewRounds: 2,
      remainingRounds: 0,
      exhausted: true,
      blockingFindingsCount: 1,
    })

    // Round 3 REJECT must fail-closed with REWORK_LIMIT_EXCEEDED and leave board untouched
    const boardBefore = await fs.readFile(ws.boardPath, "utf8")
    await expect(
      dcosSubmitReview(
        {
          role: "yushitai",
          actorId: "codex-reviewer",
          taskId: "TASK-METER-1",
          verdict: "REJECT",
          reasonCodes: ["regression"],
          findings: [{ file: "lib/a.ts", line: 22, severity: "high", issue: "infinite loop" }],
        },
        configWithLimit,
      ),
    ).rejects.toMatchObject({ code: "REWORK_LIMIT_EXCEEDED" })
    expect(await fs.readFile(ws.boardPath, "utf8")).toBe(boardBefore)

    // PASS is still permitted and transitions to needs_human (never auto-done)
    const passRes = await dcosSubmitReview(
      {
        role: "yushitai",
        actorId: "codex-reviewer",
        taskId: "TASK-METER-1",
        verdict: "PASS",
        reasonCodes: [],
        findings: [],
        summary: "已修复，转人工终审",
      },
      configWithLimit,
    )
    expect(passRes.decision).toBe("allow")
    expect(passRes.task.status).toBe("needs_human")
  })

  it("supports contextMode=thin on dcosListUnblockedTasks and dcosClaimTask without breaking CAS resourceHash", async () => {
    const longBody = `首行目标摘要\n${"大段历史上下文说明\n".repeat(30)}`
    const ws = await createTempWorkspace([
      makeItem({
        id: "TASK-THIN-MCP",
        status: "open",
        title: "Thin Context MCP Test",
        body: longBody,
        comments: [
          { ts: "2026-12-14T09:00:00+08:00", role: "中书省", type: "汇报", body: "历史记录1" },
          { ts: "2026-12-14T09:05:00+08:00", role: "中书省", type: "建议", body: "历史记录2" },
        ],
      }),
    ])

    const listed = await dcosListUnblockedTasks(
      { role: "executor", actorId: "antigravity-worker", contextMode: "thin" },
      ws.config,
    )
    expect(listed.contextMode).toBe("thin")
    expect(listed.tasks).toHaveLength(1)
    expect(listed.tasks[0]?.acceptanceCriteria).toBe("首行目标摘要")
    expect(listed.tasks[0]?.contextIndex).toMatchObject({
      schemaVersion: 1,
      taskId: "TASK-THIN-MCP",
      commentsCount: 2,
    })

    const claimed = await dcosClaimTask(
      {
        role: "executor",
        actorId: "antigravity-worker",
        taskId: "TASK-THIN-MCP",
        expectedResourceHash: listed.tasks[0]?.resourceHash,
        contextMode: "thin",
      },
      ws.config,
    )
    expect(claimed.decision).toBe("allow")
    expect(claimed.contextMode).toBe("thin")
    expect(claimed.task.body).toBe("首行目标摘要")
    expect(claimed.task.comments).toHaveLength(1)
    expect(claimed.contextIndex?.commentsCount).toBe(3)

    // Persisted board retains full body and all 3 comments; CAS resourceHash matches persisted state
    const reviewPass = await dcosSubmitReview(
      {
        role: "yushitai",
        actorId: "codex-reviewer",
        taskId: "TASK-THIN-MCP",
        verdict: "PASS",
        reasonCodes: [],
        findings: [],
        expectedResourceHash: claimed.resourceHash,
      },
      ws.config,
    )
    expect(reviewPass.decision).toBe("allow")
    expect(reviewPass.task.status).toBe("needs_human")
    expect(reviewPass.task.body).toBe(longBody)
    expect(reviewPass.task.comments).toHaveLength(4)

    // Invalid contextMode fails closed with INVALID_ARGUMENT
    await expect(
      dcosListUnblockedTasks(
        { role: "executor", actorId: "antigravity-worker", contextMode: "invalid" },
        ws.config,
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })
  })
})
