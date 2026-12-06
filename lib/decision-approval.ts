import "server-only"

import { createHash } from "node:crypto"
import { toIsoSecondsBeijing } from "@/lib/court-board"
import { validateTransition } from "@/lib/court-board-state"
import { decisionApprovalMatches, decisionProposalContent } from "@/lib/court-board-decision-contract"
import type { CourtBoardStore } from "@/lib/court-board-store"
import type { CourtBoardDecisionApproval, CourtBoardItem } from "@/lib/types"

export type DecisionApprovalInput = {
  decisionId: string
  verdict: "approve" | "reject"
  expectedUpdatedAt: string
  proposalDigest: string
  rationale: string
  idempotencyKey: string
  confirm: boolean
}

type DecisionApprovalResult = {
  preview: boolean
  changed: boolean
  reused: boolean
  item: CourtBoardItem
  proposedVerdict?: "approved" | "rejected"
}

export class DecisionApprovalError extends Error {
  constructor(public readonly code: string, public readonly status: number, message: string) {
    super(message)
    this.name = "DecisionApprovalError"
  }
}

function fail(code: string, status: number, message: string): never {
  throw new DecisionApprovalError(code, status, message)
}

export function decisionProposalDigest(item: CourtBoardItem): string {
  return createHash("sha256").update(decisionProposalContent(item), "utf8").digest("hex")
}

function validate(input: DecisionApprovalInput): void {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(input.decisionId) ||
      !/^[A-Za-z0-9._-]{1,100}$/.test(input.idempotencyKey) ||
      !/^[0-9a-f]{64}$/.test(input.proposalDigest) ||
      !["approve", "reject"].includes(input.verdict) || typeof input.confirm !== "boolean" ||
      typeof input.expectedUpdatedAt !== "string" || input.expectedUpdatedAt.length > 64 ||
      !Number.isFinite(Date.parse(input.expectedUpdatedAt)) ||
      typeof input.rationale !== "string" || !input.rationale.trim() || input.rationale.length > 2000 ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/.test(input.rationale)) {
    fail("decision-approval-invalid", 400, "裁定请求字段无效。")
  }
}

export function createDecisionApprovalService(store: CourtBoardStore, now = () => new Date()) {
  return {
    async decide(input: DecisionApprovalInput) {
      validate(input)
      return store.update<DecisionApprovalResult>((items) => {
        const index = items.findIndex(item => item.id === input.decisionId)
        if (index < 0) fail("decision-approval-not-found", 404, "未找到提案。")
        const item = items[index]
        if (item.type !== "question" && item.type !== "escalation") {
          fail("decision-approval-type", 409, "此通道仅裁定提问/升级提案，不能完成执行任务或终审工单。")
        }
        const digest = decisionProposalDigest(item)
        const verdict = input.verdict === "approve" ? "approved" : "rejected"
        const existing = item.decisionApproval
        if (existing) {
          const exactReplay = existing.idempotencyKey === input.idempotencyKey &&
            existing.verdict === verdict && existing.rationale === input.rationale &&
            existing.sourceUpdatedAt === input.expectedUpdatedAt && existing.proposalDigest === input.proposalDigest
          if (!exactReplay || !decisionApprovalMatches(item, digest)) {
            fail("decision-approval-conflict", 409, "提案已有裁定或已变化；相反/陈旧裁定不能覆盖，请创建新提案。")
          }
          return { result: { preview: false, changed: false, reused: true, item } }
        }
        if (item.status !== "needs_human") {
          fail("decision-approval-state", 409, "提案须先提交到待朱批状态，再进行人工裁定。")
        }
        if (item.updatedAt !== input.expectedUpdatedAt || digest !== input.proposalDigest) {
          fail("decision-approval-stale", 409, "提案内容已变化，请刷新并重新预览。")
        }
        if (!input.confirm) {
          return { result: { preview: true, changed: false, reused: false, item, proposedVerdict: verdict } }
        }
        const transitionError = validateTransition(item.status, "done", item.comments)
        if (transitionError) fail("decision-approval-state", 409, transitionError)
        const record: CourtBoardDecisionApproval = {
          schemaVersion: 1, authority: "authenticated_operator", verdict,
          decidedAt: toIsoSecondsBeijing(now()), sourceUpdatedAt: input.expectedUpdatedAt,
          proposalDigest: digest, rationale: input.rationale, idempotencyKey: input.idempotencyKey,
        }
        const updated = { ...item, decisionApproval: record, status: "done" as const, updatedAt: record.decidedAt }
        return {
          next: items.map((candidate, i) => i === index ? updated : candidate),
          result: { preview: false, changed: true, reused: false, item: updated },
        }
      }).catch((error: unknown) => {
        // Store包裹事务错误；只恢复本服务的领域错误，IO损坏仍保持拒绝。
        if (error instanceof Error && error.cause instanceof DecisionApprovalError) throw error.cause
        throw error
      })
    },
  }
}
