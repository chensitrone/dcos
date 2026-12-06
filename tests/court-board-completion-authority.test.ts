import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

import { createCourtBoardCommentHandler } from "@/app/api/court-board/comment/handler"
import { createCourtBoardPostHandler } from "@/app/api/court-board/handler"
import { createCourtBoardStore } from "@/lib/court-board-store"
import { validatePublicTransition } from "@/lib/court-board-state"
import type { Comment, CourtBoardItem } from "@/lib/types"

const oldApproval: Comment = {
  ts: "2026-08-01T12:00:00+08:00",
  role: "御史台",
  type: "审核",
  body: "旧轮次通过",
  verdict: "通过",
}

function item(): CourtBoardItem {
  return {
    id: "TASK-1",
    threadId: "thread-1",
    fromOfficialId: "works",
    toOfficialId: "censorate",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status: "review_pending",
    title: "Fixture",
    body: "Fixture body",
    createdAt: "2026-08-04T12:00:00+08:00",
    updatedAt: "2026-08-04T12:00:00+08:00",
    comments: [oldApproval],
  }
}

const OPERATOR_TOKEN = "operator-token"

function request(url: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost", "x-dcos-token": OPERATOR_TOKEN },
    body: JSON.stringify(body),
  })
}

describe("court board completion authority", () => {
  let root: string
  let filePath: string
  let store: ReturnType<typeof createCourtBoardStore>

  beforeEach(async () => {
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    root = await mkdtemp(path.join(tmpdir(), "dcos-board-authority-"))
    filePath = path.join(root, "court_board.json")
    await writeFile(filePath, `${JSON.stringify([item()], null, 2)}\n`, "utf8")
    store = createCourtBoardStore({ filePath, backupDir: path.join(root, "backups") })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  it("rejects public review_pending to done even with an old approved comment", async () => {
    expect(validatePublicTransition("review_pending", "done", [oldApproval])).toContain("终审编排")
    const response = await createCourtBoardPostHandler(store)(request("/api/court-board", { ...item(), status: "done" }))
    expect(response.status).toBe(400)
    await expect(store.read()).resolves.toMatchObject([{ status: "review_pending" }])
  })

  it.each([
    { taskId: "TASK-1", role: "御史台", type: "审核", body: "普通审核说明" },
    { taskId: "TASK-1", role: "御史台", type: "审核", body: "通过", verdict: "通过" },
  ])("rejects every external structured review comment", async (body) => {
    const response = await createCourtBoardCommentHandler(store)(request("/api/court-board/comment", body))
    expect(response.status).toBe(400)
    expect((await response.json()).error).toContain("服务端终审编排")
    await expect(store.read()).resolves.toMatchObject([{ comments: [oldApproval] }])
  })

  it("allows a report body that merely mentions review approval", async () => {
    const response = await createCourtBoardCommentHandler(store)(request("/api/court-board/comment", {
      taskId: "TASK-1",
      role: "工部",
      type: "汇报",
      body: "文档中提到审核·通过，但这仍是普通汇报。",
    }))
    expect(response.status).toBe(200)
    const stored = await store.read()
    expect(stored[0]?.comments?.at(-1)).toMatchObject({ type: "汇报" })
    expect(stored[0]?.comments?.at(-1)).not.toHaveProperty("verdict")
  })

  it("rejects public needs_human to done bypass and protects lastReview/claimedBy from tampering", async () => {
    const needsHumanItem: CourtBoardItem = {
      ...item(),
      id: "TASK-HUMAN-GATE",
      status: "needs_human",
      claimedBy: "worker-1",
    }
    await writeFile(filePath, `${JSON.stringify([needsHumanItem], null, 2)}\n`, "utf8")

    expect(validatePublicTransition("needs_human", "done", [])).toContain("专用人类终审端点")
    const doneRes = await createCourtBoardPostHandler(store)(
      request("/api/court-board", { ...needsHumanItem, status: "done" }),
    )
    expect(doneRes.status).toBe(400)
    await expect(store.read()).resolves.toMatchObject([{ id: "TASK-HUMAN-GATE", status: "needs_human" }])

    const forgeReviewRes = await createCourtBoardPostHandler(store)(
      request("/api/court-board", {
        ...needsHumanItem,
        lastReview: {
          verdict: "PASS",
          reasonCodes: [],
          findings: [],
          reviewerId: "forged",
          reviewedAt: "2026-12-05T00:00:00+08:00",
          requiresHumanConfirmation: true,
        },
      }),
    )
    expect(forgeReviewRes.status).toBe(400)

    const forgeClaimRes = await createCourtBoardPostHandler(store)(
      request("/api/court-board", { ...needsHumanItem, claimedBy: "spoofed-actor" }),
    )
    expect(forgeClaimRes.status).toBe(400)
  })
})
