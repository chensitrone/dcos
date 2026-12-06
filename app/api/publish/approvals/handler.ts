import { NextRequest, NextResponse } from "next/server"

import {
  checkPublishReadAccess,
  checkPublishWriteAccess,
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

export function createPublishApprovalsHandlers(service: PublishApprovalService) {
  async function GET(request: NextRequest) {
    try {
      const access = checkPublishReadAccess(request)
      if (!access.ok) {
        return NextResponse.json({ error: access.error }, { status: access.status })
      }

      const taskId = request.nextUrl.searchParams.get("taskId")?.trim() || undefined
      return NextResponse.json({ items: await service.list(taskId) })
    } catch (error) {
      return serviceErrorResponse(error)
    }
  }

  async function POST(request: NextRequest) {
    try {
      const access = checkPublishWriteAccess(request)
      if (!access.ok) {
        return NextResponse.json({ error: access.error }, { status: access.status })
      }

      let body: unknown
      try {
        body = await request.json()
      } catch {
        return invalidJsonResponse()
      }
      const result = await service.create(body)
      return NextResponse.json(result, { status: result.reused ? 200 : 201 })
    } catch (error) {
      return serviceErrorResponse(error)
    }
  }

  return { GET, POST }
}

export const { GET, POST } = createPublishApprovalsHandlers(publishApprovalService)
