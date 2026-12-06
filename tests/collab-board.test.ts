import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createCollabDiffGetHandler } from "@/app/api/collab/diff/handler"
import { POST as dryRunPost } from "@/app/api/collab/dry-run/route"
import { createCollabSignoffPostHandler } from "@/app/api/collab/signoff/handler"
import {
  buildCollabBoardSnapshot,
  buildDispatchPackPrompt,
  executeHumanSignoff,
  HumanSignoffError,
  VERIFIED_HUMAN_SIGNOFF_PROOF,
} from "@/lib/collab-board"
import { createCourtBoardStore } from "@/lib/court-board-store"
import type { CourtBoardItem } from "@/lib/types"

const tempDirs: string[] = []

async function createTempFixture(items: CourtBoardItem[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dcos-collab-board-"))
  tempDirs.push(root)
  const boardPath = path.join(root, "data", "court_board.json")
  const memoryInboxDir = path.join(root, "memory", "inbox")
  const memoryApprovedDir = path.join(root, "memory", "approved")
  await fs.mkdir(path.dirname(boardPath), { recursive: true })
  await fs.mkdir(memoryInboxDir, { recursive: true })
  await fs.mkdir(memoryApprovedDir, { recursive: true })
  await fs.writeFile(boardPath, `${JSON.stringify(items, null, 2)}\n`, "utf8")
  const store = createCourtBoardStore({ filePath: boardPath })
  return { root, boardPath, memoryInboxDir, memoryApprovedDir, store }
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
    title: `协同工单 ${overrides.id}`,
    body: `验收标准：完成 ${overrides.id}。`,
    createdAt: "2026-12-04T09:00:00+08:00",
    updatedAt: "2026-12-04T09:00:00+08:00",
    ...overrides,
  }
}

afterEach(async () => {
  vi.unstubAllEnvs()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

describe("DCOS multi-agent collab board snapshot & human sign-off", () => {
  it("builds a strictly read-only snapshot across 4 columns, filters blockedBy, and reads memory/inbox drafts", async () => {
    const fx = await createTempFixture([
      makeItem({ id: "T-DONE", status: "done" }),
      makeItem({ id: "T-READY", status: "open", blockedBy: ["T-DONE"] }),
      makeItem({ id: "T-BLOCKED", status: "open", blockedBy: ["T-READY"] }),
      makeItem({ id: "T-EXEC", status: "in_progress", claimedBy: "antigravity-worker", claimedAt: "2026-12-04T10:00:00+08:00" }),
      makeItem({
        id: "T-SIGN",
        status: "needs_human",
        claimedBy: "antigravity-worker",
        lastReview: {
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
          reviewerId: "codex-yushitai",
          reviewedAt: "2026-12-04T10:15:00+08:00",
          requiresHumanConfirmation: true,
        },
      }),
    ])
    await fs.writeFile(
      path.join(fx.memoryInboxDir, "2026-12-04-collab-note.md"),
      [
        "---",
        '来源: "TASK-COLLAB-1"',
        '建议归入: "governance.md"',
        '写入角色: "executor"',
        '写入者: "antigravity-worker"',
        "生成日期: 2026-12-04",
        "---",
        "",
        "# 协同看板治理沉淀",
        "",
        "结案权必须留在人类操作员侧。",
      ].join("\n"),
      "utf8",
    )

    const beforeBoard = await fs.readFile(fx.boardPath, "utf8")
    const snapshot = await buildCollabBoardSnapshot({
      boardPath: fx.boardPath,
      memoryInboxDir: fx.memoryInboxDir,
    })

    expect(snapshot.columns.ready.map((i) => i.id)).toEqual(["T-READY"])
    expect(snapshot.columns.inProgress.map((i) => i.id)).toEqual(["T-EXEC"])
    expect(snapshot.columns.reviewAndSignoff.map((i) => i.id)).toEqual(["T-SIGN"])
    expect(snapshot.columns.done.map((i) => i.id)).toEqual(["T-DONE"])
    expect(snapshot.blockedCount).toBe(1)
    expect(snapshot.inbox.humanSignoffItems.map((i) => i.id)).toEqual(["T-SIGN"])
    expect(snapshot.inbox.memoryDrafts).toHaveLength(1)
    expect(snapshot.inbox.memoryDrafts[0]?.title).toBe("协同看板治理沉淀")
    expect(snapshot.inbox.totalCount).toBe(2)

    const prompt = buildDispatchPackPrompt(snapshot.columns.ready[0]!)
    expect(prompt).toContain("DCOS_TASK_CONTEXT_V1")
    expect(prompt).toContain("taskId: T-READY")

    expect(await fs.readFile(fx.boardPath, "utf8")).toBe(beforeBoard)
    expect(await fs.readdir(fx.memoryApprovedDir)).toEqual([])
  })

  it("enforces unforgeable server human sign-off proof and blocks unreviewed or REJECTed auto-done", async () => {
    const fx = await createTempFixture([
      makeItem({ id: "T-UNREVIEWED", status: "in_progress", claimedBy: "antigravity-worker" }),
      makeItem({
        id: "T-REJECTED",
        status: "review_pending",
        claimedBy: "antigravity-worker",
        lastReview: {
          verdict: "REJECT",
          reasonCodes: ["regression"],
          findings: [{ file: "a.ts", line: 10, severity: "high", issue: "回归缺陷" }],
          reviewerId: "codex-yushitai",
          reviewedAt: "2026-12-04T10:15:00+08:00",
          requiresHumanConfirmation: true,
        },
      }),
      makeItem({
        id: "T-PASS-READY",
        status: "needs_human",
        claimedBy: "antigravity-worker",
        lastReview: {
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
          reviewerId: "codex-yushitai",
          reviewedAt: "2026-12-04T10:20:00+08:00",
          requiresHumanConfirmation: true,
        },
      }),
    ])

    // 1. Missing or forged proof must fail closed with 403
    await expect(
      executeHumanSignoff({ taskId: "T-PASS-READY", action: "approve_done" }, null, fx.store),
    ).rejects.toMatchObject({ code: "HUMAN_SIGNOFF_FORBIDDEN", status: 403 })

    await expect(
      executeHumanSignoff(
        { taskId: "T-PASS-READY", action: "approve_done" },
        { proof: Symbol("forged") as unknown as typeof VERIFIED_HUMAN_SIGNOFF_PROOF },
        fx.store,
      ),
    ).rejects.toMatchObject({ code: "HUMAN_SIGNOFF_FORBIDDEN", status: 403 })

    const validAuth = { proof: VERIFIED_HUMAN_SIGNOFF_PROOF, operatorLabel: "中书令" } as const

    // 2. Unreviewed or REJECTed task cannot be approved to done
    await expect(
      executeHumanSignoff({ taskId: "T-UNREVIEWED", action: "approve_done" }, validAuth, fx.store),
    ).rejects.toMatchObject({ code: "REVIEW_REQUIRED", status: 409 })

    await expect(
      executeHumanSignoff({ taskId: "T-REJECTED", action: "approve_done" }, validAuth, fx.store),
    ).rejects.toThrow(HumanSignoffError)

    // 3. Valid human approval transitions needs_human -> done
    const approved = await executeHumanSignoff(
      { taskId: "T-PASS-READY", action: "approve_done", note: "核验 diff 无误" },
      validAuth,
      fx.store,
    )
    expect(approved.nextStatus).toBe("done")
    expect(approved.item.status).toBe("done")

    // 4. Human return_in_progress on review_pending moves back to in_progress
    const returned = await executeHumanSignoff(
      { taskId: "T-REJECTED", action: "return_in_progress", note: "修复回归" },
      validAuth,
      fx.store,
    )
    expect(returned.nextStatus).toBe("in_progress")
  })

  it("blocks unauthorized /api/collab/diff reads before invoking git diff", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "test-operator-secret")
    vi.stubEnv("DCOS_API_KEY", "test-api-secret")
    const collectDiffSpy = vi.fn(async () => ({
      baseRef: "master",
      stat: "",
      statusShort: "",
      files: [],
      truncatedFilesCount: 0,
      totalFilesCount: 0,
      empty: true,
    }))
    const diffGet = createCollabDiffGetHandler(collectDiffSpy)

    // Anonymous request with spoofed Host: localhost is rejected with 401
    const unauthDiff = new NextRequest("http://localhost:3000/api/collab/diff?base=master", {
      headers: { host: "localhost:3000" },
    })
    const unauthRes = await diffGet(unauthDiff)
    expect(unauthRes.status).toBe(401)
    expect(collectDiffSpy).not.toHaveBeenCalled()

    // Authenticated browser cookie succeeds
    const authDiff = new NextRequest("http://localhost:3000/api/collab/diff?base=master", {
      headers: { cookie: "dcos_write_token=test-operator-secret" },
    })
    const authRes = await diffGet(authDiff)
    expect(authRes.status).toBe(200)
    expect(collectDiffSpy).toHaveBeenCalledOnce()
  })

  it("blocks /api/collab/signoff with 403 when called with generic DCOS_WRITE_TOKEN or unisolated secret, and succeeds only with dedicated human credential", async () => {
    const fx = await createTempFixture([
      makeItem({
        id: "T-SIGN-API",
        status: "needs_human",
        claimedBy: "antigravity-worker",
        lastReview: {
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
          reviewerId: "codex-yushitai",
          reviewedAt: "2026-12-04T10:20:00+08:00",
          requiresHumanConfirmation: true,
        },
      }),
    ])
    const signoffPost = createCollabSignoffPostHandler(fx.store)

    vi.stubEnv("DCOS_WRITE_TOKEN", "shared-agent-write-token")
    vi.stubEnv("DCOS_API_KEY", "agent-api-key")

    // Case 1: DCOS_HUMAN_SIGNOFF_TOKEN missing -> 403 even with DCOS_WRITE_TOKEN
    const missingSecretReq = new NextRequest("http://localhost:3000/api/collab/signoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-token": "shared-agent-write-token",
      },
      body: JSON.stringify({ taskId: "T-SIGN-API", action: "approve_done" }),
    })
    expect((await signoffPost(missingSecretReq)).status).toBe(403)

    // Case 2: DCOS_HUMAN_SIGNOFF_TOKEN reuses DCOS_WRITE_TOKEN (not isolated) -> 403
    vi.stubEnv("DCOS_HUMAN_SIGNOFF_TOKEN", "shared-agent-write-token")
    const nonIsolatedReq = new NextRequest("http://localhost:3000/api/collab/signoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-human-signoff-token": "shared-agent-write-token",
      },
      body: JSON.stringify({ taskId: "T-SIGN-API", action: "approve_done" }),
    })
    expect((await signoffPost(nonIsolatedReq)).status).toBe(403)

    // Case 3: Isolated DCOS_HUMAN_SIGNOFF_TOKEN configured, but Agent calls with generic DCOS_WRITE_TOKEN (header + cookie + spoofed body) -> 403
    vi.stubEnv("DCOS_HUMAN_SIGNOFF_TOKEN", "independent-human-only-secret")
    const agentAttemptReq = new NextRequest("http://localhost:3000/api/collab/signoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-token": "shared-agent-write-token",
        cookie: "dcos_write_token=shared-agent-write-token",
      },
      body: JSON.stringify({
        taskId: "T-SIGN-API",
        action: "approve_done",
        confirmedByHuman: true,
        actorRole: "human",
      }),
    })
    expect((await signoffPost(agentAttemptReq)).status).toBe(403)

    // Case 4: Valid human credential BUT spoofed client identity fields in body -> 400 rejected
    const spoofedBodyReq = new NextRequest("http://localhost:3000/api/collab/signoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-human-signoff-token": "independent-human-only-secret",
      },
      body: JSON.stringify({
        taskId: "T-SIGN-API",
        action: "approve_done",
        confirmedByHuman: true,
      }),
    })
    expect((await signoffPost(spoofedBodyReq)).status).toBe(400)

    // Case 5: Valid isolated human credential + clean body -> 200 Done
    const validHumanReq = new NextRequest("http://localhost:3000/api/collab/signoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-human-signoff-token": "independent-human-only-secret",
      },
      body: JSON.stringify({
        taskId: "T-SIGN-API",
        action: "approve_done",
        note: "人工终审通过",
      }),
    })
    const okRes = await signoffPost(validHumanReq)
    expect(okRes.status).toBe(200)
    const okJson = (await okRes.json()) as { ok: boolean; nextStatus: string }
    expect(okJson).toMatchObject({ ok: true, nextStatus: "done" })

    // Also verify dry-run still fails closed without auth
    const unauthDryRun = new NextRequest("http://localhost:3000/api/collab/dry-run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: "T-SIGN-API" }),
    })
    expect((await dryRunPost(unauthDryRun)).status).toBe(401)

    // Dry-run rejects flag-like baseRef with 400
    const badBaseDryRun = new NextRequest("http://localhost:3000/api/collab/dry-run", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-token": "shared-agent-write-token",
      },
      body: JSON.stringify({ taskId: "T-SIGN-API", base: "--git-dir" }),
    })
    expect((await dryRunPost(badBaseDryRun)).status).toBe(400)

    // LOCAL MVP human decision route rejects generic DCOS_WRITE_TOKEN with 403
    const { handleDecisionPost } = await import("@/app/api/human-intent-local-mvp/[runId]/decision/route")
    const agentDecisionReq = new NextRequest("http://localhost:3000/api/human-intent-local-mvp/run-1/decision", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dcos-token": "shared-agent-write-token",
        "x-dcos-operator": "spoofed_human",
      },
      body: JSON.stringify({ decision: "approve" }),
    })
    const agentDecisionRes = await handleDecisionPost(agentDecisionReq, Promise.resolve({ runId: "run-1" }))
    expect(agentDecisionRes.status).toBe(403)
  })
})
