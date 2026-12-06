import { NextRequest } from "next/server"
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createManualVerdictHandler } from "@/app/api/court-board/manual-verdict/handler"
import {
  createManualVerdictEvidenceDigest,
  createManualVerdictService,
  createDefaultManualVerdictDeps,
  ManualVerdictError,
  type ManualVerdictDeps,
  type ManualVerdictInput,
} from "@/lib/review/manual-verdict"
import { createCourtBoardStore, CourtBoardStoreError } from "@/lib/court-board-store"
import type { Comment, CourtBoardItem, CourtBoardStatus } from "@/lib/types"

const OPERATOR_TOKEN = "operator-token"
const execFileAsync = promisify(execFile)

function request(pathname: string, options: { body?: unknown; token?: string; cookie?: string } = {}): NextRequest {
  const headers = new Headers()
  if (options.body !== undefined) headers.set("content-type", "application/json")
  if (options.token) headers.set("x-dcos-token", options.token)
  if (options.cookie) {
    headers.set("cookie", options.cookie)
    headers.set("origin", "http://localhost")
  }
  return new NextRequest(`http://localhost${pathname}`, {
    method: "POST",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
}

const HEAD = "3".repeat(40)
const BASE = "1".repeat(40)
const CASE_HEAD = "ab".repeat(20)
const UPPER_CASE_HEAD = CASE_HEAD.toUpperCase()

function reviewPendingItem(overrides: Partial<CourtBoardItem> = {}): CourtBoardItem {
  return {
    id: "DCOS-DASHI-PILOT-1",
    threadId: "thread-1",
    fromOfficialId: "工部/Codex",
    toOfficialId: "御史台",
    type: "task",
    project: "DCOS",
    projectId: "digital-court-os",
    status: "review_pending",
    title: "dashi-taskboard 旁车式接入 DCOS 试点",
    body: "目标",
    createdAt: "2026-08-11T12:44:52+08:00",
    updatedAt: "2026-08-11T12:51:30+08:00",
    comments: [],
    ...overrides,
  }
}

function makeDeps(overrides: Partial<ManualVerdictDeps> = {}): ManualVerdictDeps {
  return {
    boardStore: {
      read: vi.fn(async () => [reviewPendingItem()]),
      update: vi.fn(),
      appendReviewVerdictAndTransition: vi.fn(async ({ comment, nextStatus }) => {
        const item = {
          ...reviewPendingItem(),
          status: nextStatus,
          comments: [comment],
        }
        return { item, items: [item], reused: false }
      }),
    },
    resolveProjectRoot: vi.fn(() => "C:\\repo"),
    resolveTaskRange: vi.fn(async () => ({
      baseCommit: BASE,
      commits: [
        { hash: "2".repeat(40), subject: "feat: 建立 dashi 单向桥接契约 [DCOS-DASHI-PILOT-1]" },
        { hash: HEAD, subject: "chore: 交审 dashi 桥接试点 [DCOS-DASHI-PILOT-1]" },
      ],
    })),
    collectEvidence: vi.fn(async (_root, range) => ({
      ...range,
      schemaVersion: "dcos.manual-verdict.evidence.v1",
      gitRange: `${range.baseCommit}..${range.headCommit}`,
      files: 3,
      additions: 120,
      deletions: 10,
      changedFiles: ["lib/types.ts", "lib/dashi-bridge.ts", "tests/dashi-bridge.test.ts"],
      rawDiffSha256: "a".repeat(64),
      evidenceSha256: "b".repeat(64),
    })),
    now: () => new Date("2026-08-11T13:00:00+08:00"),
    ...overrides,
  }
}

const validBody: ManualVerdictInput = {
  taskId: "DCOS-DASHI-PILOT-1",
  headCommit: HEAD,
  verdict: "通过",
  role: "御史台",
  body: "单向主账边界、状态映射与完成权保护符合要求。",
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("manual-verdict route 鉴权与写开关", () => {
  it("未携带操作员 token 返回 401", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const response = await createManualVerdictHandler()(request("/api/court-board/manual-verdict", { body: validBody }))
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ code: "manual-verdict-operator-denied" })
  })

  it("操作员 token 未配置返回 503", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", undefined)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const response = await createManualVerdictHandler()(request("/api/court-board/manual-verdict", {
      body: validBody,
      token: OPERATOR_TOKEN,
    }))
    expect(response.status).toBe(503)
  })

  it("写开关未开启返回 503（RULE-WRITE-001）", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", undefined)
    const response = await createManualVerdictHandler()(request("/api/court-board/manual-verdict", {
      body: validBody,
      token: OPERATOR_TOKEN,
    }))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: "manual-verdict-write-disabled" })
  })
})

describe("manual-verdict route 请求体白名单", () => {
  it("拒绝未知字段（含 nextStatus 与自报证据）", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const response = await createManualVerdictHandler()(request("/api/court-board/manual-verdict", {
      body: { ...validBody, nextStatus: "done", evidence: "自报证据" },
      token: OPERATOR_TOKEN,
    }))
    expect(response.status).toBe(400)
    const json = await response.json()
    expect(json.code).toBe("manual-verdict-body-invalid")
    expect(json.error).toContain("nextStatus")
  })

  it("缺少必填字段返回 400", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const { body, ...missing } = validBody
    void body
    const response = await createManualVerdictHandler()(request("/api/court-board/manual-verdict", {
      body: missing,
      token: OPERATOR_TOKEN,
    }))
    expect(response.status).toBe(400)
  })

  it("非 JSON body 返回 400", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const malformed = new NextRequest("http://localhost/api/court-board/manual-verdict", {
      method: "POST",
      headers: { "x-dcos-token": OPERATOR_TOKEN },
      body: "{",
    })
    const response = await createManualVerdictHandler()(malformed)
    expect(response.status).toBe(400)
  })
})

describe("manual-verdict service 输入校验", () => {
  it("headCommit 非 40 位 hash 返回 400", async () => {
    const service = createManualVerdictService(makeDeps())
    await expect(service.ingest({ ...validBody, headCommit: "abc" })).rejects.toMatchObject({
      code: "manual-verdict-invalid",
      status: 400,
    })
  })

  it("verdict 非枚举返回 400", async () => {
    const service = createManualVerdictService(makeDeps())
    await expect(
      service.ingest({ ...validBody, verdict: "拒绝" as NonNullable<Comment["verdict"]> }),
    ).rejects.toMatchObject({
      code: "manual-verdict-invalid",
      status: 400,
    })
  })

  it("拒绝调用方在 body 伪造幂等键", async () => {
    const service = createManualVerdictService(makeDeps())
    await expect(service.ingest({ ...validBody, body: "结论\n幂等键：伪造" })).rejects.toMatchObject({
      code: "manual-verdict-invalid",
      status: 400,
    })
  })
})

describe("manual-verdict service 状态守卫", () => {
  it("仅接受 review_pending 工单（非该状态 409）", async () => {
    const deps = makeDeps({
      boardStore: {
        ...makeDeps().boardStore,
        read: vi.fn(async () => [reviewPendingItem({ status: "done" })]),
      },
    })
    const service = createManualVerdictService(deps)
    await expect(service.ingest(validBody)).rejects.toMatchObject({ code: "manual-verdict-state", status: 409 })
  })

  it("工单不存在返回 404", async () => {
    const deps = makeDeps({
      boardStore: { ...makeDeps().boardStore, read: vi.fn(async () => []) },
    })
    const service = createManualVerdictService(deps)
    await expect(service.ingest(validBody)).rejects.toMatchObject({ code: "manual-verdict-not-found", status: 404 })
  })
})

describe("manual-verdict service 服务端重算证据", () => {
  it("从历史 headCommit 反推连续任务提交范围并计算 diff 摘要", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dcos-manual-verdict-git-"))
    try {
      const git = (...args: string[]) => execFileAsync("git", ["-C", root, ...args], { windowsHide: true })
      await git("init")
      await git("config", "user.email", "dcos@example.test")
      await git("config", "user.name", "DCOS Test")
      const filePath = path.join(root, "value.txt")
      await writeFile(filePath, "base\n", "utf8")
      await git("add", "value.txt")
      await git("commit", "-m", "chore: base")
      const baseCommit = String((await git("rev-parse", "HEAD")).stdout).trim()

      await writeFile(filePath, "base\nfirst\n", "utf8")
      await git("add", "value.txt")
      await git("commit", "-m", "feat: first [TASK-1]")
      await writeFile(filePath, "base\nfirst\nsecond\n", "utf8")
      await git("add", "value.txt")
      await git("commit", "-m", "chore: second [TASK-1]")
      const headCommit = String((await git("rev-parse", "HEAD")).stdout).trim()
      await writeFile(path.join(root, "after.txt"), "after\n", "utf8")
      await git("add", "after.txt")
      await git("commit", "-m", "chore: later unrelated work")

      const deps = createDefaultManualVerdictDeps()
      const range = await deps.resolveTaskRange(root, "TASK-1", headCommit)
      expect(range.baseCommit).toBe(baseCommit)
      expect(range.commits.map((commit) => commit.subject)).toEqual([
        "feat: first [TASK-1]",
        "chore: second [TASK-1]",
      ])
      const evidence = await deps.collectEvidence(root, {
        taskId: "TASK-1",
        projectId: "digital-court-os",
        ...range,
        headCommit,
      })
      expect(evidence).toMatchObject({ baseCommit, headCommit, files: 1, additions: 2, deletions: 0 })
      expect(evidence.changedFiles).toEqual(["value.txt"])
      expect(evidence.rawDiffSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(evidence.evidenceSha256).toMatch(/^[0-9a-f]{64}$/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)

  it("headCommit 在仓库中不存在返回 422", async () => {
    const deps = makeDeps({
      resolveTaskRange: vi.fn(async () => {
        throw new ManualVerdictError(
          "manual-verdict-evidence",
          422,
          "headCommit 不存在",
        )
      }),
    })
    const service = createManualVerdictService(deps)
    await expect(service.ingest(validBody)).rejects.toMatchObject({ code: "manual-verdict-evidence", status: 422 })
  })

  it("提交范围未含任务标记返回 422", async () => {
    const deps = makeDeps({
      resolveTaskRange: vi.fn(async () => {
        throw new ManualVerdictError(
          "manual-verdict-evidence",
          422,
          "任务标记缺失",
        )
      }),
    })
    const service = createManualVerdictService(deps)
    await expect(service.ingest(validBody)).rejects.toMatchObject({ code: "manual-verdict-evidence", status: 422 })
  })

  it("通过 verdict 映射到 done，评论含服务端重算证据与幂等键", async () => {
    const deps = makeDeps()
    const service = createManualVerdictService(deps)
    const outcome = await service.ingest(validBody)
    if (outcome.reused) throw new Error("预期首次提交 reused=false")
    expect(outcome.item.status).toBe("done")
    expect(outcome.comment.type).toBe("审核")
    expect(outcome.comment.verdict).toBe("通过")
    expect(outcome.comment.body).toContain(`headCommit：${HEAD}`)
    expect(outcome.comment.body).toContain(`baseCommit：${BASE}`)
    expect(outcome.comment.body).toContain("连续任务提交：2")
    expect(outcome.comment.body).toContain("+120 / -10")
    expect(outcome.comment.body).toContain(`rawDiffSha256：${"a".repeat(64)}`)
    expect(outcome.comment.body).toContain(`evidenceSha256：${"b".repeat(64)}`)
    expect(outcome.comment.body).toContain(`幂等键：DCOS-DASHI-PILOT-1|${HEAD}`)
    expect(deps.resolveProjectRoot).toHaveBeenCalledWith("digital-court-os")
    expect(deps.resolveTaskRange).toHaveBeenCalledWith("C:\\repo", "DCOS-DASHI-PILOT-1", HEAD)
    expect(deps.collectEvidence).toHaveBeenCalled()
  })

  it("升级 verdict 映射到 needs_human", async () => {
    const deps = makeDeps()
    const service = createManualVerdictService(deps)
    const outcome = await service.ingest({ ...validBody, verdict: "升级" })
    expect(outcome.item.status).toBe("needs_human")
  })

  it("打回 verdict 映射到 review_pending", async () => {
    const deps = makeDeps()
    const service = createManualVerdictService(deps)
    const outcome = await service.ingest({ ...validBody, verdict: "打回" })
    expect(outcome.item.status).toBe("review_pending")
  })
})

describe("manual-verdict service 幂等", () => {
  it("同 taskId+headCommit+verdict 重复提交返回 reused，不二次写入", async () => {
    const append = vi.fn(
      async ({
        comment,
        nextStatus,
      }: {
        taskId: string
        comment: Comment
        nextStatus: CourtBoardStatus
      }): Promise<{ item: CourtBoardItem; items: CourtBoardItem[]; reused: boolean }> => {
        const item: CourtBoardItem = {
          ...reviewPendingItem(),
          status: nextStatus,
          comments: [comment],
        }
        return { item, items: [item], reused: false }
      },
    )
    const deps = makeDeps({
      boardStore: {
        ...makeDeps().boardStore,
        appendReviewVerdictAndTransition: append,
      },
    })
    const service = createManualVerdictService(deps)
    const first = await service.ingest(validBody)
    expect(first.reused).toBe(false)

    const secondDeps = makeDeps({
      boardStore: {
        ...makeDeps().boardStore,
        read: vi.fn(async () => [first.item]),
        appendReviewVerdictAndTransition: append,
      },
    })
    const second = await createManualVerdictService(secondDeps).ingest(validBody)
    expect(second.reused).toBe(true)
    expect(append).toHaveBeenCalledTimes(1)
  })

  it("同 taskId+headCommit 的相反 verdict 返回冲突", async () => {
    const deps = makeDeps()
    const service = createManualVerdictService(deps)
    const first = await service.ingest({ ...validBody, verdict: "打回" })
    expect(first.reused).toBe(false)
    const secondDeps = makeDeps({
      boardStore: {
        ...makeDeps().boardStore,
        read: vi.fn(async () => [first.item]),
      },
    })
    await expect(
      createManualVerdictService(secondDeps).ingest({ ...validBody, verdict: "通过" }),
    ).rejects.toMatchObject({ code: "manual-verdict-conflict", status: 409 })
  })
})

describe("manual-verdict Git SHA 规范化", () => {
  function caseDeps(overrides: Partial<ManualVerdictDeps> = {}): ManualVerdictDeps {
    return makeDeps({
      resolveTaskRange: vi.fn(async (_root, taskId, headCommit) => ({
        baseCommit: BASE,
        commits: [{ hash: headCommit, subject: `fix: case [${taskId}]` }],
      })),
      ...overrides,
    })
  }

  it("大写输入在 Git、evidence、marker 和 store 前统一为小写", async () => {
    const deps = caseDeps()
    const outcome = await createManualVerdictService(deps).ingest({
      ...validBody,
      headCommit: UPPER_CASE_HEAD,
    })
    if (outcome.reused) throw new Error("预期首次提交 reused=false")
    expect(deps.resolveTaskRange).toHaveBeenCalledWith("C:\\repo", validBody.taskId, CASE_HEAD)
    expect(outcome.evidence.headCommit).toBe(CASE_HEAD)
    expect(outcome.comment.body).toContain(`headCommit：${CASE_HEAD}`)
    expect(outcome.comment.body).toContain(`幂等键：${validBody.taskId}|${CASE_HEAD}`)
  })

  it.each([
    [UPPER_CASE_HEAD, "打回", CASE_HEAD, "通过"],
    [CASE_HEAD, "打回", UPPER_CASE_HEAD, "通过"],
    [UPPER_CASE_HEAD, "通过", CASE_HEAD, "打回"],
  ] as const)("同一提交大小写混用：%s %s 后 %s %s 冲突", async (firstHead, firstVerdict, secondHead, secondVerdict) => {
    const first = await createManualVerdictService(caseDeps()).ingest({
      ...validBody,
      headCommit: firstHead,
      verdict: firstVerdict,
    })
    expect(first.reused).toBe(false)
    const deps = caseDeps({
      boardStore: {
        ...makeDeps().boardStore,
        read: vi.fn(async () => [first.item]),
      },
    })
    await expect(createManualVerdictService(deps).ingest({
      ...validBody,
      headCommit: secondHead,
      verdict: secondVerdict,
    })).rejects.toMatchObject({ code: "manual-verdict-conflict", status: 409 })
  })

  it("同 verdict 大小写混用视为幂等重放", async () => {
    const first = await createManualVerdictService(caseDeps()).ingest({
      ...validBody,
      headCommit: UPPER_CASE_HEAD,
      verdict: "打回",
    })
    const deps = caseDeps({
      boardStore: {
        ...makeDeps().boardStore,
        read: vi.fn(async () => [first.item]),
      },
    })
    const replay = await createManualVerdictService(deps).ingest({
      ...validBody,
      headCommit: CASE_HEAD,
      verdict: "打回",
    })
    expect(replay.reused).toBe(true)
    expect(deps.boardStore.appendReviewVerdictAndTransition).not.toHaveBeenCalled()
  })

  it("大小写混用的通过与打回并发最多写入一个决策", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dcos-manual-verdict-case-"))
    try {
      const filePath = path.join(root, "court_board.json")
      await writeFile(filePath, `${JSON.stringify([reviewPendingItem()], null, 2)}\n`, "utf8")
      const store = createCourtBoardStore({ filePath, backupDir: path.join(root, "backups") })
      const service = createManualVerdictService(caseDeps({ boardStore: store }))
      const outcomes = await Promise.allSettled([
        service.ingest({ ...validBody, headCommit: UPPER_CASE_HEAD, verdict: "打回" }),
        service.ingest({ ...validBody, headCommit: CASE_HEAD, verdict: "通过" }),
      ])

      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1)
      const stored = await store.read()
      expect(stored[0]?.comments).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("manual-verdict evidence digest", () => {
  const evidenceInput = {
    taskId: "TASK-1",
    projectId: "digital-court-os",
    baseCommit: BASE,
    headCommit: HEAD,
    commits: [
      { hash: "2".repeat(40), subject: "feat: first [TASK-1]" },
      { hash: HEAD, subject: "chore: second [TASK-1]" },
    ],
    rawDiffSha256: "a".repeat(64),
    changedFiles: ["lib/a.ts", "tests/a.test.ts"],
  }

  it("相同任务和提交范围生成稳定 digest", () => {
    expect(createManualVerdictEvidenceDigest(evidenceInput)).toBe(
      createManualVerdictEvidenceDigest(structuredClone(evidenceInput)),
    )
  })

  it("相同 raw diff 但 taskId 或 headCommit 不同会改变 digest", () => {
    const original = createManualVerdictEvidenceDigest(evidenceInput)
    expect(createManualVerdictEvidenceDigest({ ...evidenceInput, taskId: "TASK-2" })).not.toBe(original)
    expect(createManualVerdictEvidenceDigest({ ...evidenceInput, headCommit: "4".repeat(40) })).not.toBe(original)
  })

  it("commit 顺序变化会改变 digest", () => {
    expect(createManualVerdictEvidenceDigest({
      ...evidenceInput,
      commits: [...evidenceInput.commits].reverse(),
    })).not.toBe(createManualVerdictEvidenceDigest(evidenceInput))
  })
})

describe("manual-verdict service 原子写入委托", () => {
  it("store 拒绝非 review_pending 时透传 CourtBoardStoreError", async () => {
    const deps = makeDeps({
      boardStore: {
        ...makeDeps().boardStore,
        read: vi.fn(async () => [reviewPendingItem()]),
        appendReviewVerdictAndTransition: vi.fn(async () => {
          throw new CourtBoardStoreError("只有 review_pending 工单可以写入终审结论。")
        }),
      },
    })
    const service = createManualVerdictService(deps)
    await expect(service.ingest(validBody)).rejects.toMatchObject({
      code: "manual-verdict-state",
      status: 409,
    })
  })
})
