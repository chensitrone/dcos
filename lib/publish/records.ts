import type { PublishDryRunResult } from "@/lib/publish/types"

export function isPublishDryRunEligible(status: string) {
  return status === "已完成"
}

export function publishAuditMessage(
  saved: boolean,
  repeated: boolean,
  status: PublishDryRunResult["status"],
) {
  if (!saved) return "预演结果已生成，但审计记录未保存。"
  if (repeated) return "内容未变化，已更新原有预演记录。"
  return status === "dry-run-ready" ? "发布预演已生成并保存。" : "校验失败已记录。"
}

export function upsertPublishDryRunRecord(
  records: PublishDryRunResult[],
  incoming: PublishDryRunResult,
) {
  const key = incoming.idempotencyKey
  if (!key) return { records: [...records, incoming], repeated: false }

  const index = records.findIndex((record) => record.idempotencyKey === key)
  if (index === -1) return { records: [...records, incoming], repeated: false }

  const next = [...records]
  next[index] = { ...incoming, id: records[index].id }
  return { records: next, repeated: true }
}

export function getRecentPublishRecords(
  records: PublishDryRunResult[],
  taskId: string,
  limit = 3,
) {
  return records
    .filter((record) => record.taskId === taskId)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, limit)
}
