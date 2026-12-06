import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createPublishApprovalsHandlers } from "@/app/api/publish/approvals/handler"
import { createPublishApprovalAuthorizeHandler } from "@/app/api/publish/approvals/[approvalId]/authorize/handler"
import { createPublishApprovalReviewHandler } from "@/app/api/publish/approvals/[approvalId]/review/handler"
import { createPublishAuthorizationRedeemHandler } from "@/app/api/publish/authorizations/redeem/handler"
import { createPublishReviewerAuthHandler } from "@/app/api/publish/reviewer-auth/handler"
import {
  REVIEWER_COOKIE_NAME,
  createReviewerSession,
  hashAuthorizationToken,
} from "@/lib/publish/approval-auth"
import {
  PUBLISH_CONFIRMATION_PHRASE,
  PublishGateServiceError,
  createPublishApprovalService,
} from "@/lib/publish/approval-service"
import {
  PublishApprovalStoreError,
  createPublishApprovalStore,
} from "@/lib/publish/approval-store"
import type { PublishApprovalStoreFile } from "@/lib/publish/approval-types"

const OPERATOR_SECRET = "operator-route-secret"
const REVIEWER_SECRET = "reviewer-route-secret"
const IMAGE = path.resolve("public/icon-512.png")
const START = new Date("2026-08-03T01:00:00.000Z")
const EMPTY_STORE: PublishApprovalStoreFile = {
  schemaVersion: 1,
  approvals: [],
  authorizations: [],
  events: [],
}

type Service = ReturnType<typeof createPublishApprovalService>
type RequestOptions = {
  body?: unknown
  method?: "GET" | "POST"
  operator?: "header" | "cookie" | "none"
  reviewerCookie?: string
}
type MappedOperation = "list" | "create" | "review" | "authorize" | "redeem"

const temporaryDirectories = new Set<string>()

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(
    [...temporaryDirectories].map((directory) =>
      rm(directory, { recursive: true, force: true })),
  )
  temporaryDirectories.clear()
})

function configureAccess() {
  vi.stubEnv("DCOS_ALLOW_PUBLISH_APPROVAL_WRITE", "true")
  vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)
  vi.stubEnv("DCOS_PUBLISH_REVIEW_TOKEN", REVIEWER_SECRET)
}

function validDraft(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "Z-DC-001",
    platform: "xiaohongshu",
    contentType: "note",
    accountAlias: "meichengfang_test",
    title: "标题",
    note: "今日上新。",
    images: [IMAGE],
    tags: ["咖啡", "门店活动"],
    ...overrides,
  }
}

function request(route: string, options: RequestOptions = {}) {
  const method = options.method ?? "POST"
  const headers = new Headers()
  if (options.body !== undefined) headers.set("content-type", "application/json")
  if (options.operator === "header") headers.set("x-dcos-token", OPERATOR_SECRET)

  const cookies: string[] = []
  if (options.operator === "cookie") {
    cookies.push(`dcos_write_token=${OPERATOR_SECRET}`)
    headers.set("origin", "http://localhost")
  }
  if (options.reviewerCookie) cookies.push(options.reviewerCookie)
  if (cookies.length > 0) headers.set("cookie", cookies.join("; "))

  return new NextRequest(`http://localhost${route}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
}

function malformedJsonRequest(route: string, reviewerCookie?: string) {
  const headers = new Headers({
    "content-type": "application/json",
    "x-dcos-token": OPERATOR_SECRET,
  })
  if (reviewerCookie) headers.set("cookie", reviewerCookie)
  return new NextRequest(`http://localhost${route}`, {
    method: "POST",
    headers,
    body: "{",
  })
}

function approvalContext(approvalId: string) {
  return { params: Promise.resolve({ approvalId }) }
}

async function makeHarness() {
  const directory = await mkdtemp(path.join(tmpdir(), "dcos-publish-routes-"))
  temporaryDirectories.add(directory)
  const filePath = path.join(directory, "publish_approvals.json")
  const backupDir = path.join(directory, "backups")
  await writeFile(filePath, `${JSON.stringify(EMPTY_STORE, null, 2)}\n`, "utf8")

  let tokenSequence = 0
  const idSequences = new Map<string, number>()
  const store = createPublishApprovalStore({ filePath, backupDir })
  const service = createPublishApprovalService({
    store,
    now: () => new Date(START),
    inspectImages: async () => [{ path: IMAGE, size: 512, modifiedAtMs: 1000 }],
    issueToken: () => {
      tokenSequence += 1
      const token = `plain-route-token-${tokenSequence}`
      return { token, tokenHash: hashAuthorizationToken(token) }
    },
    createId: (prefix) => {
      const sequence = (idSequences.get(prefix) ?? 0) + 1
      idSequences.set(prefix, sequence)
      return `${prefix}-${sequence}`
    },
  })

  return { service, readStore: () => store.read() }
}

function handlers(service: Service) {
  const approvals = createPublishApprovalsHandlers(service)
  return {
    list: approvals.GET,
    create: approvals.POST,
    review: createPublishApprovalReviewHandler(service),
    authorize: createPublishApprovalAuthorizeHandler(service),
    redeem: createPublishAuthorizationRedeemHandler(service),
    reviewerAuth: createPublishReviewerAuthHandler(),
  }
}

function reviewerCookieFrom(response: Response): string {
  const setCookie = response.headers.get("set-cookie")
  expect(setCookie).toBeTruthy()
  return setCookie!.split(";", 1)[0]
}

async function createPending(service: Service) {
  return (await service.create(validDraft())).approval
}

async function invokeMappedError(
  operation: MappedOperation,
  service: Service,
  error: Error,
) {
  const fail = async (): Promise<never> => {
    throw error
  }
  const reviewerCookie = `${REVIEWER_COOKIE_NAME}=${createReviewerSession(REVIEWER_SECRET)}`

  switch (operation) {
    case "list":
      return handlers({ ...service, list: fail }).list(request("/api/publish/approvals", {
        method: "GET",
        operator: "header",
      }))
    case "create":
      return handlers({ ...service, create: fail }).create(request("/api/publish/approvals", {
        body: validDraft(),
        operator: "header",
      }))
    case "review":
      return handlers({ ...service, review: fail }).review(
        request("/api/publish/approvals/PUB-APP-1/review", {
          body: { action: "approve" },
          operator: "header",
          reviewerCookie,
        }),
        approvalContext("PUB-APP-1"),
      )
    case "authorize":
      return handlers({ ...service, authorize: fail }).authorize(
        request("/api/publish/approvals/PUB-APP-1/authorize", {
          body: { confirmation: PUBLISH_CONFIRMATION_PHRASE },
          operator: "header",
        }),
        approvalContext("PUB-APP-1"),
      )
    case "redeem":
      return handlers({ ...service, redeem: fail }).redeem(
        request("/api/publish/authorizations/redeem", {
          body: { token: "plain-input-token" },
          operator: "header",
        }),
      )
  }
}

describe("publish approval API routes", () => {
  it("default-denies every POST before parsing or mutating state", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)
    vi.stubEnv("DCOS_PUBLISH_REVIEW_TOKEN", REVIEWER_SECRET)
    const harness = await makeHarness()
    const api = handlers(harness.service)
    const context = approvalContext("PUB-APP-1")

    const requests = [
      request("/api/publish/approvals", {
        body: validDraft(),
        operator: "header",
      }),
      request("/api/publish/reviewer-auth", {
        body: { token: REVIEWER_SECRET },
        operator: "header",
      }),
      request("/api/publish/approvals/PUB-APP-1/review", {
        body: { action: "approve" },
        operator: "header",
      }),
      request("/api/publish/approvals/PUB-APP-1/authorize", {
        body: { confirmation: PUBLISH_CONFIRMATION_PHRASE },
        operator: "header",
      }),
      request("/api/publish/authorizations/redeem", {
        body: { token: "unused-token" },
        operator: "header",
      }),
    ]
    const jsonSpies = requests.map((item) => vi.spyOn(item, "json"))

    const responses = await Promise.all([
      api.create(requests[0]),
      api.reviewerAuth(requests[1]),
      api.review(requests[2], context),
      api.authorize(requests[3], context),
      api.redeem(requests[4]),
    ])

    expect(responses.map(({ status }) => status)).toEqual([503, 503, 503, 503, 503])
    for (const jsonSpy of jsonSpies) expect(jsonSpy).not.toHaveBeenCalled()
    expect(await harness.readStore()).toEqual(EMPTY_STORE)
  })

  it("returns the same sanitized 400 for malformed JSON on every POST", async () => {
    configureAccess()
    const harness = await makeHarness()
    const api = handlers(harness.service)
    const reviewerCookie = `${REVIEWER_COOKIE_NAME}=${createReviewerSession(REVIEWER_SECRET)}`
    const context = approvalContext("PUB-APP-1")

    const responses = await Promise.all([
      api.create(malformedJsonRequest("/api/publish/approvals")),
      api.reviewerAuth(malformedJsonRequest("/api/publish/reviewer-auth")),
      api.review(
        malformedJsonRequest("/api/publish/approvals/PUB-APP-1/review", reviewerCookie),
        context,
      ),
      api.authorize(
        malformedJsonRequest("/api/publish/approvals/PUB-APP-1/authorize"),
        context,
      ),
      api.redeem(malformedJsonRequest("/api/publish/authorizations/redeem")),
    ])

    for (const response of responses) {
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: "请求体必须是有效 JSON。",
        code: "invalid-json",
      })
    }
    expect(await harness.readStore()).toEqual(EMPTY_STORE)
  })

  it("does not treat localhost as a POST authentication bypass", async () => {
    configureAccess()
    const harness = await makeHarness()
    const response = await handlers(harness.service).create(
      request("/api/publish/approvals", { body: validDraft() }),
    )

    expect(response.status).toBe(401)
    expect(await harness.readStore()).toEqual(EMPTY_STORE)
  })

  it("does not treat localhost or forwarding headers as a GET authentication bypass", async () => {
    configureAccess()
    const harness = await makeHarness()
    await createPending(harness.service)
    const api = handlers(harness.service)
    const direct = request("/api/publish/approvals", { method: "GET" })
    const forged = request("/api/publish/approvals", { method: "GET" })
    forged.headers.set("x-forwarded-for", "127.0.0.1, 203.0.113.2")

    const responses = await Promise.all([api.list(direct), api.list(forged)])

    expect(responses.map(({ status }) => status)).toEqual([401, 401])
  })

  it("creates an authoritative pending record instead of trusting a client fingerprint", async () => {
    configureAccess()
    const harness = await makeHarness()
    const response = await handlers(harness.service).create(
      request("/api/publish/approvals", {
        body: { ...validDraft(), fingerprint: "CLIENT" },
        operator: "header",
      }),
    )
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body).toMatchObject({ approval: { status: "pending_review" }, reused: false })
    expect(body.approval.fingerprint).toMatch(/^PUB-XHS-NOTE-/)
    expect(body.approval.fingerprint).not.toBe("CLIENT")

    const reusedResponse = await handlers(harness.service).create(
      request("/api/publish/approvals", {
        body: validDraft(),
        operator: "header",
      }),
    )
    expect(reusedResponse.status).toBe(200)
    expect(await reusedResponse.json()).toMatchObject({ reused: true })
    expect((await harness.readStore()).approvals).toHaveLength(1)
  })

  it("maps typed service validation failures without losing the error list", async () => {
    configureAccess()
    const harness = await makeHarness()
    const response = await handlers(harness.service).create(
      request("/api/publish/approvals", {
        body: { platform: "xiaohongshu" },
        operator: "header",
      }),
    )
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body).toMatchObject({
      error: "发布审批草稿校验失败。",
      code: "invalid-draft",
      errors: expect.any(Array),
    })
  })

  it("requires operator credentials for GET and redacts hashes and plain Tokens", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)
    const harness = await makeHarness()
    const approval = await createPending(harness.service)
    await harness.service.review(approval.id, { action: "approve" })
    const issued = await harness.service.authorize(approval.id, {
      confirmation: PUBLISH_CONFIRMATION_PHRASE,
    })
    const headerResponse = await handlers(harness.service).list(
      request("/api/publish/approvals?taskId=Z-DC-001", {
        method: "GET",
        operator: "header",
      }),
    )
    const cookieResponse = await handlers(harness.service).list(
      request("/api/publish/approvals?taskId=Z-DC-001", {
        method: "GET",
        operator: "cookie",
      }),
    )
    const headerText = await headerResponse.text()
    const cookieText = await cookieResponse.text()

    expect([headerResponse.status, cookieResponse.status]).toEqual([200, 200])
    expect(JSON.parse(headerText).items).toHaveLength(1)
    for (const text of [headerText, cookieText]) {
      expect(text).not.toContain("tokenHash")
      expect(text).not.toContain(issued.token)
    }
  })

  it("exchanges reviewer credentials only when operator and reviewer secrets are both correct", async () => {
    configureAccess()
    const harness = await makeHarness()
    const api = handlers(harness.service)
    const missingOperator = await api.reviewerAuth(request("/api/publish/reviewer-auth", {
      body: { token: REVIEWER_SECRET },
    }))
    const wrongReviewer = await api.reviewerAuth(request("/api/publish/reviewer-auth", {
      body: { token: "wrong-reviewer-secret" },
      operator: "header",
    }))
    const accepted = await api.reviewerAuth(request("/api/publish/reviewer-auth", {
      body: { token: REVIEWER_SECRET },
      operator: "header",
    }))
    const missingOperatorBody = await missingOperator.json()
    const wrongReviewerBody = await wrongReviewer.json()
    const acceptedText = await accepted.text()
    const setCookie = accepted.headers.get("set-cookie") ?? ""

    expect([missingOperator.status, wrongReviewer.status, accepted.status]).toEqual([401, 401, 200])
    expect(missingOperatorBody).toEqual({
      error: "身份验证失败。",
      code: "operator-auth-required",
    })
    expect(wrongReviewerBody).toEqual({
      error: "身份验证失败。",
      code: "reviewer-auth-invalid",
    })
    expect(setCookie).toContain(`${REVIEWER_COOKIE_NAME}=`)
    expect(setCookie.toLowerCase()).toContain("httponly")
    expect(setCookie.toLowerCase()).toContain("samesite=strict")
    expect(acceptedText).not.toContain(REVIEWER_SECRET)
    expect(acceptedText).not.toContain(OPERATOR_SECRET)
  })

  it("sets exactly one hardened reviewer Cookie in production", async () => {
    configureAccess()
    vi.stubEnv("NODE_ENV", "production")
    const harness = await makeHarness()
    const response = await handlers(harness.service).reviewerAuth(
      request("/api/publish/reviewer-auth", {
        body: { token: REVIEWER_SECRET },
        operator: "header",
      }),
    )
    const cookieHeaders = response.headers.getSetCookie()
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(cookieHeaders).toHaveLength(1)
    expect(cookieHeaders[0]).toContain(`${REVIEWER_COOKIE_NAME}=`)
    expect(cookieHeaders[0]).toMatch(/(?:^|; )HttpOnly(?:;|$)/)
    expect(cookieHeaders[0]).toMatch(/(?:^|; )Secure(?:;|$)/)
    expect(cookieHeaders[0]).toMatch(/(?:^|; )SameSite=Strict(?:;|$)/i)
    expect(cookieHeaders[0]).toMatch(/(?:^|; )Path=\/(?:;|$)/)
    expect(cookieHeaders[0]).toMatch(/(?:^|; )Max-Age=900(?:;|$)/)
    expect(body).not.toContain(REVIEWER_SECRET)
    expect(body).not.toContain(OPERATOR_SECRET)
  })

  it("uses one indistinguishable 401 response for missing and incorrect reviewer secrets", async () => {
    configureAccess()
    const harness = await makeHarness()
    const authenticate = handlers(harness.service).reviewerAuth
    const missing = await authenticate(request("/api/publish/reviewer-auth", {
      body: {},
      operator: "header",
    }))
    const incorrect = await authenticate(request("/api/publish/reviewer-auth", {
      body: { token: "incorrect" },
      operator: "header",
    }))

    expect(missing.status).toBe(401)
    expect(incorrect.status).toBe(401)
    expect(await missing.json()).toEqual({
      error: "身份验证失败。",
      code: "reviewer-auth-invalid",
    })
    expect(await incorrect.json()).toEqual({
      error: "身份验证失败。",
      code: "reviewer-auth-invalid",
    })
  })

  it("returns 503 when the reviewer credential is not configured", async () => {
    vi.stubEnv("DCOS_ALLOW_PUBLISH_APPROVAL_WRITE", "true")
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)
    const harness = await makeHarness()
    const response = await handlers(harness.service).reviewerAuth(
      request("/api/publish/reviewer-auth", {
        body: { token: "unconfigured-reviewer" },
        operator: "header",
      }),
    )

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: "御史审批密钥未配置。" })
  })

  it("requires a valid reviewer session in addition to operator access", async () => {
    configureAccess()
    const harness = await makeHarness()
    const approval = await createPending(harness.service)
    const review = handlers(harness.service).review
    const route = `/api/publish/approvals/${approval.id}/review`
    const operatorOnly = await review(request(route, {
      body: { action: "approve" },
      operator: "header",
    }), approvalContext(approval.id))
    const reviewerCookie = `${REVIEWER_COOKIE_NAME}=${createReviewerSession(REVIEWER_SECRET)}`
    const accepted = await review(request(route, {
      body: { action: "approve" },
      operator: "header",
      reviewerCookie,
    }), approvalContext(approval.id))

    expect(operatorOnly.status).toBe(401)
    expect(await operatorOnly.json()).toEqual({
      error: "身份验证失败。",
      code: "reviewer-auth-required",
    })
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toMatchObject({ approval: { status: "approved" } })
  })

  it("does not let an ordinary operator Cookie approve content", async () => {
    configureAccess()
    const harness = await makeHarness()
    const approval = await createPending(harness.service)
    const response = await handlers(harness.service).review(
      request(`/api/publish/approvals/${approval.id}/review`, {
        body: { action: "approve" },
        operator: "cookie",
      }),
      approvalContext(approval.id),
    )

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({
      error: "身份验证失败。",
      code: "reviewer-auth-required",
    })
    expect((await harness.readStore()).approvals[0].status).toBe("pending_review")
  })

  it("distinguishes ordinary operator auth from reviewer session auth by stable code", async () => {
    configureAccess()
    const harness = await makeHarness()
    const approval = await createPending(harness.service)
    const route = `/api/publish/approvals/${approval.id}/review`
    const review = handlers(harness.service).review
    const missingOperator = await review(
      request(route, {
        body: { action: "approve" },
        reviewerCookie: `${REVIEWER_COOKIE_NAME}=${createReviewerSession(REVIEWER_SECRET)}`,
      }),
      approvalContext(approval.id),
    )
    const expiredReviewer = await review(
      request(route, {
        body: { action: "approve" },
        operator: "header",
        reviewerCookie: `${REVIEWER_COOKIE_NAME}=${createReviewerSession(
          REVIEWER_SECRET,
          new Date("2000-01-01T00:00:00.000Z"),
        )}`,
      }),
      approvalContext(approval.id),
    )

    expect(missingOperator.status).toBe(401)
    expect(await missingOperator.json()).toEqual({
      error: "身份验证失败。",
      code: "operator-auth-required",
    })
    expect(expiredReviewer.status).toBe(401)
    expect(await expiredReviewer.json()).toEqual({
      error: "身份验证失败。",
      code: "reviewer-auth-required",
    })
    expect((await harness.readStore()).approvals[0].status).toBe("pending_review")
  })

  it("requires the exact human confirmation phrase", async () => {
    configureAccess()
    const harness = await makeHarness()
    const approval = await createPending(harness.service)
    await harness.service.review(approval.id, { action: "approve" })
    const response = await handlers(harness.service).authorize(
      request(`/api/publish/approvals/${approval.id}/authorize`, {
        body: { confirmation: "确认进入执行" },
        operator: "header",
      }),
      approvalContext(approval.id),
    )
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.code).toBe("confirmation-mismatch")
    expect((await harness.readStore()).authorizations).toHaveLength(0)
  })

  it("completes the HTTP drill as a no-execution gate pass", async () => {
    configureAccess()
    const harness = await makeHarness()
    const api = handlers(harness.service)
    const createResponse = await api.create(request("/api/publish/approvals", {
      body: validDraft(),
      operator: "header",
    }))
    const created = await createResponse.json()
    const reviewerResponse = await api.reviewerAuth(request("/api/publish/reviewer-auth", {
      body: { token: REVIEWER_SECRET },
      operator: "header",
    }))
    const reviewerCookie = reviewerCookieFrom(reviewerResponse)
    const reviewResponse = await api.review(
      request(`/api/publish/approvals/${created.approval.id}/review`, {
        body: { action: "approve" },
        operator: "header",
        reviewerCookie,
      }),
      approvalContext(created.approval.id),
    )
    const authorizeResponse = await api.authorize(
      request(`/api/publish/approvals/${created.approval.id}/authorize`, {
        body: { confirmation: PUBLISH_CONFIRMATION_PHRASE },
        operator: "header",
      }),
      approvalContext(created.approval.id),
    )
    const authorized = await authorizeResponse.json()
    const redeemResponse = await api.redeem(request("/api/publish/authorizations/redeem", {
      body: { token: authorized.token },
      operator: "header",
    }))
    const redeemed = await redeemResponse.json()
    const responseBodies = [
      created,
      await reviewerResponse.clone().json(),
      await reviewResponse.json(),
      authorized,
      redeemed,
    ]

    expect([
      createResponse.status,
      reviewerResponse.status,
      reviewResponse.status,
      authorizeResponse.status,
      redeemResponse.status,
    ]).toEqual([201, 200, 200, 200, 200])
    expect(redeemed).toEqual({
      status: "gate-passed-no-execution",
      approvalId: created.approval.id,
      authorizationId: authorized.authorization.id,
      consumedAt: START.toISOString(),
      executed: false,
    })
    expect(Object.keys(redeemed)).toEqual([
      "status",
      "approvalId",
      "authorizationId",
      "consumedAt",
      "executed",
    ])
    expect(redeemed).not.toHaveProperty("token")
    expect(redeemed).not.toHaveProperty("tokenHash")
    expect(redeemed).not.toHaveProperty("command")
    expect(authorized).toHaveProperty("token")
    expect(authorized.authorization).not.toHaveProperty("tokenHash")
    for (const body of responseBodies) {
      expect(JSON.stringify(body).toLowerCase()).not.toContain("command")
    }
  })

  it("rejects replay and records only one no-op consumption", async () => {
    configureAccess()
    const harness = await makeHarness()
    const approval = await createPending(harness.service)
    await harness.service.review(approval.id, { action: "approve" })
    const issued = await harness.service.authorize(approval.id, {
      confirmation: PUBLISH_CONFIRMATION_PHRASE,
    })
    const redeem = handlers(harness.service).redeem
    const first = await redeem(request("/api/publish/authorizations/redeem", {
      body: { token: issued.token },
      operator: "header",
    }))
    const replay = await redeem(request("/api/publish/authorizations/redeem", {
      body: { token: issued.token },
      operator: "header",
    }))
    const replayBody = await replay.json()

    expect(first.status).toBe(200)
    expect(replay.status).toBe(409)
    expect(replayBody.code).toBe("authorization-already-used")
    expect((await harness.readStore()).events.filter(
      ({ type }) => type === "authorization.consumed-noop",
    )).toHaveLength(1)
  })

  it.each<MappedOperation>(["list", "create", "review", "authorize", "redeem"])(
    "maps Store failures for %s to a stable 503 without exposing the cause",
    async (operation) => {
    configureAccess()
    const harness = await makeHarness()
    const response = await invokeMappedError(
      operation,
      harness.service,
      new PublishApprovalStoreError("STORE SECRET-VALUE"),
    )
    const text = await response.text()

    expect(response.status).toBe(503)
    expect(JSON.parse(text)).toEqual({
      error: "发布审批存储不可用。",
      code: "approval-store-unavailable",
    })
    expect(text).not.toContain("SECRET-VALUE")
    },
  )

  it.each<MappedOperation>(["list", "create", "review", "authorize", "redeem"])(
    "maps typed service errors precisely for %s",
    async (operation) => {
    configureAccess()
    const harness = await makeHarness()
    const response = await invokeMappedError(
      operation,
      harness.service,
      new PublishGateServiceError(
        422,
        "content-drift",
        "审批内容或图片元数据已变化。",
        ["图片已变化"],
      ),
    )

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      error: "审批内容或图片元数据已变化。",
      code: "content-drift",
      errors: ["图片已变化"],
    })
    },
  )

  it.each<MappedOperation>(["list", "create", "review", "authorize", "redeem"])(
    "sanitizes unknown %s errors without returning a stack or secret",
    async (operation) => {
    configureAccess()
    const harness = await makeHarness()
    const response = await invokeMappedError(
      operation,
      harness.service,
      new Error("stack SECRET-VALUE"),
    )
    const text = await response.text()

    expect(response.status).toBe(500)
    expect(JSON.parse(text)).toEqual({ error: "发布安全门服务失败。" })
    expect(text).not.toContain("SECRET-VALUE")
    expect(text.toLowerCase()).not.toContain("stack")
    },
  )

  it.each(["review", "authorize"] as const)(
    "sanitizes rejected dynamic params in the %s handler",
    async (operation) => {
      configureAccess()
      const harness = await makeHarness()
      const api = handlers(harness.service)
      const context = { params: Promise.reject(new Error("PARAM SECRET-VALUE")) }
      const response = operation === "review"
        ? await api.review(
          request("/api/publish/approvals/PUB-APP-1/review", {
            body: { action: "approve" },
            operator: "header",
            reviewerCookie: `${REVIEWER_COOKIE_NAME}=${createReviewerSession(REVIEWER_SECRET)}`,
          }),
          context,
        )
        : await api.authorize(
          request("/api/publish/approvals/PUB-APP-1/authorize", {
            body: { confirmation: PUBLISH_CONFIRMATION_PHRASE },
            operator: "header",
          }),
          context,
        )
      const text = await response.text()

      expect(response.status).toBe(500)
      expect(JSON.parse(text)).toEqual({ error: "发布安全门服务失败。" })
      expect(text).not.toContain("SECRET-VALUE")
    },
  )

  it("sanitizes reviewer session construction failures", async () => {
    configureAccess()
    const harness = await makeHarness()
    const authenticate = createPublishReviewerAuthHandler({
      now: () => {
        throw new Error("SESSION SECRET-VALUE")
      },
    })
    const response = await authenticate(request("/api/publish/reviewer-auth", {
      body: { token: REVIEWER_SECRET },
      operator: "header",
    }))
    const text = await response.text()

    expect(response.status).toBe(500)
    expect(JSON.parse(text)).toEqual({ error: "发布安全门服务失败。" })
    expect(text).not.toContain("SECRET-VALUE")
    expect(await harness.readStore()).toEqual(EMPTY_STORE)
  })
})
