import { NextRequest, NextResponse } from "next/server"

import {
  REVIEWER_COOKIE_NAME,
  REVIEWER_SESSION_TTL_MS,
  checkPublishWriteAccess,
  constantTimeEqual,
  createReviewerSession,
} from "@/lib/publish/approval-auth"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const OPERATOR_AUTH_REQUIRED_RESPONSE = {
  error: "身份验证失败。",
  code: "operator-auth-required",
}
const INVALID_REVIEWER_RESPONSE = {
  error: "身份验证失败。",
  code: "reviewer-auth-invalid",
}

function invalidJsonResponse() {
  return NextResponse.json({
    error: "请求体必须是有效 JSON。",
    code: "invalid-json",
  }, { status: 400 })
}

function serviceErrorResponse() {
  return NextResponse.json({ error: "发布安全门服务失败。" }, { status: 500 })
}

function reviewerTokenFrom(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined
  const value = input as Record<string, unknown>
  if (Object.keys(value).length !== 1 || typeof value.token !== "string") return undefined
  return value.token
}

export function createPublishReviewerAuthHandler(options?: { now?: () => Date }) {
  return async function POST(request: NextRequest) {
    try {
      const access = checkPublishWriteAccess(request)
      if (!access.ok) {
        return NextResponse.json(
          access.status === 401
            ? OPERATOR_AUTH_REQUIRED_RESPONSE
            : { error: access.error },
          { status: access.status },
        )
      }

      const configuredSecret = process.env.DCOS_PUBLISH_REVIEW_TOKEN
      if (!configuredSecret) {
        return NextResponse.json({ error: "御史审批密钥未配置。" }, { status: 503 })
      }

      let body: unknown
      try {
        body = await request.json()
      } catch {
        return invalidJsonResponse()
      }
      const submittedToken = reviewerTokenFrom(body)
      if (!constantTimeEqual(submittedToken ?? "", configuredSecret)) {
        return NextResponse.json(INVALID_REVIEWER_RESPONSE, { status: 401 })
      }

      const response = NextResponse.json({ authenticated: true })
      response.cookies.set({
        name: REVIEWER_COOKIE_NAME,
        value: createReviewerSession(configuredSecret, options?.now?.() ?? new Date()),
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict",
        path: "/",
        maxAge: REVIEWER_SESSION_TTL_MS / 1000,
      })
      return response
    } catch {
      return serviceErrorResponse()
    }
  }
}

export const POST = createPublishReviewerAuthHandler()
