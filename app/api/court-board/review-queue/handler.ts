import { NextRequest, NextResponse } from "next/server"

import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import type { ReviewQueueService } from "@/lib/review/queue"
import { getReviewQueueService } from "@/lib/review/runtime"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export function createReviewQueueHandler(service: ReviewQueueService = getReviewQueueService()) {
  return async function handleReviewQueue(request: NextRequest) {
    const access = checkDcosReadAccess(request)
    if (access) return access
    try {
      return NextResponse.json({ queue: await service.getQueue() })
    } catch {
      return NextResponse.json(
        { error: "审核队列投影服务不可用。", code: "review-queue-unavailable" },
        { status: 500 },
      )
    }
  }
}

export const GET = createReviewQueueHandler()
