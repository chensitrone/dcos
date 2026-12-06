import { NextRequest, NextResponse } from "next/server"

import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"
import { ImageInspectionError, inspectImagePaths } from "@/lib/publish/image-inspection"
import type { PublishDryRunFailure } from "@/lib/publish/types"
import {
  buildXiaohongshuDryRunRecord,
  normalizePublishDryRunRequest,
} from "@/lib/publish/xiaohongshu-dry-run"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function taskIdFrom(input: unknown) {
  if (typeof input !== "object" || input === null) return "UNKNOWN"
  const taskId = (input as Record<string, unknown>).taskId
  return typeof taskId === "string" && taskId.trim() ? taskId.trim() : "UNKNOWN"
}

function validationFailure(taskId: string, errors: string[], now = new Date()): PublishDryRunFailure {
  return {
    id: "PUB-DRY-FAILED-" + now.getTime(),
    taskId,
    status: "validation-failed",
    errors,
    createdAt: now.toISOString(),
  }
}

export async function POST(request: NextRequest) {
  // DCOS-AUTH-XFF-HARDENING-1：发布预演也需显式凭据（涉及图片路径检查）。
  const writeAuth = checkDcosWriteAccess(request)
  if (writeAuth) return writeAuth

  const body: unknown = await request.json().catch(() => null)
  const normalized = normalizePublishDryRunRequest(body)

  if (!normalized.request) {
    return NextResponse.json(validationFailure(taskIdFrom(body), normalized.errors), { status: 400 })
  }

  try {
    const imageChecks = await inspectImagePaths(normalized.request.images)
    return NextResponse.json(buildXiaohongshuDryRunRecord(normalized.request, imageChecks))
  } catch (error) {
    if (error instanceof ImageInspectionError) {
      return NextResponse.json(
        validationFailure(normalized.request.taskId, error.errors),
        { status: 422 },
      )
    }

    return NextResponse.json(
      { error: "服务端生成发布预演失败。" },
      { status: 500 },
    )
  }
}
