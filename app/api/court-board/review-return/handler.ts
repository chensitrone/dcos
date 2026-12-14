import { NextRequest, NextResponse } from "next/server"

import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import type { ReviewHandoffService } from "@/lib/review/handoff-service"
import { getReviewHandoffService } from "@/lib/review/runtime"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

function dispositionAuth(request: NextRequest): NextResponse | null {
  if (process.env.DCOS_ALLOW_JSON_WRITE !== "true") {
    return NextResponse.json(
      { error: "处置写入未启用：需要 DCOS_ALLOW_JSON_WRITE=true。", code: "review-write-disabled" },
      { status: 503 },
    )
  }
  const access = checkDcosOperatorAccess(request)
  if (!access.ok) {
    return NextResponse.json({ error: access.error, code: "review-operator-denied" }, { status: access.status })
  }
  return null
}

function errorResponse(error: unknown): NextResponse {
  if (typeof error === "object" && error !== null && "code" in error
    && typeof (error as { code?: unknown }).code === "string") {
    const reviewError = error as { code: string; status?: unknown; message: string }
    return NextResponse.json(
      { error: reviewError.message ?? "处置失败。", code: reviewError.code },
      { status: typeof reviewError.status === "number" ? reviewError.status : 500 },
    )
  }
  return NextResponse.json({ error: "处置服务不可用。", code: "review-store-unavailable" }, { status: 500 })
}

export function createReviewReturnHandler(service: ReviewHandoffService = getReviewHandoffService()) {
  return async function handleReviewReturn(request: NextRequest) {
    const authError = dispositionAuth(request)
    if (authError) return authError

    let body: Record<string, unknown>
    try {
      const parsed = (await request.json()) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be object")
      body = parsed as Record<string, unknown>
    } catch {
      return NextResponse.json({ error: "Invalid JSON body", code: "review-body-invalid" }, { status: 400 })
    }

    const keys = Object.keys(body)
    if (keys.length !== 3 || !keys.includes("taskId") || !keys.includes("snapshotId") || !keys.includes("reason")) {
      return NextResponse.json(
        { error: "请求体只允许 taskId、snapshotId、reason，不接受 verdict。", code: "review-body-invalid" },
        { status: 400 },
      )
    }
    const taskId = body.taskId
    const snapshotId = body.snapshotId
    const reason = body.reason
    if (![taskId, snapshotId, reason].every((value) => typeof value === "string" && value.trim())) {
      return NextResponse.json(
        { error: "taskId、snapshotId、reason 必须是非空字符串。", code: "review-body-invalid" },
        { status: 400 },
      )
    }

    try {
      const result = await service.returnHandoff({
        taskId: taskId as string,
        snapshotId: snapshotId as string,
        reason: reason as string,
      })
      return NextResponse.json({
        item: { id: result.item.id, status: result.item.status },
        reused: result.reused,
        ...(result.meter ? { meter: result.meter } : {}),
      })
    } catch (error) {
      return errorResponse(error)
    }
  }
}

export const POST = createReviewReturnHandler()
