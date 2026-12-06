import type { CourtBoardItem } from "@/lib/types"

/** 同一协议也由独立打包的 MCP 使用；不包含状态/时间，后两者另行核对。 */
export function decisionProposalContent(item: CourtBoardItem): string {
  return JSON.stringify([
    "dcos.decision.proposal.v1", item.id, item.threadId, item.projectId, item.project ?? null,
    item.type, item.title, item.body, item.fromOfficialId, item.toOfficialId,
  ])
}

export function decisionApprovalMatches(item: CourtBoardItem, proposalDigest: string): boolean {
  const record = item.decisionApproval
  return Boolean(record && (item.type === "question" || item.type === "escalation") &&
    item.status === "done" && record.schemaVersion === 1 &&
    record.authority === "authenticated_operator" &&
    (record.verdict === "approved" || record.verdict === "rejected") &&
    typeof record.rationale === "string" && Boolean(record.rationale.trim()) &&
    typeof record.idempotencyKey === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(record.idempotencyKey) &&
    Number.isFinite(Date.parse(record.sourceUpdatedAt)) && Number.isFinite(Date.parse(record.decidedAt)) &&
    record.decidedAt === item.updatedAt && record.proposalDigest === proposalDigest)
}
