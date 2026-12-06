import { NextRequest, NextResponse } from "next/server"

import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import type { ReviewHandoffService } from "@/lib/review/handoff-service"
import { getReviewHandoffService } from "@/lib/review/runtime"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

function errorResponse(error: unknown): NextResponse {
  if (error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    const reviewError = error as { code: string; status?: unknown; message: string }
    return NextResponse.json(
      { error: reviewError.message, code: reviewError.code },
      { status: typeof reviewError.status === "number" ? reviewError.status : 500 },
    )
  }
  return NextResponse.json({ error: "交审状态服务不可用。", code: "review-store-unavailable" }, { status: 500 })
}

export function createReviewStateHandler(service: ReviewHandoffService = getReviewHandoffService()) {
  return async function handleReviewState(request: NextRequest) {
    const access = checkDcosReadAccess(request)
    if (access) return access

    const taskId = request.nextUrl.searchParams.get("taskId")
    if (!taskId) {
      return NextResponse.json({ error: "缺少 taskId 查询参数。", code: "review-context-invalid" }, { status: 400 })
    }

    try {
      const state = await service.getPublicReviewState(taskId)
      return NextResponse.json({ state })
    } catch (error) {
      return errorResponse(error)
    }
  }
}

export const GET = createReviewStateHandler()
