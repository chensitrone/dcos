import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  REVIEWER_COOKIE_NAME,
  checkPublishReadAccess,
  checkPublishWriteAccess,
  checkReviewerAccess,
  createOneTimeAuthorizationToken,
  createReviewerSession,
  hashAuthorizationToken,
  matchesAuthorizationToken,
  verifyReviewerSession,
} from "@/lib/publish/approval-auth"

const OPERATOR_SECRET = "operator-test-secret"
const REVIEWER_SECRET = "reviewer-test-secret"
const SESSION_START = new Date("2026-08-03T01:00:00.000Z")
type NextRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]>

function request(init: NextRequestInit = {}, url = "http://localhost/api/publish/approvals") {
  return new NextRequest(url, init)
}

function configureOperator() {
  vi.stubEnv("DCOS_ALLOW_PUBLISH_APPROVAL_WRITE", "true")
  vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)
}

function reviewerCookie(value: string) {
  return `${REVIEWER_COOKIE_NAME}=${value}`
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("publish approval operator access", () => {
  it("fails closed when the write gate is unset", () => {
    vi.stubEnv("DCOS_ALLOW_PUBLISH_APPROVAL_WRITE", undefined)
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)

    expect(checkPublishWriteAccess(request({
      method: "POST",
      headers: { "x-dcos-token": OPERATOR_SECRET },
    }))).toEqual({ ok: false, status: 503, error: "发布审批写入未启用。" })
  })

  it("fails closed when the operator secret is not configured", () => {
    vi.stubEnv("DCOS_ALLOW_PUBLISH_APPROVAL_WRITE", "true")
    vi.stubEnv("DCOS_WRITE_TOKEN", undefined)

    expect(checkPublishWriteAccess(request({ method: "POST" }))).toMatchObject({
      ok: false,
      status: 503,
    })
  })

  it("rejects a local POST without credentials", () => {
    configureOperator()

    expect(checkPublishWriteAccess(request({ method: "POST" }))).toMatchObject({
      ok: false,
      status: 401,
    })
  })

  it("accepts only an exact operator header", () => {
    configureOperator()

    expect(checkPublishWriteAccess(request({
      method: "POST",
      headers: { "x-dcos-token": OPERATOR_SECRET },
    }))).toEqual({ ok: true, source: "header" })
    expect(checkPublishWriteAccess(request({
      method: "POST",
      headers: { "x-dcos-token": `${OPERATOR_SECRET}x` },
    }))).toMatchObject({ ok: false, status: 401 })
  })

  it("accepts the exact operator Cookie only for a same-origin request (Origin header)", () => {
    configureOperator()

    expect(checkPublishWriteAccess(request({
      method: "POST",
      headers: {
        cookie: `dcos_write_token=${OPERATOR_SECRET}`,
        origin: "http://localhost",
      },
    }))).toEqual({ ok: true, source: "cookie" })
  })

  it("accepts the exact operator Cookie when Origin exactly matches the request origin", () => {
    configureOperator()

    expect(checkPublishWriteAccess(request({
      method: "POST",
      headers: {
        cookie: `dcos_write_token=${OPERATOR_SECRET}`,
        origin: "http://localhost",
      },
    }))).toEqual({ ok: true, source: "cookie" })
  })

  it("rejects a correct operator Cookie from a cross-site request", () => {
    configureOperator()

    expect(checkPublishWriteAccess(request({
      method: "POST",
      headers: {
        cookie: `dcos_write_token=${OPERATOR_SECRET}`,
        origin: "http://evil.example.com",
      },
    }))).toMatchObject({ ok: false, status: 403 })
  })

  it("rejects an unauthenticated localhost read", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)

    expect(checkPublishReadAccess(request({ method: "GET" }))).toMatchObject({
      ok: false,
      status: 401,
    })
  })

  it.each([
    "127.0.0.1",
    "127.0.0.1, 203.0.113.10",
  ])("does not trust a forged X-Forwarded-For chain: %s", (forwardedFor) => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)

    expect(checkPublishReadAccess(request({
      method: "GET",
      headers: { "x-forwarded-for": forwardedFor },
    }))).toMatchObject({ ok: false, status: 401 })
  })

  it("accepts an authenticated read from the exact operator header", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)

    expect(checkPublishReadAccess(request({
      method: "GET",
      headers: { "x-dcos-token": OPERATOR_SECRET },
    }))).toEqual({ ok: true, source: "header" })
  })

  it("accepts an authenticated read from an exact same-origin operator Cookie (Origin header)", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_SECRET)

    expect(checkPublishReadAccess(request({
      method: "GET",
      headers: {
        cookie: `dcos_write_token=${OPERATOR_SECRET}`,
        origin: "http://localhost",
      },
    }))).toEqual({ ok: true, source: "cookie" })
  })

  it("prioritizes a valid header over a conflicting invalid Cookie", () => {
    configureOperator()

    expect(checkPublishWriteAccess(request({
      method: "POST",
      headers: {
        "x-dcos-token": OPERATOR_SECRET,
        cookie: "dcos_write_token=wrong-operator-secret",
        origin: "http://evil.example.com",
      },
    }))).toEqual({ ok: true, source: "header" })
  })

  it("falls back from an invalid header to a valid same-origin Cookie (Origin header)", () => {
    configureOperator()

    expect(checkPublishWriteAccess(request({
      method: "POST",
      headers: {
        "x-dcos-token": "wrong-operator-secret",
        cookie: `dcos_write_token=${OPERATOR_SECRET}`,
        origin: "http://localhost",
      },
    }))).toEqual({ ok: true, source: "cookie" })
  })
})

describe("publish approval reviewer access", () => {
  it("expires the reviewer session at the exact fifteen-minute boundary", () => {
    const session = createReviewerSession(REVIEWER_SECRET, SESSION_START)

    expect(verifyReviewerSession(
      session,
      REVIEWER_SECRET,
      new Date("2026-08-03T01:14:59.999Z"),
    )).toBe(true)
    expect(verifyReviewerSession(
      session,
      REVIEWER_SECRET,
      new Date("2026-08-03T01:15:00.000Z"),
    )).toBe(false)
  })

  it("rejects a modified reviewer session", () => {
    const session = createReviewerSession(REVIEWER_SECRET, SESSION_START)
    const replacement = session.endsWith("A") ? "B" : "A"

    expect(verifyReviewerSession(
      `${session.slice(0, -1)}${replacement}`,
      REVIEWER_SECRET,
      SESSION_START,
    )).toBe(false)
  })

  it("never embeds the reviewer secret in the signed session", () => {
    const session = createReviewerSession(REVIEWER_SECRET, SESSION_START)
    const [encodedPayload] = session.split(".")
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Record<string, unknown>

    expect(session).not.toContain(REVIEWER_SECRET)
    expect(payload).toEqual({
      role: "censorate",
      expiresAt: new Date("2026-08-03T01:15:00.000Z").getTime(),
    })
    expect(payload).not.toHaveProperty("secret")
    expect(payload).not.toHaveProperty("token")
  })

  it("requires both operator access and a valid reviewer Cookie", () => {
    configureOperator()
    vi.stubEnv("DCOS_PUBLISH_REVIEW_TOKEN", REVIEWER_SECRET)
    const session = createReviewerSession(REVIEWER_SECRET, SESSION_START)
    const operatorHeaders = { "x-dcos-token": OPERATOR_SECRET }

    expect(checkReviewerAccess(request({
      method: "POST",
      headers: operatorHeaders,
    }), SESSION_START)).toMatchObject({ ok: false, status: 401 })

    expect(checkReviewerAccess(request({
      method: "POST",
      headers: {
        ...operatorHeaders,
        cookie: reviewerCookie(session),
      },
    }), SESSION_START)).toEqual({ ok: true, source: "cookie" })
  })

  it("fails closed when the reviewer secret is not configured", () => {
    configureOperator()
    vi.stubEnv("DCOS_PUBLISH_REVIEW_TOKEN", undefined)

    expect(checkReviewerAccess(request({
      method: "POST",
      headers: { "x-dcos-token": OPERATOR_SECRET },
    }), SESSION_START)).toMatchObject({ ok: false, status: 503 })
  })

  it("rejects a reviewer session signed with a different secret", () => {
    configureOperator()
    vi.stubEnv("DCOS_PUBLISH_REVIEW_TOKEN", REVIEWER_SECRET)
    const wrongSession = createReviewerSession("different-reviewer-secret", SESSION_START)

    expect(checkReviewerAccess(request({
      method: "POST",
      headers: {
        "x-dcos-token": OPERATOR_SECRET,
        cookie: reviewerCookie(wrongSession),
      },
    }), SESSION_START)).toMatchObject({ ok: false, status: 401 })
  })

  it.each([
    "payload-only",
    "a.b.c",
    "%%%.%%%",
  ])("rejects a malformed reviewer session: %s", (malformedSession) => {
    configureOperator()
    vi.stubEnv("DCOS_PUBLISH_REVIEW_TOKEN", REVIEWER_SECRET)

    expect(checkReviewerAccess(request({
      method: "POST",
      headers: {
        "x-dcos-token": OPERATOR_SECRET,
        cookie: reviewerCookie(malformedSession),
      },
    }), SESSION_START)).toMatchObject({ ok: false, status: 401 })
  })
})

describe("one-time authorization token", () => {
  it("creates a random 32-byte Token and stores only its SHA-256 hash", () => {
    const { token, tokenHash } = createOneTimeAuthorizationToken()

    expect(Buffer.from(token, "base64url")).toHaveLength(32)
    expect(tokenHash).toMatch(/^[a-f0-9]{64}$/)
    expect(tokenHash).toBe(hashAuthorizationToken(token))
    expect(tokenHash).not.toContain(token)
  })

  it("matches only the original Token against the stored hash", () => {
    const { token, tokenHash } = createOneTimeAuthorizationToken()

    expect(matchesAuthorizationToken(token, tokenHash)).toBe(true)
    expect(matchesAuthorizationToken("another-token", tokenHash)).toBe(false)
  })
})
