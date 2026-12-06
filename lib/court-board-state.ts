import type { Comment, CourtBoardStatus } from "@/lib/types"

/**
 * @file court_board 状态机（RULE-DONE-001 完成权分离的代码化）。
 *
 * 迁移图：
 *   open           → in_progress | blocked | needs_human
 *   in_progress    → review_pending | blocked | needs_human   （交付必须提审，不能直接 done）
 *   review_pending → done | open | in_progress | needs_human  （done 仅供内部终审事务）
 *   blocked        → open | in_progress
 *   needs_human    → done | open                              （中书令朱批快道，不设审核评论卡）
 *   done           → open                                     （重开）
 *
 * 纯函数、无 IO，供 API 端点与后续测试共用。
 */

const LEGAL_TRANSITIONS: Record<CourtBoardStatus, CourtBoardStatus[]> = {
  open: ["in_progress", "blocked", "needs_human"],
  in_progress: ["review_pending", "blocked", "needs_human"],
  review_pending: ["done", "open", "in_progress", "needs_human"],
  blocked: ["open", "in_progress"],
  needs_human: ["done", "open"],
  done: ["open"],
}

/** 新建工单允许的初始状态：不允许生而 done / review_pending。 */
const LEGAL_INITIAL: CourtBoardStatus[] = ["open", "in_progress", "blocked", "needs_human"]

export function hasApprovedReview(comments: Comment[] | undefined): boolean {
  return (comments ?? []).some((comment) => comment.type === "审核" && comment.verdict === "通过")
}

export function validateInitialStatus(status: CourtBoardStatus): string | null {
  if (!LEGAL_INITIAL.includes(status)) {
    return `新建工单不允许初始状态「${status}」；允许：${LEGAL_INITIAL.join("/")}`
  }
  return null
}

export function validateTransition(
  current: CourtBoardStatus,
  next: CourtBoardStatus,
  existingComments: Comment[] | undefined,
): string | null {
  if (current === next) return null

  const allowed = LEGAL_TRANSITIONS[current] ?? []
  if (!allowed.includes(next)) {
    return `非法状态迁移：${current} → ${next}；${current} 只允许迁移到 ${allowed.join("/") || "（终态）"}`
  }

  if (next === "done" && current === "review_pending" && !hasApprovedReview(existingComments)) {
    return "review_pending → done 需要御史台「审核·通过」评论（RULE-DONE-001 完成权分离）；请先经 /api/court-board/comment 提交审核，或走 needs_human 朱批通道"
  }

  return null
}

export function validatePublicTransition(
  current: CourtBoardStatus,
  next: CourtBoardStatus,
  existingComments: Comment[] | undefined,
): string | null {
  if (current === "review_pending" && next === "done") {
    return "review_pending → done 只能由服务端终审编排原子写入，通用状态接口无完成权。"
  }
  if (current === "needs_human" && next === "done") {
    return "needs_human → done 只能由专用人类终审端点（/api/collab/signoff 或 /api/court-board/decision-approval）写入，通用状态接口无完成权。"
  }
  return validateTransition(current, next, existingComments)
}
