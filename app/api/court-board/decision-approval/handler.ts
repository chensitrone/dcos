import { NextRequest, NextResponse } from "next/server"
import { courtBoardStore } from "@/lib/court-board-store"
import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import { createDecisionApprovalService, DecisionApprovalError, type DecisionApprovalInput } from "@/lib/decision-approval"

const KEYS = ["decisionId", "verdict", "expectedUpdatedAt", "proposalDigest", "rationale", "idempotencyKey", "confirm"]

/** 操作员裁定提案；API key、任意actor和通用comment均无裁定权。 */
export function createDecisionApprovalHandler(service = createDecisionApprovalService(courtBoardStore)) {
  return async function POST(request: NextRequest) {
    const access = checkDcosOperatorAccess(request)
    if (!access.ok) return NextResponse.json({ error: access.error, code: "decision-approval-operator-denied" }, { status: access.status })
    if (process.env.DCOS_ALLOW_JSON_WRITE !== "true") {
      return NextResponse.json({ error: "人工裁定写入未启用，需要会话级 DCOS_ALLOW_JSON_WRITE=true。", code: "decision-approval-write-disabled" }, { status: 503 })
    }
    try {
      const body: unknown = await request.json()
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== KEYS.length || Object.keys(body).some(key => !KEYS.includes(key))) {
        return NextResponse.json({ error: "裁定请求只能包含专用字段。", code: "decision-approval-invalid" }, { status: 400 })
      }
      const input = body as Record<string, unknown>
      if (KEYS.filter(key => key !== "confirm").some(key => typeof input[key] !== "string") || typeof input.confirm !== "boolean") {
        return NextResponse.json({ error: "裁定字段类型无效。", code: "decision-approval-invalid" }, { status: 400 })
      }
      const result = await service.decide(input as DecisionApprovalInput)
      return NextResponse.json({ ok: true, ...result })
    } catch (error) {
      if (error instanceof DecisionApprovalError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status })
      if (error instanceof SyntaxError) return NextResponse.json({ error: "Invalid JSON body", code: "decision-approval-invalid" }, { status: 400 })
      return NextResponse.json({ error: "人工裁定服务不可用。", code: "decision-approval-unavailable" }, { status: 500 })
    }
  }
}
