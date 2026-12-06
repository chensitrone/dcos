import { NextRequest, NextResponse } from "next/server"

import { checkPublishWriteAccess } from "@/lib/publish/approval-auth"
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

export function createPublishApprovalAuthorizeHandler(service: PublishApprovalService) {
  return async function POST(request: NextRequest, context: ApprovalRouteContext) {
    try {
      const access = checkPublishWriteAccess(request)
      if (!access.ok) {
        return NextResponse.json({ error: access.error }, { status: access.status })
      }

      const { approvalId } = await context.params
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return invalidJsonResponse()
      }
      return NextResponse.json(await service.authorize(approvalId, body))
    } catch (error) {
      return serviceErrorResponse(error)
    }
  }
}

export const POST = createPublishApprovalAuthorizeHandler(publishApprovalService)
