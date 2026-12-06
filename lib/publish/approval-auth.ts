import "server-only"

import {
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto"
import type { NextRequest } from "next/server"
import {
  checkDcosOperatorAccess,
  constantTimeEqual,
  type DcosOperatorAccessResult,
} from "@/lib/dcos-operator-auth"

export { constantTimeEqual } from "@/lib/dcos-operator-auth"

export const REVIEWER_COOKIE_NAME = "dcos_publish_reviewer"
export const REVIEWER_SESSION_TTL_MS = 15 * 60 * 1000
export const AUTHORIZATION_TTL_MS = 5 * 60 * 1000

type ReviewerSessionPayload = {
  role: "censorate"
  expiresAt: number
}

export type PublishAccessResult = DcosOperatorAccessResult

export function checkPublishWriteAccess(request: NextRequest): PublishAccessResult {
  if (process.env.DCOS_ALLOW_PUBLISH_APPROVAL_WRITE !== "true") {
    return { ok: false, status: 503, error: "发布审批写入未启用。" }
  }
  return checkDcosOperatorAccess(request)
}

export function checkPublishReadAccess(request: NextRequest): PublishAccessResult {
  return checkDcosOperatorAccess(request)
}

function encodeReviewerPayload(payload: ReviewerSessionPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
}

function signReviewerPayload(encodedPayload: string, secret: string): string {
  return createHmac("sha256", secret).update(encodedPayload, "utf8").digest("base64url")
}

export function createReviewerSession(secret: string, now = new Date()): string {
  if (!secret) throw new Error("御史审批密钥不能为空。")

  const encodedPayload = encodeReviewerPayload({
    role: "censorate",
    expiresAt: now.getTime() + REVIEWER_SESSION_TTL_MS,
  })
  const signature = signReviewerPayload(encodedPayload, secret)
  return `${encodedPayload}.${signature}`
}

export function verifyReviewerSession(
  cookieValue: string,
  secret: string,
  now = new Date(),
): boolean {
  if (!cookieValue || !secret) return false

  const parts = cookieValue.split(".")
  if (parts.length !== 2) return false
  const [encodedPayload, signature] = parts
  if (!encodedPayload || !signature) return false

  const expectedSignature = signReviewerPayload(encodedPayload, secret)
  if (!constantTimeEqual(signature, expectedSignature)) return false

  try {
    const payload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as unknown
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return false
    }

    const candidate = payload as Record<string, unknown>
    return candidate.role === "censorate"
      && typeof candidate.expiresAt === "number"
      && Number.isFinite(candidate.expiresAt)
      && now.getTime() < candidate.expiresAt
  } catch {
    return false
  }
}

export function checkReviewerAccess(
  request: NextRequest,
  now = new Date(),
): PublishAccessResult {
  const operatorAccess = checkPublishWriteAccess(request)
  if (!operatorAccess.ok) return operatorAccess

  const reviewerSecret = process.env.DCOS_PUBLISH_REVIEW_TOKEN
  if (!reviewerSecret) {
    return { ok: false, status: 503, error: "御史审批密钥未配置。" }
  }

  const reviewerSession = request.cookies.get(REVIEWER_COOKIE_NAME)?.value
  if (!reviewerSession || !verifyReviewerSession(reviewerSession, reviewerSecret, now)) {
    return { ok: false, status: 401, error: "御史身份未验证。" }
  }

  return { ok: true, source: "cookie" }
}

export function hashAuthorizationToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

export function createOneTimeAuthorizationToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url")
  return { token, tokenHash: hashAuthorizationToken(token) }
}

export function matchesAuthorizationToken(token: string, tokenHash: string): boolean {
  return constantTimeEqual(hashAuthorizationToken(token), tokenHash)
}
