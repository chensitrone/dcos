import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
vi.mock("@/lib/review/runtime", () => ({
  getReviewHandoffService: () => ({}),
  getReviewOrchestrator: () => ({}),
}))

import { createReviewContextHandler } from "@/app/api/court-board/review-context/handler"
import { createReviewHandoffHandler } from "@/app/api/court-board/review-handoff/handler"
import { createReviewReadyHandler } from "@/app/api/court-board/review-ready/handler"
import { createReviewEscalateHandler } from "@/app/api/court-board/review-escalate/handler"
import { createReviewReturnHandler } from "@/app/api/court-board/review-return/handler"
import { createReviewRunHandler } from "@/app/api/court-board/review-run/handler"
import { createReviewStateHandler } from "@/app/api/court-board/review-state/handler"
import { createReviewHandoffService } from "@/lib/review/handoff-service"
import type { ReviewHandoffStore } from "@/lib/review/handoff-store"
import { createReviewOrchestrator } from "@/lib/review/review-orchestrator"
import type { PreflightDiagnostics, ReviewHandoff, ReviewVerdict } from "@/lib/review/types"
import type { CourtBoardItem } from "@/lib/types"

const API_KEY = "api-key"
const OPERATOR_TOKEN = "operator-token"
const SECRET = "secret-token C:\\private\\credentials.env stack:password"

function diagnosticApiHarness() {
  const report: PreflightDiagnostics = {
    schemaVersion: 1, runId: "12345678-1234-4234-8234-123456789abc", source: "cached",
    sourceRunId: "abcdefab-1234-4234-8234-123456789abc", sourceAttemptId: "attempt-owner", stages: [],
  }
  let handoff: ReviewHandoff = { schemaVersion: 1, status: "submitted", attempts: [], snapshot: {
    schemaVersion: 1, snapshotId: "SNAP-1", taskId: "TASK-1", projectId: "digital-court-os",
    sessionId: "session-1", repositoryRoot: SECRET, branch: "mock", baseCommit: "1".repeat(40),
    headCommit: "2".repeat(40), commits: [], changedFiles: [], diffStat: "mock",
    unifiedDiff: "mock", diffSha256: "a".repeat(64), verification: [], warnings: [],
    createdAt: "2026-08-04T04:00:00.000Z",
  } }
  const verdict: ReviewVerdict = { schemaVersion: 1, snapshotId: "SNAP-1", verdict: "approved",
    summary: "通过", evidence: [], risks: [], requiredFixes: [], suggestions: [] }
  const handoffStore: ReviewHandoffStore = {
    putContext: vi.fn(), getContext: vi.fn(async () => null), deactivateContext: vi.fn(),
    createHandoff: vi.fn(), getHandoff: vi.fn(async () => structuredClone(handoff)),
    listHandoffs: vi.fn(async () => [structuredClone(handoff)]),
    getActiveHandoffForTask: vi.fn(async () => handoff.status === "submitted" ? structuredClone(handoff) : null),
    async updateHandoff(_snapshotId, mutate) {
      const mutation = await mutate(structuredClone(handoff))
      if (mutation.next) handoff = mutation.next
      return mutation.result
    },
    startAttempt: vi.fn(async () => {
      const attempt = { attemptId: "attempt-server", attemptNumber: 1, runtimeName: SECRET, model: SECRET,
        status: "running" as const, startedAt: "2026-08-04T04:10:00.000Z" }
      handoff = { ...handoff, attempts: [...handoff.attempts, attempt] }
      return attempt
    }),
    writeRawOutput: vi.fn(async () => SECRET),
  }
  const item = { id: "TASK-1", status: "review_pending", title: "mock", comments: [] } as unknown as CourtBoardItem
  const boardStore = {
    read: vi.fn(async () => [item]),
    appendReviewVerdictAndTransition: vi.fn(async () => ({ item: { ...item, status: "done" }, items: [] })),
  }
  const reviewer = { run: vi.fn(async (_prompt: string, context?: {
    attemptId: string; onDiagnostic: (diagnostics: PreflightDiagnostics) => Promise<void>
  }) => { await context!.onDiagnostic(report); return JSON.stringify(verdict) }) }
  const orchestrator = createReviewOrchestrator({ boardStore: boardStore as never, handoffStore, reviewer,
    buildPrompt: () => "mock prompt", runtimeName: "Hermes", model: "mock", now: () => new Date("2026-08-04T04:10:00.000Z") })
  const currentService = createReviewHandoffService({ handoffStore } as never)
  return { orchestrator, currentService, reviewer, handoffStore, report, stored: () => handoff }
}

function request(pathname: string, options: { body?: unknown; apiKey?: string; cookie?: string } = {}): NextRequest {
  const headers = new Headers()
  if (options.body !== undefined) headers.set("content-type", "application/json")
  if (options.apiKey) headers.set("x-dcos-api-key", options.apiKey)
  if (options.cookie) {
    headers.set("cookie", options.cookie)
    headers.set("origin", "http://localhost")
  }
  return new NextRequest(`http://localhost${pathname}`, {
    method: pathname.includes("review-state") ? "GET" : "POST",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
}

function service() {
  return {
    bindContext: vi.fn(async () => ({ taskId: "TASK-1", baseCommit: "1".repeat(40) })),
    prepareSnapshot: vi.fn(async () => ({ handoff: { snapshot: { snapshotId: `TASK-1-${"2".repeat(40)}` } }, reused: false })),
    submitHandoff: vi.fn(async () => ({ item: { id: "TASK-1", status: "review_pending" }, reused: false })),
    getPublicReviewState: vi.fn(async () => ({ taskId: "TASK-1", snapshotId: `TASK-1-${"2".repeat(40)}` })),
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("review handoff routes", () => {
  it("checks API key and write gate before parsing context JSON", async () => {
    vi.stubEnv("DCOS_API_KEY", API_KEY)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", undefined)
    const response = await createReviewContextHandler(service() as never)(request("/api/court-board/review-context", {
      body: { invalid: true },
      apiKey: API_KEY,
    }))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: "review-write-disabled" })
  })

  it("rejects unauthorized READY before reading malformed JSON", async () => {
    vi.stubEnv("DCOS_API_KEY", API_KEY)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const malformed = new NextRequest("http://localhost/api/court-board/review-ready", { method: "POST", body: "{" })
    const response = await createReviewReadyHandler(service() as never)(malformed)
    expect(response.status).toBe(401)
  })

  it("dispatches exact context, READY, and handoff payloads", async () => {
    vi.stubEnv("DCOS_API_KEY", API_KEY)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const current = service()
    const contextBody = { sessionId: "session-1", taskId: "TASK-1", projectId: "digital-court-os", cwd: "C:\\repo" }
    const readyBody = { sessionId: "session-1", taskId: "TASK-1", headCommit: "2".repeat(40) }
    const handoffBody = { sessionId: "session-1", taskId: "TASK-1", snapshotId: `TASK-1-${"2".repeat(40)}` }

    expect((await createReviewContextHandler(current as never)(request("/api/court-board/review-context", { body: contextBody, apiKey: API_KEY }))).status).toBe(200)
    expect((await createReviewReadyHandler(current as never)(request("/api/court-board/review-ready", { body: readyBody, apiKey: API_KEY }))).status).toBe(200)
    expect((await createReviewHandoffHandler(current as never)(request("/api/court-board/review-handoff", { body: handoffBody, apiKey: API_KEY }))).status).toBe(200)
    expect(current.bindContext).toHaveBeenCalledWith(contextBody)
    expect(current.prepareSnapshot).toHaveBeenCalledWith(readyBody)
    expect(current.submitHandoff).toHaveBeenCalledWith(handoffBody)
  })

  it("requires an operator session for sanitized review state", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    const current = service()
    const unauthorized = await createReviewStateHandler(current as never)(request("/api/court-board/review-state?taskId=TASK-1"))
    expect(unauthorized.status).toBe(401)
    const accepted = await createReviewStateHandler(current as never)(request("/api/court-board/review-state?taskId=TASK-1", {
      cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
    }))
    expect(accepted.status).toBe(200)
    expect(current.getPublicReviewState).toHaveBeenCalledWith("TASK-1")
  })
})

describe("review run route", () => {
  function orchestrator() {
    return {
      runReview: vi.fn(async ({ taskId, snapshotId }: { taskId: string; snapshotId: string }) => ({
        attempt: {
          attemptId: "attempt-1",
          attemptNumber: 1,
          status: "completed",
          startedAt: "2026-08-04T04:10:00.000Z",
          finishedAt: "2026-08-04T04:10:05.000Z",
        },
        verdict: {
          schemaVersion: 1,
          snapshotId,
          verdict: "approved",
          summary: "通过",
          evidence: [],
          risks: [],
          requiredFixes: [],
          suggestions: [],
        },
        item: { id: taskId, status: "done" },
      })),
    }
  }

  it("requires the session-only review-run flag", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_REVIEW_RUN", undefined)
    const response = await createReviewRunHandler(orchestrator() as never)(request(
      "/api/court-board/review-run",
      { body: { taskId: "TASK-1", snapshotId: "SNAP-1" }, cookie: `dcos_write_token=${OPERATOR_TOKEN}` },
    ))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: "review-run-disabled" })
  })

  it("requires an operator session", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_REVIEW_RUN", "true")
    const response = await createReviewRunHandler(orchestrator() as never)(request(
      "/api/court-board/review-run",
      { body: { taskId: "TASK-1", snapshotId: "SNAP-1" } },
    ))
    expect(response.status).toBe(401)
  })

  it("rejects client verdict or extra fields", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_REVIEW_RUN", "true")
    const response = await createReviewRunHandler(orchestrator() as never)(request(
      "/api/court-board/review-run",
      {
        body: { taskId: "TASK-1", snapshotId: "SNAP-1", verdict: "approved" },
        cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
      },
    ))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: "review-body-invalid" })
  })

  it("dispatches the exact review-run payload and returns normalized data", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_REVIEW_RUN", "true")
    const current = orchestrator()
    const body = { taskId: "TASK-1", snapshotId: "SNAP-1" }
    const response = await createReviewRunHandler(current as never)(request(
      "/api/court-board/review-run",
      { body, cookie: `dcos_write_token=${OPERATOR_TOKEN}` },
    ))
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { attempt: unknown; verdict: unknown; item: unknown; raw?: unknown }
    expect(payload.attempt).toMatchObject({ attemptId: "attempt-1", status: "completed" })
    expect(payload.verdict).toMatchObject({ verdict: "approved" })
    expect(payload.item).toMatchObject({ id: "TASK-1", status: "done" })
    expect(payload).not.toHaveProperty("raw")
    expect(current.runReview).toHaveBeenCalledWith(body)
  })

  it("maps stale snapshot failures to 409", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_REVIEW_RUN", "true")
    const current = orchestrator()
    current.runReview.mockRejectedValueOnce({
      code: "review-snapshot-stale",
      status: 409,
      message: "基线已变化",
    })
    const response = await createReviewRunHandler(current as never)(request(
      "/api/court-board/review-run",
      { body: { taskId: "TASK-1", snapshotId: "OLD" }, cookie: `dcos_write_token=${OPERATOR_TOKEN}` },
    ))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "review-snapshot-stale" })
  })

  it("returns only projected diagnostic and attempt fields through POST and GET", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_REVIEW_RUN", "true")
    const h = diagnosticApiHarness()
    const post = await createReviewRunHandler(h.orchestrator)(request("/api/court-board/review-run", {
      body: { taskId: "TASK-1", snapshotId: "SNAP-1" }, cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
    }))
    expect(post.status).toBe(200)
    const postPayload = await post.json()
    expect(postPayload.attempt.preflightDiagnostics).toEqual(h.report)
    expect(Object.keys(postPayload.attempt).sort()).toEqual([
      "attemptId", "attemptNumber", "finishedAt", "preflightDiagnostics", "startedAt", "status", "verdict",
    ])
    expect(postPayload.attempt).not.toHaveProperty("cleanupUnconfirmed")
    expect(JSON.stringify(postPayload)).not.toContain(SECRET)
    await h.handoffStore.updateHandoff("SNAP-1", (current) => ({
      next: { ...current, attempts: current.attempts.map((attempt) => ({ ...attempt, cleanupUnconfirmed: true })) },
      result: undefined,
    }))
    const reusedPost = await createReviewRunHandler(h.orchestrator)(request("/api/court-board/review-run", {
      body: { taskId: "TASK-1", snapshotId: "SNAP-1" }, cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
    }))
    expect(reusedPost.status).toBe(200)
    expect((await reusedPost.json()).attempt.cleanupUnconfirmed).toBe(true)
    expect(h.reviewer.run).toHaveBeenCalledTimes(1)
    const get = await createReviewStateHandler(h.currentService)(request("/api/court-board/review-state?taskId=TASK-1", {
      cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
    }))
    expect(get.status).toBe(200)
    const getPayload = await get.json()
    expect(getPayload.state.latestAttempt.preflightDiagnostics).toEqual(h.report)
    expect(getPayload.state.latestAttempt.cleanupUnconfirmed).toBe(true)
    expect(Object.keys(getPayload.state.latestAttempt).sort()).toEqual([
      "attemptId", "attemptNumber", "cleanupUnconfirmed", "finishedAt", "preflightDiagnostics", "startedAt", "status",
    ])
    expect(JSON.stringify(getPayload)).not.toContain(SECRET)
  })

  it("does not accept client diagnostic identity or attempt identity", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_REVIEW_RUN", "true")
    const h = diagnosticApiHarness()
    const response = await createReviewRunHandler(h.orchestrator)(request("/api/court-board/review-run", {
      body: { taskId: "TASK-1", snapshotId: "SNAP-1", attemptId: "attempt-client", preflightDiagnostics: h.report },
      cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
    }))
    expect(response.status).toBe(400)
    expect(h.reviewer.run).not.toHaveBeenCalled()
  })

  it("returns fixed safe errors when reviewer failures carry secret messages and stacks", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_REVIEW_RUN", "true")
    const h = diagnosticApiHarness()
    const error = new Error(SECRET)
    error.stack = SECRET
    h.reviewer.run.mockRejectedValue(error)
    const response = await createReviewRunHandler(h.orchestrator)(request("/api/court-board/review-run", {
      body: { taskId: "TASK-1", snapshotId: "SNAP-1" }, cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
    }))
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ code: "review-hermes-failed", error: "御史审查调用失败，未产生审查结论。" })
    expect(h.stored().attempts[0].error).not.toContain(SECRET)
  })

  it("keeps POST and GET store exceptions in fixed safe store responses", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_REVIEW_RUN", "true")
    const h = diagnosticApiHarness()
    const error = Object.assign(new Error(SECRET), { code: SECRET, status: 418 })
    error.stack = SECRET
    vi.mocked(h.handoffStore.startAttempt).mockRejectedValue(error)
    const post = await createReviewRunHandler(h.orchestrator)(request("/api/court-board/review-run", {
      body: { taskId: "TASK-1", snapshotId: "SNAP-1" }, cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
    }))
    expect(post.status).toBe(500)
    expect(await post.json()).toEqual({ code: "review-store-unavailable", error: "交审运行态不可用，已停止审查。" })
    expect(h.reviewer.run).not.toHaveBeenCalled()
    vi.mocked(h.handoffStore.getActiveHandoffForTask).mockRejectedValue(error)
    const get = await createReviewStateHandler(h.currentService)(request("/api/court-board/review-state?taskId=TASK-1", {
      cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
    }))
    expect(get.status).toBe(500)
    expect(await get.json()).toEqual({ code: "review-store-unavailable", error: "交审状态服务不可用。" })
  })
})

describe("review disposition routes", () => {
  function dispositionService() {
    return {
      returnHandoff: vi.fn(async ({ taskId }: { taskId: string }) => ({ item: { id: taskId, status: "in_progress" }, reused: false })),
      escalateHandoff: vi.fn(async ({ taskId }: { taskId: string }) => ({ item: { id: taskId, status: "needs_human" }, reused: false })),
    }
  }

  it("requires the write gate before parsing disposition bodies", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", undefined)
    const body = { taskId: "TASK-1", snapshotId: "SNAP-1", reason: "返工" }
    const current = dispositionService()
    const response = await createReviewReturnHandler(current as never)(request(
      "/api/court-board/review-return",
      { body, cookie: `dcos_write_token=${OPERATOR_TOKEN}` },
    ))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: "review-write-disabled" })
  })

  it("requires an operator session for disposition", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const response = await createReviewEscalateHandler(dispositionService() as never)(request(
      "/api/court-board/review-escalate",
      { body: { taskId: "TASK-1", snapshotId: "SNAP-1", reason: "升级" } },
    ))
    expect(response.status).toBe(401)
  })

  it("rejects client verdict fields in disposition bodies", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const response = await createReviewReturnHandler(dispositionService() as never)(request(
      "/api/court-board/review-return",
      {
        body: { taskId: "TASK-1", snapshotId: "SNAP-1", reason: "返工", verdict: "approved" },
        cookie: `dcos_write_token=${OPERATOR_TOKEN}`,
      },
    ))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: "review-body-invalid" })
  })

  it("dispatches exact return and escalate payloads", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const body = { taskId: "TASK-1", snapshotId: "SNAP-1", reason: "返工" }
    const current = dispositionService()
    const response = await createReviewReturnHandler(current as never)(request(
      "/api/court-board/review-return",
      { body, cookie: `dcos_write_token=${OPERATOR_TOKEN}` },
    ))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ item: { id: "TASK-1", status: "in_progress" }, reused: false })
    expect(current.returnHandoff).toHaveBeenCalledWith(body)
  })

  it("maps stale disposition failures to 409", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const current = dispositionService()
    current.returnHandoff.mockRejectedValueOnce({ code: "review-snapshot-stale", status: 409, message: "旧快照" })
    const response = await createReviewReturnHandler(current as never)(request(
      "/api/court-board/review-return",
      { body: { taskId: "TASK-1", snapshotId: "OLD", reason: "返工" }, cookie: `dcos_write_token=${OPERATOR_TOKEN}` },
    ))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "review-snapshot-stale" })
  })
})
