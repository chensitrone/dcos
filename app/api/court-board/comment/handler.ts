import { NextRequest, NextResponse } from "next/server"
import type { Comment, CourtBoardItem } from "@/lib/types"
import { toIsoSecondsBeijing } from "@/lib/court-board"
import { courtBoardStore, type CourtBoardStore } from "@/lib/court-board-store"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"

/**
 * @file court_board comment append endpoint.
 *
 * POST /api/court-board/comment appends one comment to a specific board item.
 * Public writes support report, suggestion, and reminder. Structured review
 * comments are reserved for the server-side review orchestrator.
 *
 * Security:
 * - Scripts and agents must send X-DCOS-API-Key (same as /api/fanbox).
 * - Browser same-origin requests use the dcos_write_token cookie issued by
 *   /api/remote-auth (DCOS-AUTH-XFF-HARDENING-1: spoofable browser headers are
 *   no longer accepted as identity).
 * - Default dry-run: only writes when DCOS_ALLOW_JSON_WRITE=true.
 *
 * This endpoint only appends comments and does not change task status. After a
 * write, the item still waits for chancellor approval before dispatch or
 * review.
 */

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const commentTypes = new Set<Comment["type"]>(["汇报", "建议", "提醒"])

// 输入硬化上限：防超长灌注与控制字符/替换字符污染审计链。
const MAX_BODY_LENGTH = 10_000
const MAX_ROLE_LENGTH = 50
const MAX_TASK_ID_LENGTH = 100
// 禁止 C0/C1 控制字符（保留 \n \r \t）与 U+FFFD 替换字符
const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/

type CommentRequestBody = {
  taskId?: unknown
  role?: unknown
  type?: unknown
  body?: unknown
  verdict?: unknown
  dryRun?: unknown
}

function bodyPreview(body: string, maxLen = 120) {
  return body.length > maxLen ? `${body.slice(0, maxLen)}…` : body
}

function parseComment(body: CommentRequestBody) {
  if (body.type === "审核") {
    return { error: "结构化审核评论只允许由服务端终审编排原子写入" }
  }
  if (body.verdict !== undefined) {
    return { error: "通用评论接口不接受 verdict；请使用服务端终审编排" }
  }
  if (
    typeof body.taskId !== "string" ||
    typeof body.role !== "string" ||
    typeof body.type !== "string" ||
    typeof body.body !== "string" ||
    !commentTypes.has(body.type as Comment["type"]) ||
    !body.body.trim()
  ) {
    return { error: "请求体必须包含 taskId、role、type、body，且 type 必须是汇报/建议/提醒" }
  }

  if (body.taskId.length > MAX_TASK_ID_LENGTH) {
    return { error: `taskId 超长（上限 ${MAX_TASK_ID_LENGTH} 字符）` }
  }
  if (body.role.length > MAX_ROLE_LENGTH || !body.role.trim()) {
    return { error: `role 必须非空且不超过 ${MAX_ROLE_LENGTH} 字符` }
  }
  if (body.body.length > MAX_BODY_LENGTH) {
    return { error: `body 超长（上限 ${MAX_BODY_LENGTH} 字符）` }
  }
  if (FORBIDDEN_CHARS.test(body.role) || FORBIDDEN_CHARS.test(body.body)) {
    return { error: "role/body 含控制字符或 U+FFFD 替换字符，拒绝写入以保护审计链" }
  }

  const comment: Comment = {
    ts: toIsoSecondsBeijing(new Date()),
    role: body.role,
    type: body.type as Comment["type"],
    body: body.body,
  }

  return { taskId: body.taskId, comment }
}

type CommentWriteOutcome =
  | { missing: true }
  | { missing: false; item: CourtBoardItem }

export function createCourtBoardCommentHandler(store: CourtBoardStore = courtBoardStore) {
  return async function handleCourtBoardComment(request: NextRequest) {
    // DCOS-AUTH-XFF-HARDENING-1：显式凭据（operator token / API key / 登录 cookie）。
    const writeAuth = checkDcosWriteAccess(request)
    if (writeAuth) return writeAuth

    let parsed: { taskId: string; comment: Comment } | { error: string }
    let requestBody: CommentRequestBody
    try {
      requestBody = (await request.json()) as CommentRequestBody
      parsed = parseComment(requestBody)
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    }
    if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })

    const requestedDryRun = requestBody.dryRun === true
    const allowWrite = process.env.DCOS_ALLOW_JSON_WRITE === "true"
    if (requestedDryRun || !allowWrite) {
      try {
        const exists = (await store.read()).some((item) => item.id === parsed.taskId)
        if (!exists) return NextResponse.json({ error: "未找到对应议事厅任务" }, { status: 404 })
      } catch (error) {
        const message = error instanceof Error ? error.message : "court_board.json 读取失败"
        return NextResponse.json({ error: message }, { status: 500 })
      }
      return NextResponse.json({
        ok: true,
        success: true,
        dryRun: true,
        wroteCourtBoard: false,
        taskId: parsed.taskId,
        comment: {
          role: parsed.comment.role,
          type: parsed.comment.type,
          bodyPreview: bodyPreview(parsed.comment.body),
          verdict: null,
        },
        note: requestedDryRun
          ? "Request-level dryRun=true was honored. court_board.json was not modified."
          : "Comment accepted in dry-run. court_board.json was not modified. Set DCOS_ALLOW_JSON_WRITE=true to enable local file writes.",
      })
    }

    try {
      const outcome = await store.update<CommentWriteOutcome>((items) => {
        const itemIndex = items.findIndex((item) => item.id === parsed.taskId)
        if (itemIndex < 0) return { result: { missing: true as const } }
        const item = items[itemIndex]
        const comments = [...(item?.comments ?? []), parsed.comment]
        const nextItems = items.map((current, index) => index === itemIndex ? { ...current, comments } : current)
        return { next: nextItems, result: { missing: false as const, item: nextItems[itemIndex] } }
      })
      if (outcome.missing) return NextResponse.json({ error: "未找到对应议事厅任务" }, { status: 404 })
      return NextResponse.json({
        ok: true,
        success: true,
        dryRun: false,
        item: outcome.item,
        comment: parsed.comment,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : "court_board.json 评论写入失败"
      return NextResponse.json({ error: message }, { status: 500 })
    }
  }
}

export const POST = createCourtBoardCommentHandler()
