import { NextRequest, NextResponse } from "next/server"

import {
  checkPublishWriteAccess,
  checkReviewerAccess,
} from "@/lib/publish/approval-auth"
import { publishApprovalService } from "@/lib/publish/approval-runtime"
import {
  PublishGateServiceError,
  createPublishApprovalService,
} from "@/lib/publish/approval-service"
import { PublishApprovalStoreError } from "@/lib/publish/approval-store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type PublishApprovalService = ReturnType<typeof createPublishApprovalService>
type ApprovalRouteContext = {
  params: Promise<{ approvalId: string }>
}

const OPERATOR_AUTH_REQUIRED_RESPONSE = {
  error: "身份验证失败。",
  code: "operator-auth-required",
}
const REVIEWER_AUTH_REQUIRED_RESPONSE = {
  error: "身份验证失败。",
  code: "reviewer-auth-required",
}

function serviceErrorResponse(error: unknown) {
  if (error instanceof PublishGateServiceError) {
    return NextResponse.json({
      error: error.message,
      code: error.code,
      ...(error.errors ? { errors: error.errors } : {}),
    }, { status: error.status })
  }
  if (error instanceof PublishApprovalStoreError) {
    return NextResponse.json({
      error: "发布审批存储不可用。",
      code: "approval-store-unavailable",
    }, { status: 503 })
  }
  return NextResponse.json({ error: "发布安全门服务失败。" }, { status: 500 })
}

function invalidJsonResponse() {
  return NextResponse.json({
    error: "请求体必须是有效 JSON。",
    code: "invalid-json",
  }, { status: 400 })
}

export function createPublishApprovalReviewHandler(service: PublishApprovalService) {
  return async function POST(request: NextRequest, context: ApprovalRouteContext) {
    try {
      const writeAccess = checkPublishWriteAccess(request)
      if (!writeAccess.ok) {
        return NextResponse.json(
          writeAccess.status === 401
            ? OPERATOR_AUTH_REQUIRED_RESPONSE
            : { error: writeAccess.error },
          { status: writeAccess.status },
        )
      }

      const reviewerAccess = checkReviewerAccess(request)
      if (!reviewerAccess.ok) {
        return NextResponse.json(
          reviewerAccess.status === 401
            ? REVIEWER_AUTH_REQUIRED_RESPONSE
            : { error: reviewerAccess.error },
          { status: reviewerAccess.status },
        )
      }

      const { approvalId } = await context.params
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return invalidJsonResponse()
      }
      return NextResponse.json({ approval: await service.review(approvalId, body) })
    } catch (error) {
      return serviceErrorResponse(error)
    }
  }
}

export const POST = createPublishApprovalReviewHandler(publishApprovalService)
