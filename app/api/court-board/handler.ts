import { createHash } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import type { CourtBoardItem, CourtBoardItemType, CourtBoardProject, CourtBoardStatus } from "@/lib/types"
import { courtBoardStore, readCourtBoardItems, type CourtBoardStore } from "@/lib/court-board-store"
import { checkDcosReadAccess, checkDcosWriteAccess } from "@/lib/dcos-api-auth"
import { validateInitialStatus, validatePublicTransition } from "@/lib/court-board-state"
import { decisionProposalContent } from "@/lib/court-board-decision-contract"

/**
 * @file court_board main endpoint for reading and upserting board items.
 *
 * GET /api/court-board reads the court board and supports filtering by
 * ?project=.
 *
 * POST /api/court-board creates or updates a court board item by id. The
 * upsert preserves existing comments, so this endpoint should not be used to
 * append memorials, suggestions, reports, or review notes.
 *
 * Security:
 * - Scripts and agents must send X-DCOS-API-Key (same as /api/fanbox).
 * - Browser same-origin requests use the dcos_write_token cookie issued by
 *   /api/remote-auth (DCOS-AUTH-XFF-HARDENING-1: sec-fetch-site/Origin are
 *   no longer trusted as identity; only explicit credentials count).
 * - Every path validates required fields and status/type enums before writing.
 *
 * Use POST /api/court-board/comment for memorial, suggestion, report, and
 * review comment writes.
 */

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const courtBoardProjects: CourtBoardProject[] = ["BeanLink", "DCOS", "BeanRecruit", "Career"]
const courtBoardStatuses: CourtBoardStatus[] = ["open", "in_progress", "review_pending", "done", "needs_human", "blocked"]
const courtBoardItemTypes: CourtBoardItemType[] = ["task", "result", "review", "question", "escalation"]

type CourtBoardPostOutcome =
  | { error: string; status?: 400 | 409 }
  | { item: CourtBoardItem; items: CourtBoardItem[] }

function validateCourtBoardItem(value: unknown): { item: CourtBoardItem } | { error: string } {
  if (!value || typeof value !== "object") {
    return { error: "请求体必须是 CourtBoardItem 对象" }
  }
  const candidate = value as Record<string, unknown>

  const requiredStrings = ["id", "threadId", "projectId", "title", "fromOfficialId", "toOfficialId"] as const
  const missing = requiredStrings.filter((key) => typeof candidate[key] !== "string" || !(candidate[key] as string).trim())
  if (missing.length > 0) {
    return { error: `缺少必填字符串字段：${missing.join("、")}` }
  }

  if (!courtBoardStatuses.includes(candidate.status as CourtBoardStatus)) {
    return { error: `status 必须是 ${courtBoardStatuses.join("/")} 之一，收到：${String(candidate.status)}` }
  }
  if (!courtBoardItemTypes.includes(candidate.type as CourtBoardItemType)) {
    return { error: `type 必须是 ${courtBoardItemTypes.join("/")} 之一，收到：${String(candidate.type)}` }
  }
  if (candidate.project !== undefined && !courtBoardProjects.includes(candidate.project as CourtBoardProject)) {
    return { error: `project 必须是 ${courtBoardProjects.join("/")} 之一，收到：${String(candidate.project)}` }
  }
  if (candidate.comments !== undefined && !Array.isArray(candidate.comments)) {
    return { error: "comments 必须是数组" }
  }
  if (
    candidate.blockedBy !== undefined &&
    (!Array.isArray(candidate.blockedBy) ||
      candidate.blockedBy.some((dep) => typeof dep !== "string" || !dep.trim()))
  ) {
    return { error: "blockedBy 必须是非空字符串数组" }
  }
  if (candidate.convoyId !== undefined && (typeof candidate.convoyId !== "string" || !candidate.convoyId.trim())) {
    return { error: "convoyId 必须是非空字符串" }
  }

  return { item: candidate as CourtBoardItem }
}

function isCourtBoardProject(value: string | null): value is CourtBoardProject {
  return Boolean(value && courtBoardProjects.includes(value as CourtBoardProject))
}

export async function GET(request: NextRequest) {
  const readAuth = checkDcosReadAccess(request)
  if (readAuth) return readAuth

  try {
    const items = await readCourtBoardItems()
    const project = new URL(request.url).searchParams.get("project")
    const filteredItems = isCourtBoardProject(project) ? items.filter((item) => item.project === project) : items
    return NextResponse.json({ items: filteredItems })
  } catch (error) {
    const message = error instanceof Error ? error.message : "court_board.json 读取失败"
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export function createCourtBoardPostHandler(store: CourtBoardStore = courtBoardStore) {
  return async function handleCourtBoardPost(request: NextRequest) {
    // DCOS-AUTH-XFF-HARDENING-1：显式凭据（operator token / API key / 登录 cookie）。
    // 浏览器 UI 通过 remote-auth 签发 dcos_write_token cookie 后正常写入；
    // sec-fetch-site 同源豁免已移除——该头可伪造，不再作为身份证明。
    const writeAuth = checkDcosWriteAccess(request)
    if (writeAuth) return writeAuth

    try {
      const parsed = validateCourtBoardItem((await request.json()) as unknown)
      if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })
      // Compare-and-set metadata is a request precondition, never Board content.
      const { expectedUpdatedAt, expectedProposalDigest, ...item } = parsed.item as CourtBoardItem & {
        expectedUpdatedAt?: unknown
        expectedProposalDigest?: unknown
      }

      const outcome = await store.update<CourtBoardPostOutcome>((items) => {
        const existingItem = items.find((current) => current.id === item.id)
        if (existingItem && existingItem.type !== item.type) {
          return { result: { error: "记录类型不能通过通用接口转换，请新建对应类型的记录。" } }
        }
        if (item.decisionApproval !== undefined &&
            JSON.stringify(item.decisionApproval) !== JSON.stringify(existingItem?.decisionApproval)) {
          return { result: { error: "决策裁定只能由专用操作员端点写入。" } }
        }
        const legacyApprovedDecision = existingItem &&
          (existingItem.type === "question" || existingItem.type === "review" || existingItem.type === "escalation") &&
          existingItem.status === "done" &&
          (existingItem.comments ?? []).findLast(comment => comment.type === "审核")?.verdict === "通过"
        if (existingItem && (existingItem.decisionApproval !== undefined || legacyApprovedDecision) &&
            (decisionProposalContent(item) !== decisionProposalContent(existingItem) ||
             item.status !== existingItem.status || item.updatedAt !== existingItem.updatedAt)) {
          return { result: { error: "已裁定提案的内容和裁定状态不能覆写，请创建新提案。" } }
        }
        if (!existingItem && item.comments?.some(comment => comment.type === "审核" || comment.verdict !== undefined)) {
          return { result: { error: "新建记录不能注入结构化审核结论。" } }
        }
        if (!existingItem && (item.lastReview !== undefined || item.claimedBy !== undefined || item.claimedAt !== undefined)) {
          return { result: { error: "新建记录不能通过通用接口伪造 lastReview / claimedBy / claimedAt。" } }
        }
        if (
          existingItem &&
          item.lastReview !== undefined &&
          JSON.stringify(item.lastReview) !== JSON.stringify(existingItem.lastReview)
        ) {
          return { result: { error: "结构化审查结论 lastReview 只能由受控审查通道写入。" } }
        }
        if (
          existingItem &&
          ((item.claimedBy !== undefined && item.claimedBy !== existingItem.claimedBy) ||
            (item.claimedAt !== undefined && item.claimedAt !== existingItem.claimedAt))
        ) {
          return { result: { error: "领单主体 claimedBy / claimedAt 只能由受控领单或终审通道变更。" } }
        }
        const queueDecision = existingItem && (item.type === "question" || item.type === "escalation") &&
          existingItem.status === "open" && item.status === "needs_human"
        if (queueDecision) {
          if (typeof expectedUpdatedAt !== "string" || !Number.isFinite(Date.parse(expectedUpdatedAt)) ||
              typeof expectedProposalDigest !== "string" || !/^[a-f0-9]{64}$/.test(expectedProposalDigest)) {
            return { result: { error: "提交朱批必须包含有效的原更新时间和提案摘要。" } }
          }
          const content = decisionProposalContent(existingItem)
          const digest = createHash("sha256").update(content, "utf8").digest("hex")
          if (expectedUpdatedAt !== existingItem.updatedAt || expectedProposalDigest !== digest ||
              decisionProposalContent(item) !== content) {
            return { result: { error: "提案已变化，请刷新后重新提交朱批。", status: 409 } }
          }
        } else if (expectedUpdatedAt !== undefined || expectedProposalDigest !== undefined) {
          return { result: { error: "提案状态已变化，请刷新后重新提交朱批。", status: 409 } }
        }
        const transitionError = existingItem
          ? validatePublicTransition(existingItem.status, item.status, existingItem.comments)
          : validateInitialStatus(item.status)
        if (transitionError) return { result: { error: transitionError } }

        const nextItem: CourtBoardItem = queueDecision
          ? { ...existingItem, status: "needs_human", updatedAt: new Date().toISOString() }
          : {
            ...item,
            project: existingItem?.project ?? item.project,
            comments: existingItem?.comments ?? item.comments ?? [],
            ...(existingItem?.lastReview !== undefined ? { lastReview: existingItem.lastReview } : {}),
            ...(existingItem?.claimedBy !== undefined ? { claimedBy: existingItem.claimedBy } : {}),
            ...(existingItem?.claimedAt !== undefined ? { claimedAt: existingItem.claimedAt } : {}),
          }
        // 接收UI携带的原值，但忽略其省略/删除；只能由专用端点写入。
        if (existingItem && existingItem.decisionApproval !== undefined) nextItem.decisionApproval = existingItem.decisionApproval
        const nextItems = [...items.filter((current) => current.id !== item.id), nextItem]
        return { next: nextItems, result: { item: nextItem, items: nextItems } }
      })

      if ("error" in outcome) return NextResponse.json({ error: outcome.error }, { status: outcome.status ?? 400 })
      return NextResponse.json(outcome)
    } catch (error) {
      const message = error instanceof Error ? error.message : "court_board.json 写入失败"
      return NextResponse.json({ error: message }, { status: 500 })
    }
  }
}

export const POST = createCourtBoardPostHandler()
