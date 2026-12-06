import { NextRequest, NextResponse } from "next/server"

import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"
import type { ReviewHandoffService } from "@/lib/review/handoff-service"
import { getReviewHandoffService } from "@/lib/review/runtime"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

function strictWriteAuth(request: NextRequest): NextResponse | null {
  // DCOS-AUTH-XFF-HARDENING-1：统一显式凭据（operator token / API key / 登录 cookie）。
  const authError = checkDcosWriteAccess(request)
  if (authError) return authError
  if (process.env.DCOS_ALLOW_JSON_WRITE !== "true") {
    return NextResponse.json(
      { error: "交审写入未启用：需要 DCOS_ALLOW_JSON_WRITE=true。", code: "review-write-disabled" },
      { status: 503 },
    )
  }
  return null
}

function errorResponse(error: unknown): NextResponse {
  if (error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    const reviewError = error as { code: string; status?: unknown; message: string }
    return NextResponse.json(
      { error: reviewError.message, code: reviewError.code },
      { status: typeof reviewError.status === "number" ? reviewError.status : 500 },
    )
  }
  return NextResponse.json({ error: "交审服务不可用。", code: "review-store-unavailable" }, { status: 500 })
}

export function createReviewHandoffHandler(service: ReviewHandoffService = getReviewHandoffService()) {
  return async function handleReviewHandoff(request: NextRequest) {
    const authError = strictWriteAuth(request)
    if (authError) return authError

    let body: Record<string, unknown>
    try {
      const parsed = (await request.json()) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be object")
      body = parsed as Record<string, unknown>
    } catch {
      return NextResponse.json({ error: "Invalid JSON body", code: "review-context-invalid" }, { status: 400 })
    }

    const taskId = body.taskId
    const sessionId = body.sessionId
    const snapshotId = body.snapshotId
    if (![taskId, sessionId, snapshotId].every((value) => typeof value === "string" && value.trim())) {
      return NextResponse.json(
        { error: "请求体必须包含 taskId、sessionId、snapshotId。", code: "review-context-invalid" },
        { status: 400 },
      )
    }

    try {
      const result = await service.submitHandoff({
        taskId: taskId as string,
        sessionId: sessionId as string,
        snapshotId: snapshotId as string,
      })
      return NextResponse.json({
        item: { id: result.item.id, status: result.item.status },
        reused: result.reused,
      })
    } catch (error) {
      return errorResponse(error)
    }
  }
}

export const POST = createReviewHandoffHandler()
