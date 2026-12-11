/**
 * POST /api/court-board/finalize — DCOS-INDEPENDENT-REVIEW-RUNTIME-1 受控 Board finalization。
 *
 * RULE-REVIEW-004:verdict 不等于 done。本端点是把「durable approve verdict」转换为
 * Board 状态迁移的唯一受控通道:
 *   evidence → verdict(durable)→ controlled finalization → Board transition。
 *
 * 安全:
 * - 操作员凭据(DCOS_WRITE_TOKEN)+ DCOS_ALLOW_JSON_WRITE(会话级写闸)。
 * - 必须提供 verdictId;服务端从 ReviewVerdictStore 读取 durable verdict。
 * - verdict 缺失 → REVIEW_VERDICT_REQUIRED;evidenceDigest 失配 → EVIDENCE_DIGEST_MISMATCH。
 * - 仅 approve 进入 done;reject/needs_human 不直接 done(走其他合法路径)。
 * - Board 写入复用 appendReviewVerdictAndTransition(原子;review_pending→done 需 审核·通过)。
 */
import { join } from "node:path"
import { NextRequest, NextResponse } from "next/server"

import { checkDcosHumanSignoffAccess, checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import { courtBoardStore } from "@/lib/court-board-store"
import { createReviewAuthorityService } from "@/lib/review-authority/apply"
import { ReviewVerdictStore } from "@/lib/review-authority/store"
import { EVIDENCE_DIGEST_MISMATCH, REVIEW_VERDICT_REQUIRED } from "@/lib/review-authority/types"
import { toIsoSecondsBeijing } from "@/lib/court-board"
import type { Comment } from "@/lib/types"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const BODY_KEYS = new Set(["taskId", "verdictId", "currentEvidenceDigest"])

export function createFinalizeHandler(
  deps: {
    authority?: ReturnType<typeof createReviewAuthorityService>
    verdictsRoot?: string
  } = {},
) {
  const authority = deps.authority ?? createReviewAuthorityService({
    verdicts: new ReviewVerdictStore(deps.verdictsRoot ?? joinData("review_verdicts")),
  })
  return async function handleFinalize(request: NextRequest) {
    const access = checkDcosOperatorAccess(request)
    if (!access.ok) {
      return NextResponse.json({ error: access.error, code: "finalize-operator-denied" }, { status: access.status })
    }
    const signoff = checkDcosHumanSignoffAccess(request)
    if (!signoff.ok) {
      return NextResponse.json({ error: signoff.error, code: signoff.code }, { status: signoff.status })
    }
    if (process.env.DCOS_ALLOW_JSON_WRITE !== "true") {
      return NextResponse.json(
        { error: "受控入库写入未启用：需要会话级 DCOS_ALLOW_JSON_WRITE=true。", code: "finalize-write-disabled" },
        { status: 503 },
      )
    }

    let body: Record<string, unknown>
    try {
      const parsed = (await request.json()) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be object")
      body = parsed as Record<string, unknown>
    } catch {
      return NextResponse.json({ error: "Invalid JSON body", code: "finalize-body-invalid" }, { status: 400 })
    }
    const unknown = Object.keys(body).filter((key) => !BODY_KEYS.has(key))
    if (unknown.length > 0) {
      return NextResponse.json({ error: `请求体含未知字段：${unknown.join("、")};只允许 taskId/verdictId/currentEvidenceDigest。`, code: "finalize-body-invalid" }, { status: 400 })
    }
    const taskId = body.taskId
    const verdictId = body.verdictId
    const currentEvidenceDigest = body.currentEvidenceDigest
    if (typeof taskId !== "string" || !taskId.trim()
      || typeof verdictId !== "string" || !verdictId.trim()
      || typeof currentEvidenceDigest !== "string" || !currentEvidenceDigest.trim()) {
      return NextResponse.json(
        { error: "taskId / verdictId / currentEvidenceDigest 必须是非空字符串。", code: "finalize-body-invalid" },
        { status: 400 },
      )
    }

    try {
      const gate = await authority.checkFinalization({
        verdictId,
        currentEvidenceDigest,
      })
      if (!gate.ok) {
        const code = gate.kind === "digest_mismatch" ? EVIDENCE_DIGEST_MISMATCH : gate.kind === "verdict_required" ? REVIEW_VERDICT_REQUIRED : "REVIEW_NOT_APPROVE"
        return NextResponse.json({ error: gate.detail, code, verdictId }, { status: gate.kind === "digest_mismatch" ? 409 : 403 })
      }
      const verdict = gate.verdict
      if (verdict.ticketId !== taskId) {
        return NextResponse.json({ error: "verdict.ticketId 与 taskId 不一致。", code: "FINALIZE_TICKET_MISMATCH" }, { status: 409 })
      }

      // 受控 Board 写入:review_pending → done(原子;appendReviewVerdictAndTransition 强制 审核·通过)
      const comment: Comment = {
        ts: toIsoSecondsBeijing(new Date()),
        role: "御史台",
        type: "审核",
        verdict: "通过",
        body: [
          "【受控终审通过】",
          `verdictId：${verdict.verdictId}`,
          `reviewer：${verdict.reviewerId}${verdict.reviewerRuntimeId ? " / " + verdict.reviewerRuntimeId : ""}`,
          `executionId：${verdict.executionId}`,
          `operationId：${verdict.operationId}`,
          `evidenceDigest：${verdict.evidenceDigest}`,
          "依据 RULE-REVIEW-004,本终审通过经受控 finalization 转换,不代表 execution 自身成功。",
        ].join("\n"),
      }
      const outcome = await courtBoardStore.appendReviewVerdictAndTransition({
        taskId,
        comment,
        nextStatus: "done",
        idempotencyKey: `finalize:${verdict.verdictId}`,
      })
      return NextResponse.json({
        ok: true,
        reused: outcome.reused,
        item: { id: outcome.item.id, status: outcome.item.status },
        verdictId,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : "受控终审服务不可用。"
      return NextResponse.json({ error: message, code: "finalize-store-unavailable" }, { status: 500 })
    }
  }
}

function joinData(name: string): string {
  return join(process.cwd(), "data", name)
}

export const POST = createFinalizeHandler()
