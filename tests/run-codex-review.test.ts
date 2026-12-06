import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { REJECTION_REASON_OPTIONS } from "@/lib/review/rejection-taxonomy"
import type { CourtBoardItem } from "@/lib/types"
import {
  CodexReviewRunnerError,
  REJECTION_TAXONOMY,
  runCodexReview,
  validateCodexReviewPayload,
} from "@/scripts/run-codex-review"

const tempDirs: string[] = []

async function createTempBoard(items: CourtBoardItem[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dcos-codex-review-"))
  tempDirs.push(dir)
  const boardPath = path.join(dir, "data", "court_board.json")
  await fs.mkdir(path.dirname(boardPath), { recursive: true })
  await fs.writeFile(boardPath, `${JSON.stringify(items, null, 2)}\n`, "utf8")
  return { dir, boardPath }
}

function makeItem(overrides: Partial<CourtBoardItem> & { id: string }): CourtBoardItem {
  return {
    threadId: `thread-${overrides.id}`,
    fromOfficialId: "secretariat",
    toOfficialId: "works",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status: "review_pending",
    title: `审查工单 ${overrides.id}`,
    body: "验收标准：通过全部单测且不越界修改运行态文件。",
    claimedBy: "codex-worker-1",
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

describe("Codex CLI read-only review runner", () => {
  it("keeps rejection taxonomy codes strictly synchronized with lib/review/rejection-taxonomy.ts", () => {
    expect(REJECTION_TAXONOMY.map((item) => item.code)).toEqual(
      REJECTION_REASON_OPTIONS.map((item) => item.code),
    )
  })

  it("rejects malformed or non-JSON review output without polluting court_board.json", async () => {
    const { dir, boardPath } = await createTempBoard([makeItem({ id: "TASK-BAD-JSON" })])
    const beforeRaw = await fs.readFile(boardPath, "utf8")

    const badOutputs = [
      "looks good to me!",
      "{not valid json",
      JSON.stringify({ verdict: "DONE", reasonCodes: [], findings: [] }),
      JSON.stringify({ verdict: "REJECT", reasonCodes: [], findings: [] }),
      JSON.stringify({ verdict: "REJECT", reasonCodes: ["bogus_code"], findings: [] }),
      JSON.stringify({ verdict: "PASS", reasonCodes: ["scope_drift"], findings: [] }),
      JSON.stringify({
        verdict: "REJECT",
        reasonCodes: ["regression"],
        findings: [{ file: "a.ts", line: -1, severity: "high", issue: "bad line" }],
      }),
    ]

    for (const raw of badOutputs) {
      expect(() => validateCodexReviewPayload(raw)).toThrow(CodexReviewRunnerError)
      await expect(
        runCodexReview(
          { taskId: "TASK-BAD-JSON", reviewerId: "codex-yushitai" },
          {
            cwd: dir,
            boardPath,
            collectGitDiff: async () => ({ effectiveBase: "master", statusText: "M a.ts", diffText: "+line" }),
            invokeCodex: async () => ({ stdout: raw, stderr: "" }),
          },
        ),
      ).rejects.toMatchObject({ code: "INVALID_REVIEW_JSON" })
    }

    const afterRaw = await fs.readFile(boardPath, "utf8")
    expect(afterRaw).toBe(beforeRaw)
  })

  it("fails gracefully on missing codex binary or timeout without touching court_board.json", async () => {
    const { dir, boardPath } = await createTempBoard([makeItem({ id: "TASK-ENV-ERR" })])
    const beforeRaw = await fs.readFile(boardPath, "utf8")

    // Missing binary
    await expect(
      runCodexReview(
        {
          taskId: "TASK-ENV-ERR",
          reviewerId: "codex-yushitai",
          codexBin: "nonexistent-codex-binary-xyz-99999",
        },
        {
          cwd: dir,
          boardPath,
          collectGitDiff: async () => ({ effectiveBase: "master", statusText: "", diffText: "+x" }),
        },
      ),
    ).rejects.toMatchObject({ code: "CODEX_NOT_FOUND" })

    // Timeout
    await expect(
      runCodexReview(
        { taskId: "TASK-ENV-ERR", reviewerId: "codex-yushitai", timeoutMs: 200 },
        {
          cwd: dir,
          boardPath,
          collectGitDiff: async () => ({ effectiveBase: "master", statusText: "", diffText: "+x" }),
          invokeCodex: async () => {
            throw new CodexReviewRunnerError("CODEX_TIMEOUT", "codex exec 审查超时")
          },
        },
      ),
    ).rejects.toMatchObject({ code: "CODEX_TIMEOUT" })

    expect(await fs.readFile(boardPath, "utf8")).toBe(beforeRaw)
  })

  it("writes PASS review back as needs_human (never auto-done) and writes REJECT with taxonomy codes", async () => {
    const { dir, boardPath } = await createTempBoard([
      makeItem({ id: "TASK-PASS-1", status: "review_pending", claimedBy: "codex-worker-1" }),
      makeItem({ id: "TASK-REJ-1", status: "review_pending", claimedBy: "codex-worker-1" }),
    ])

    const passResult = await runCodexReview(
      { taskId: "TASK-PASS-1", reviewerId: "codex-yushitai" },
      {
        cwd: dir,
        boardPath,
        now: () => new Date("2026-12-04T03:00:00.000Z"),
        collectGitDiff: async () => ({ effectiveBase: "master", statusText: "M lib/a.ts", diffText: "+ok" }),
        invokeCodex: async () => ({
          stdout: JSON.stringify({ verdict: "PASS", reasonCodes: [], findings: [] }),
          stderr: "",
        }),
      },
    )
    expect(passResult.status).toBe("needs_human")
    expect(passResult.status).not.toBe("done")
    expect(passResult.requiresHumanConfirmation).toBe(true)

    const rejectResult = await runCodexReview(
      { taskId: "TASK-REJ-1", reviewerId: "codex-yushitai" },
      {
        cwd: dir,
        boardPath,
        now: () => new Date("2026-12-04T03:05:00.000Z"),
        collectGitDiff: async () => ({ effectiveBase: "master", statusText: "M lib/b.ts", diffText: "+bug" }),
        invokeCodex: async () => ({
          stdout: JSON.stringify({
            verdict: "REJECT",
            reasonCodes: ["invariant_violation"],
            findings: [
              { file: "lib/b.ts", line: 18, severity: "critical", issue: "越权修改 memory/approved/" },
            ],
          }),
          stderr: "",
        }),
      },
    )
    expect(rejectResult.status).toBe("in_progress")
    expect(rejectResult.review.reasonCodes).toEqual(["invariant_violation"])

    const persisted = JSON.parse(await fs.readFile(boardPath, "utf8")) as CourtBoardItem[]
    const passedItem = persisted.find((item) => item.id === "TASK-PASS-1")
    const rejectedItem = persisted.find((item) => item.id === "TASK-REJ-1")

    expect(passedItem?.status).toBe("needs_human")
    expect(passedItem?.comments?.at(-1)?.verdict).toBe("通过")
    expect(rejectedItem?.status).toBe("in_progress")
    expect(rejectedItem?.comments?.at(-1)?.verdict).toBe("打回")
    expect(rejectedItem?.comments?.at(-1)?.body).toContain("[封驳:invariant_violation 触犯冻结不变量]")
  })

  it("blocks self-review when reviewerId matches task claimedBy", async () => {
    const { dir, boardPath } = await createTempBoard([
      makeItem({ id: "TASK-SELF", claimedBy: "codex-worker-1" }),
    ])

    await expect(
      runCodexReview(
        { taskId: "TASK-SELF", reviewerId: "codex-worker-1" },
        {
          cwd: dir,
          boardPath,
          collectGitDiff: async () => {
            throw new Error("should not reach git diff on self-review")
          },
        },
      ),
    ).rejects.toMatchObject({ code: "SELF_REVIEW_FORBIDDEN" })
  })

  it("rejects unsafe baseRef flags and prevents TOCTOU overwrite when board changes during Codex run", async () => {
    const { dir, boardPath } = await createTempBoard([
      makeItem({ id: "TASK-TOCTOU-MERGE", status: "review_pending", comments: [] }),
      makeItem({ id: "TASK-TOCTOU-DONE", status: "review_pending", comments: [] }),
    ])

    // 1. Unsafe baseRef starting with '-' is rejected before git/codex
    await expect(
      runCodexReview(
        { taskId: "TASK-TOCTOU-MERGE", base: "--git-dir", reviewerId: "codex-yushitai" },
        { cwd: dir, boardPath },
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })

    // 2. Concurrent comment added while Codex runs is preserved (merged into latestTask)
    const merged = await runCodexReview(
      { taskId: "TASK-TOCTOU-MERGE", reviewerId: "codex-yushitai" },
      {
        cwd: dir,
        boardPath,
        collectGitDiff: async () => ({ effectiveBase: "master", statusText: "M a.ts", diffText: "+x" }),
        invokeCodex: async () => {
          const live = JSON.parse(await fs.readFile(boardPath, "utf8")) as CourtBoardItem[]
          live[0]!.comments = [
            ...(live[0]!.comments ?? []),
            { ts: "2026-12-05T10:00:00+08:00", role: "中书令", type: "提醒", body: "并发新增评论不可丢失" },
          ]
          await fs.writeFile(boardPath, `${JSON.stringify(live, null, 2)}\n`, "utf8")
          return { stdout: JSON.stringify({ verdict: "PASS", reasonCodes: [], findings: [] }), stderr: "" }
        },
      },
    )
    expect(merged.status).toBe("needs_human")
    const savedAfterMerge = JSON.parse(await fs.readFile(boardPath, "utf8")) as CourtBoardItem[]
    expect(savedAfterMerge[0]!.comments?.some((c) => c.body === "并发新增评论不可丢失")).toBe(true)
    expect(savedAfterMerge[0]!.comments?.at(-1)?.type).toBe("审核")

    // 3. Concurrent transition to done while Codex runs is rejected without clobbering done state
    await expect(
      runCodexReview(
        { taskId: "TASK-TOCTOU-DONE", reviewerId: "codex-yushitai" },
        {
          cwd: dir,
          boardPath,
          collectGitDiff: async () => ({ effectiveBase: "master", statusText: "M a.ts", diffText: "+x" }),
          invokeCodex: async () => {
            const live = JSON.parse(await fs.readFile(boardPath, "utf8")) as CourtBoardItem[]
            live[1]!.status = "done"
            await fs.writeFile(boardPath, `${JSON.stringify(live, null, 2)}\n`, "utf8")
            return { stdout: JSON.stringify({ verdict: "PASS", reasonCodes: [], findings: [] }), stderr: "" }
          },
        },
      ),
    ).rejects.toMatchObject({ code: "STATE_CONFLICT" })

    const savedAfterDrift = JSON.parse(await fs.readFile(boardPath, "utf8")) as CourtBoardItem[]
    expect(savedAfterDrift[1]!.status).toBe("done")
  })
})
