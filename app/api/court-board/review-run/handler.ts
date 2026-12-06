import { NextRequest, NextResponse } from "next/server"

import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import type { ReviewOrchestrator } from "@/lib/review/review-orchestrator"
import { getReviewOrchestrator } from "@/lib/review/runtime"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export function createReviewRunHandler(orchestrator: ReviewOrchestrator = getReviewOrchestrator()) {
  return async function handleReviewRun(request: NextRequest) {
    if (process.env.DCOS_ALLOW_REVIEW_RUN !== "true") {
      return NextResponse.json(
        { error: "御史审查运行未启用（DCOS_ALLOW_REVIEW_RUN=true 仅本次会话有效）。", code: "review-run-disabled" },
        { status: 503 },
      )
    }

    const access = checkDcosOperatorAccess(request)
    if (!access.ok) {
      return NextResponse.json({ error: access.error, code: "review-operator-denied" }, { status: access.status })
    }

    let body: Record<string, unknown>
    try {
      const parsed = (await request.json()) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be object")
      body = parsed as Record<string, unknown>
    } catch {
      return NextResponse.json({ error: "Invalid JSON body", code: "review-body-invalid" }, { status: 400 })
    }

    const keys = Object.keys(body)
    if (keys.length !== 2 || !keys.includes("taskId") || !keys.includes("snapshotId")) {
      return NextResponse.json(
        { error: "请求体只允许 taskId 和 snapshotId，不接受 reviewer/verdict/prompt。", code: "review-body-invalid" },
        { status: 400 },
      )
    }
    const taskId = body.taskId
    const snapshotId = body.snapshotId
    if (typeof taskId !== "string" || !taskId.trim() || typeof snapshotId !== "string" || !snapshotId.trim()) {
      return NextResponse.json(
        { error: "taskId 和 snapshotId 必须是非空字符串。", code: "review-body-invalid" },
        { status: 400 },
      )
    }

    try {
      const outcome = await orchestrator.runReview({ taskId, snapshotId })
      return NextResponse.json(outcome)
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error
        && typeof (error as { code?: unknown }).code === "string") {
        const reviewError = error as { code: string; status?: unknown; message: string }
        return NextResponse.json(
          { error: reviewError.message ?? "御史审查失败。", code: reviewError.code },
          { status: typeof reviewError.status === "number" ? reviewError.status : 500 },
        )
      }
      return NextResponse.json({ error: "御史审查服务不可用。", code: "review-store-unavailable" }, { status: 500 })
    }
  }
}

export const POST = createReviewRunHandler()
