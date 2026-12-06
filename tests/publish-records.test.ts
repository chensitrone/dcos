import { describe, expect, it } from "vitest"

import {
  getRecentPublishRecords,
  isPublishDryRunEligible,
  publishAuditMessage,
  upsertPublishDryRunRecord,
} from "@/lib/publish/records"
import type { PublishDryRunRecord } from "@/lib/publish/types"

function makeRecord(
  idempotencyKey: string,
  createdAt: string,
  overrides: Partial<PublishDryRunRecord> = {},
): PublishDryRunRecord {
  return {
    id: "PUB-" + idempotencyKey,
    idempotencyKey,
    taskId: "Z-DC-001",
    taskStatus: "已完成",
    approvalSource: "client-local",
    platform: "xiaohongshu",
    contentType: "note",
    mode: "dry-run",
    accountAlias: "test_account",
    status: "dry-run-ready",
    draft: {
      title: "标题",
      note: "正文",
      images: ["C:\\assets\\1.png"],
      tags: ["咖啡"],
    },
    imageChecks: [{ path: "C:\\assets\\1.png", size: 10, modifiedAtMs: 1000 }],
    args: ["xiaohongshu", "upload-note"],
    commandPreview: "sau 'xiaohongshu' 'upload-note'",
    warnings: [],
    createdAt,
    ...overrides,
  }
}

describe("isPublishDryRunEligible", () => {
  it("只有已完成任务允许显示发布预演", () => {
    expect(isPublishDryRunEligible("已完成")).toBe(true)
    expect(isPublishDryRunEligible("待审核")).toBe(false)
    expect(isPublishDryRunEligible("已归档")).toBe(false)
  })
})

describe("upsertPublishDryRunRecord", () => {
  it("相同幂等键替换原记录并保留原记录 ID", () => {
    const first = makeRecord("SAME", "2026-08-02T00:00:00.000Z")
    const next = makeRecord("SAME", "2026-08-02T01:00:00.000Z", { id: "NEW-ID" })
    const result = upsertPublishDryRunRecord([first], next)

    expect(result.repeated).toBe(true)
    expect(result.records).toHaveLength(1)
    expect(result.records[0].id).toBe(first.id)
    expect(result.records[0].createdAt).toBe(next.createdAt)
  })

  it("不同幂等键新增版本", () => {
    const first = makeRecord("FIRST", "2026-08-02T00:00:00.000Z")
    const second = makeRecord("SECOND", "2026-08-02T01:00:00.000Z")
    const result = upsertPublishDryRunRecord([first], second)

    expect(result.repeated).toBe(false)
    expect(result.records).toHaveLength(2)
  })
})

describe("publishAuditMessage", () => {
  it("审计保存失败时明确说明结果未保存", () => {
    expect(publishAuditMessage(false, false, "dry-run-ready")).toBe(
      "预演结果已生成，但审计记录未保存。",
    )
  })

  it("区分重复内容、成功记录和失败记录", () => {
    expect(publishAuditMessage(true, true, "dry-run-ready")).toBe("内容未变化，已更新原有预演记录。")
    expect(publishAuditMessage(true, false, "dry-run-ready")).toBe("发布预演已生成并保存。")
    expect(publishAuditMessage(true, false, "validation-failed")).toBe("校验失败已记录。")
  })
})

describe("getRecentPublishRecords", () => {
  it("仅返回当前任务并按时间倒序截取", () => {
    const oldRecord = makeRecord("OLD", "2026-08-02T00:00:00.000Z")
    const newRecord = makeRecord("NEW", "2026-08-02T02:00:00.000Z")
    const otherTask = makeRecord("OTHER", "2026-08-02T03:00:00.000Z", { taskId: "OTHER-TASK" })

    expect(getRecentPublishRecords([oldRecord, otherTask, newRecord], "Z-DC-001", 1)).toEqual([newRecord])
  })
})
