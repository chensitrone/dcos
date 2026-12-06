import { NextRequest, NextResponse } from "next/server"
import type { Comment, CourtBoardHeartbeat } from "@/lib/types"
import {
  HEARTBEAT_ROLE,
  buildHeartbeatSuggestion,
  calculateCourtBoardHeartbeat,
  hasHeartbeatSuggestionOn,
  toIsoSecondsBeijing,
} from "@/lib/court-board"
import { courtBoardStore, readCourtBoardItems } from "@/lib/court-board-store"
import { checkDcosReadAccess, checkDcosWriteAccess } from "@/lib/dcos-api-auth"

/**
 * @file 宰相心跳服务端入口（分层自动的第一块砖）。
 *
 * GET  /api/heartbeat  鉴权只读：基于当前议事厅运行态计算心跳，返回 JSON，不写任何数据。
 * POST /api/heartbeat  巡检落盘：计算心跳并把建议整理成一条 type=建议 的评论
 *                      追加到焦点工单。永不改状态、永不唤醒真实 Agent。
 *
 * 闸门（与 court-board 系端点完全对齐）：
 * - GET/POST 均要求显式凭据（operator token、API key 或已登录 cookie）；
 * - DCOS_ALLOW_JSON_WRITE!=true 时 POST 退化为 dry-run 预览；
 * - 同日幂等：焦点工单当天已有心跳建议则跳过（wrote:false, skipped:"already-suggested-today"）；
 * - 写入走 court-board-store 原子写 + 轮转备份。
 *
 * 预期由系统级计划任务（scripts/heartbeat-dispatch.ps1）每日触发；
 * server 未运行时脚本静默跳过，本端点自身无任何常驻调度。
 */

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type HeartbeatPostResult =
  | { ok: true; wrote: false; skipped: string; heartbeat: CourtBoardHeartbeat; note?: string; preview?: Comment }
  | { ok: true; wrote: true; targetItemId: string; comment: Comment; heartbeat: CourtBoardHeartbeat }

export async function GET(request: NextRequest) {
  const readAuth = checkDcosReadAccess(request)
  if (readAuth) return readAuth

  const items = await readCourtBoardItems()
  const heartbeat = calculateCourtBoardHeartbeat(items)
  return NextResponse.json({ ok: true, heartbeat })
}

export async function POST(request: NextRequest) {
  // DCOS-AUTH-XFF-HARDENING-1：显式凭据（operator token / API key / 登录 cookie）。
  const writeAuth = checkDcosWriteAccess(request)
  if (writeAuth) return writeAuth

  const result = await courtBoardStore.update<HeartbeatPostResult>((items) => {
    const heartbeat = calculateCourtBoardHeartbeat(items)
    if (!heartbeat.focusThreadId) {
      return { result: { ok: true, wrote: false, skipped: "no-unresolved-items", heartbeat } }
    }

    const focusItem = items.find((item) => item.threadId === heartbeat.focusThreadId)
    if (!focusItem) {
      return { result: { ok: true, wrote: false, skipped: "focus-item-missing", heartbeat } }
    }

    const ts = toIsoSecondsBeijing()
    const dayPrefix = ts.slice(0, 10)
    if (hasHeartbeatSuggestionOn(focusItem.comments, dayPrefix)) {
      return { result: { ok: true, wrote: false, skipped: "already-suggested-today", heartbeat } }
    }

    const comment: Comment = {
      ts,
      role: HEARTBEAT_ROLE,
      type: "建议",
      body: buildHeartbeatSuggestion(heartbeat),
    }
    if (process.env.DCOS_ALLOW_JSON_WRITE !== "true") {
      return {
        result: {
          ok: true,
          wrote: false,
          skipped: "dry-run",
          note: "Set DCOS_ALLOW_JSON_WRITE=true to enable suggestion writes.",
          preview: comment,
          heartbeat,
        },
      }
    }

    const nextItems = items.map((item) =>
      item.id === focusItem.id ? { ...item, comments: [...(item.comments ?? []), comment] } : item,
    )
    return { next: nextItems, result: { ok: true, wrote: true, targetItemId: focusItem.id, comment, heartbeat } }
  })

  return NextResponse.json(result)
}
