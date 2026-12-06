import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { CourtBoardStoreError, createCourtBoardStore } from "@/lib/court-board-store"
import type { Comment, CourtBoardItem } from "@/lib/types"

function item(overrides: Partial<CourtBoardItem> = {}): CourtBoardItem {
  return {
    id: "TASK-1",
    threadId: "thread-1",
    fromOfficialId: "works",
    toOfficialId: "censorate",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status: "in_progress",
    title: "Fixture",
    body: "Fixture body",
    createdAt: "2026-08-04T12:00:00+08:00",
    updatedAt: "2026-08-04T12:00:00+08:00",
    comments: [],
    ...overrides,
  }
}

function comment(body: string): Comment {
  return { ts: "2026-08-04T12:00:01+08:00", role: "工部", type: "汇报", body }
}

describe("court board transaction store", () => {
  let root: string
  let filePath: string
  let backupDir: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "dcos-board-store-"))
    filePath = path.join(root, "court_board.json")
    backupDir = path.join(root, "backups")
    await writeFile(filePath, `${JSON.stringify([item()], null, 2)}\n`, "utf8")
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it("serializes concurrent item updates without losing comments", async () => {
    const store = createCourtBoardStore({ filePath, backupDir })
    await Promise.all(["first", "second"].map((body) => store.update(async (items) => {
      await new Promise((resolve) => setTimeout(resolve, body === "first" ? 10 : 0))
      const next = items.map((current) => current.id === "TASK-1"
        ? { ...current, comments: [...(current.comments ?? []), comment(body)] }
        : current)
      return { next, result: undefined }
    })))

    const stored = await store.read()
    expect(stored[0]?.comments?.map((entry) => entry.body)).toEqual(["first", "second"])
  })

  it("serializes a comment append and status update", async () => {
    const store = createCourtBoardStore({ filePath, backupDir })
    await Promise.all([
      store.update((items) => ({
        next: items.map((current) => current.id === "TASK-1"
          ? { ...current, comments: [...(current.comments ?? []), comment("report")] }
          : current),
        result: undefined,
      })),
      store.update((items) => ({
        next: items.map((current) => current.id === "TASK-1"
          ? { ...current, status: "review_pending" as const }
          : current),
        result: undefined,
      })),
    ])

    await expect(store.read()).resolves.toMatchObject([{ status: "review_pending", comments: [{ body: "report" }] }])
  })

  it("atomically appends a review comment and changes status", async () => {
    await writeFile(filePath, `${JSON.stringify([item({ status: "review_pending" })], null, 2)}\n`, "utf8")
    const store = createCourtBoardStore({ filePath, backupDir })
    const approved: Comment = {
      ts: "2026-08-04T12:00:03+08:00",
      role: "御史台（Hermes）",
      type: "审核",
      body: "证据核验通过",
      verdict: "通过",
    }

    const result = await store.appendReviewVerdictAndTransition({ taskId: "TASK-1", comment: approved, nextStatus: "done" })
    expect(result.item.status).toBe("done")
    expect(result.item.updatedAt).toBe(approved.ts)
    expect(result.item.comments?.at(-1)).toEqual(approved)
    await expect(store.read()).resolves.toEqual(result.items)
  })

  it("rolls back both comment and status when the verdict pair is illegal", async () => {
    await writeFile(filePath, `${JSON.stringify([item({ status: "review_pending" })], null, 2)}\n`, "utf8")
    const store = createCourtBoardStore({ filePath, backupDir })
    const before = await readFile(filePath, "utf8")

    await expect(store.appendReviewVerdictAndTransition({
      taskId: "TASK-1",
      comment: { ts: "2026-08-04T12:00:03+08:00", role: "御史台", type: "审核", body: "通过", verdict: "通过" },
      nextStatus: "needs_human",
    })).rejects.toThrow(CourtBoardStoreError)
    await expect(readFile(filePath, "utf8")).resolves.toBe(before)
  })

  it("does not refresh updatedAt when the same verdict is replayed", async () => {
    await writeFile(filePath, `${JSON.stringify([item({ status: "review_pending" })], null, 2)}\n`, "utf8")
    const store = createCourtBoardStore({ filePath, backupDir })
    const idempotencyKey = `TASK-1|${"a".repeat(40)}`
    const review = (ts: string): Comment => ({
      ts,
      role: "御史台",
      type: "审核",
      verdict: "打回",
      body: `需要补证\n幂等键：${idempotencyKey}`,
    })
    const firstTimestamp = "2026-08-04T12:00:03+08:00"

    await store.appendReviewVerdictAndTransition({
      taskId: "TASK-1",
      comment: review(firstTimestamp),
      nextStatus: "review_pending",
      idempotencyKey,
    })
    const replay = await store.appendReviewVerdictAndTransition({
      taskId: "TASK-1",
      comment: review("2026-08-04T12:00:04+08:00"),
      nextStatus: "review_pending",
      idempotencyKey,
    })

    expect(replay.reused).toBe(true)
    expect(replay.item.updatedAt).toBe(firstTimestamp)
    await expect(store.read()).resolves.toMatchObject([{ updatedAt: firstTimestamp }])
  })

  it.each(["通过", "打回"] as const)("deduplicates concurrent %s verdicts inside the board transaction", async (verdict) => {
    await writeFile(filePath, `${JSON.stringify([item({ status: "review_pending" })], null, 2)}\n`, "utf8")
    const store = createCourtBoardStore({ filePath, backupDir })
    const idempotencyKey = `TASK-1|${"a".repeat(40)}`
    const review: Comment = {
      ts: "2026-08-04T12:00:03+08:00",
      role: "御史台",
      type: "审核",
      verdict,
      body: `需要补证\n幂等键：${idempotencyKey}`,
    }
    const nextStatus = verdict === "通过" ? "done" : "review_pending"

    const outcomes = await Promise.all([
      store.appendReviewVerdictAndTransition({
        taskId: "TASK-1",
        comment: review,
        nextStatus,
        idempotencyKey,
      }),
      store.appendReviewVerdictAndTransition({
        taskId: "TASK-1",
        comment: review,
        nextStatus,
        idempotencyKey,
      }),
    ])

    expect(outcomes.map((outcome) => outcome.reused).sort()).toEqual([false, true])
    const stored = await store.read()
    expect(stored[0]?.comments).toHaveLength(1)
  })

  it("allows only one decision when 通过 and 打回 arrive concurrently", async () => {
    await writeFile(filePath, `${JSON.stringify([item({ status: "review_pending" })], null, 2)}\n`, "utf8")
    const store = createCourtBoardStore({ filePath, backupDir })
    const idempotencyKey = `TASK-1|${"a".repeat(40)}`
    const review = (verdict: "通过" | "打回"): Comment => ({
      ts: "2026-08-04T12:00:03+08:00",
      role: "御史台",
      type: "审核",
      verdict,
      body: `${verdict}\n幂等键：${idempotencyKey}`,
    })

    const outcomes = await Promise.allSettled([
      store.appendReviewVerdictAndTransition({
        taskId: "TASK-1",
        comment: review("通过"),
        nextStatus: "done",
        idempotencyKey,
      }),
      store.appendReviewVerdictAndTransition({
        taskId: "TASK-1",
        comment: review("打回"),
        nextStatus: "review_pending",
        idempotencyKey,
      }),
    ])

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1)
    const stored = await store.read()
    expect(stored[0]?.comments).toHaveLength(1)
    expect(["done", "review_pending"]).toContain(stored[0]?.status)
  })

  it.each([
    ["打回", "review_pending", "通过", "done"],
    ["通过", "done", "打回", "review_pending"],
  ] as const)("rejects %s then %s for the same task and head", async (firstVerdict, firstStatus, secondVerdict, secondStatus) => {
    await writeFile(filePath, `${JSON.stringify([item({ status: "review_pending" })], null, 2)}\n`, "utf8")
    const store = createCourtBoardStore({ filePath, backupDir })
    const idempotencyKey = `TASK-1|${"a".repeat(40)}`
    const review = (verdict: "通过" | "打回", ts = "2026-08-04T12:00:03+08:00"): Comment => ({
      ts,
      role: "御史台",
      type: "审核",
      verdict,
      body: `${verdict}\n幂等键：${idempotencyKey}`,
    })

    await store.appendReviewVerdictAndTransition({
      taskId: "TASK-1",
      comment: review(firstVerdict),
      nextStatus: firstStatus,
      idempotencyKey,
    })
    await expect(store.appendReviewVerdictAndTransition({
      taskId: "TASK-1",
      comment: review(secondVerdict, "2026-08-04T12:00:04+08:00"),
      nextStatus: secondStatus,
      idempotencyKey,
    })).rejects.toThrow("同一 taskId + headCommit 已存在相反审核结论。")

    const stored = await store.read()
    expect(stored[0]?.comments).toHaveLength(1)
    expect(stored[0]?.status).toBe(firstStatus)
    expect(stored[0]?.updatedAt).toBe("2026-08-04T12:00:03+08:00")
  })
})
