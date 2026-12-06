import { NextRequest, NextResponse } from "next/server"

import {
  executeHumanSignoff,
  HumanSignoffError,
  VERIFIED_HUMAN_SIGNOFF_PROOF,
} from "@/lib/collab-board"
import { courtBoardStore, type CourtBoardStore } from "@/lib/court-board-store"
import { checkDcosHumanSignoffAccess } from "@/lib/dcos-operator-auth"

const ALLOWED_SIGNOFF_KEYS = new Set(["taskId", "action", "note"])

export function createCollabSignoffPostHandler(store: CourtBoardStore = courtBoardStore) {
  return async function POST(request: NextRequest) {
    // 严格校验与 Agent 写令牌物理隔离的专用人类终审凭据；缺失或拿 DCOS_WRITE_TOKEN 调用一律返回 403。
    const humanAccess = checkDcosHumanSignoffAccess(request)
    if (!humanAccess.ok) {
      return NextResponse.json(
        { ok: false, code: humanAccess.code, error: humanAccess.error },
        { status: humanAccess.status },
      )
    }

    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 })
    }

    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return NextResponse.json({ ok: false, error: "请求体必须是 JSON 对象。" }, { status: 400 })
    }

    const body = rawBody as Record<string, unknown>
    const unexpectedKeys = Object.keys(body).filter((key) => !ALLOWED_SIGNOFF_KEYS.has(key))
    if (unexpectedKeys.length > 0) {
      return NextResponse.json(
        { ok: false, error: `请求体禁止携带客户端自报身份字段：${unexpectedKeys.join(", ")}` },
        { status: 400 },
      )
    }

    try {
      const outcome = await executeHumanSignoff(
        {
          taskId: typeof body.taskId === "string" ? body.taskId : "",
          action: body.action as "approve_done" | "return_in_progress",
          note: typeof body.note === "string" ? body.note : undefined,
        },
        { proof: VERIFIED_HUMAN_SIGNOFF_PROOF, operatorLabel: "中书令" },
        store,
      )
      return NextResponse.json({ ok: true, ...outcome })
    } catch (error) {
      if (error instanceof HumanSignoffError) {
        return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status })
      }
      const message = error instanceof Error ? error.message : "人工终审写入失败"
      return NextResponse.json({ ok: false, error: message }, { status: 500 })
    }
  }
}
