import path from "node:path"
import { describe, expect, it } from "vitest"

import {
  buildXiaohongshuDryRunRecord,
  normalizePublishDryRunRequest,
  renderPowerShellCommand,
} from "@/lib/publish/xiaohongshu-dry-run"
import type {
  PublishDryRunRequest,
  PublishImageCheck,
} from "@/lib/publish/types"

const IMAGE_PATH = path.resolve("public/icon-512.png")
const FIXED_NOW = new Date("2026-08-02T01:00:00+08:00")

function baseRequest(overrides: Partial<PublishDryRunRequest> = {}): PublishDryRunRequest {
  return {
    taskId: "Z-DC-001",
    taskStatus: "已完成",
    approvalSource: "client-local",
    platform: "xiaohongshu",
    contentType: "note",
    mode: "dry-run",
    accountAlias: "meichengfang_test",
    title: "夏日新品",
    note: "今日上新，欢迎到店。",
    images: [IMAGE_PATH],
    tags: ["咖啡", "门店活动"],
    ...overrides,
  }
}

function imageChecks(modifiedAtMs = 1000): PublishImageCheck[] {
  return [{ path: IMAGE_PATH, size: 512, modifiedAtMs }]
}

describe("normalizePublishDryRunRequest", () => {
  it("固定契约通过，并稳定去重图片与标签", () => {
    const result = normalizePublishDryRunRequest({
      ...baseRequest(),
      images: [IMAGE_PATH, IMAGE_PATH],
      tags: [" 咖啡 ", "", "门店活动", "咖啡"],
    })

    expect(result.errors).toEqual([])
    expect(result.request?.images).toEqual([IMAGE_PATH])
    expect(result.request?.tags).toEqual(["咖啡", "门店活动"])
  })

  it("拒绝非法账号别名和相对图片路径", () => {
    const result = normalizePublishDryRunRequest({
      ...baseRequest(),
      accountAlias: "门店 1",
      images: ["relative/image.png"],
    })

    expect(result.errors).toContain("账号别名只能包含字母、数字、短横线和下划线。")
    expect(result.errors).toContain(`图片路径必须是绝对路径：${path.normalize("relative/image.png")}`)
  })

  it("拒绝错误状态、平台、内容类型或模式", () => {
    const result = normalizePublishDryRunRequest({
      ...baseRequest(),
      taskId: " ",
      taskStatus: "执行中",
      approvalSource: "server-local",
      platform: "douyin",
      contentType: "video",
      mode: "execute",
    })

    expect(result.request).toBeUndefined()
    expect(result.errors).toEqual(expect.arrayContaining([
      "任务 ID 不能为空。",
      "任务状态必须是“已完成”。",
      "审批来源只允许 client-local。",
      "平台只允许 xiaohongshu。",
      "内容类型只允许 note。",
      "模式只允许 dry-run。",
    ]))
  })

  it("拒绝空标题、正文和图片列表", () => {
    const result = normalizePublishDryRunRequest({
      ...baseRequest(),
      title: " ",
      note: " ",
      images: [],
    })

    expect(result.errors).toEqual(expect.arrayContaining([
      "标题不能为空。",
      "正文不能为空。",
      "至少需要一张图片。",
    ]))
  })

  it("拒绝包含非字符串成员的图片和标签数组", () => {
    const result = normalizePublishDryRunRequest({
      ...baseRequest(),
      images: [IMAGE_PATH, 1],
      tags: ["咖啡", false],
    })

    expect(result.errors).toContain("图片路径必须是字符串数组。")
    expect(result.errors).toContain("标签必须是字符串数组。")
  })
})

describe("PowerShell preview", () => {
  it("逐参数引用并转义单引号，不把预览作为 shell 拼接输入", () => {
    expect(renderPowerShellCommand(["--title", "店长's coffee"])).toBe(
      "sau '--title' '店长''s coffee'",
    )
  })
})

describe("buildXiaohongshuDryRunRecord", () => {
  it("相同内容与素材元数据键相同，素材变化后键变化", () => {
    const normalized = normalizePublishDryRunRequest(baseRequest()).request
    expect(normalized).toBeDefined()

    const first = buildXiaohongshuDryRunRecord(normalized!, imageChecks(), FIXED_NOW)
    const repeated = buildXiaohongshuDryRunRecord(normalized!, imageChecks(), new Date(FIXED_NOW.getTime() + 5000))
    const changed = buildXiaohongshuDryRunRecord(normalized!, imageChecks(2000), FIXED_NOW)

    expect(first.idempotencyKey).toBe(repeated.idempotencyKey)
    expect(first.idempotencyKey).not.toBe(changed.idempotencyKey)
    expect(first.args).toEqual([
      "xiaohongshu",
      "upload-note",
      "--account",
      "meichengfang_test",
      "--images",
      IMAGE_PATH,
      "--title",
      "夏日新品",
      "--note",
      "今日上新，欢迎到店。",
      "--tags",
      "咖啡,门店活动",
    ])
    expect(first.commandPreview).toContain("sau 'xiaohongshu' 'upload-note'")
    expect(first.status).toBe("dry-run-ready")
    expect(first.approvalSource).toBe("client-local")
  })

  it.each([
    ["账号", { accountAlias: "another_account" }],
    ["标题", { title: "另一标题" }],
    ["正文", { note: "另一正文" }],
    ["标签", { tags: ["新品"] }],
  ] satisfies Array<[string, Partial<PublishDryRunRequest>]>) (
    "%s变化后生成新幂等键",
    (_label, overrides) => {
      const original = normalizePublishDryRunRequest(baseRequest()).request!
      const changed = normalizePublishDryRunRequest(baseRequest(overrides)).request!

      expect(
        buildXiaohongshuDryRunRecord(original, imageChecks(), FIXED_NOW).idempotencyKey,
      ).not.toBe(
        buildXiaohongshuDryRunRecord(changed, imageChecks(), FIXED_NOW).idempotencyKey,
      )
    },
  )

  it("图片路径变化后生成新幂等键", () => {
    const changedPath = path.resolve("public/icon-192.png")
    const original = normalizePublishDryRunRequest(baseRequest()).request!
    const changed = normalizePublishDryRunRequest(baseRequest({ images: [changedPath] })).request!

    const originalRecord = buildXiaohongshuDryRunRecord(original, imageChecks(), FIXED_NOW)
    const changedRecord = buildXiaohongshuDryRunRecord(
      changed,
      [{ ...imageChecks()[0], path: changedPath }],
      FIXED_NOW,
    )

    expect(originalRecord.idempotencyKey).not.toBe(changedRecord.idempotencyKey)
  })

  it("没有标签时不生成 --tags 参数", () => {
    const normalized = normalizePublishDryRunRequest(baseRequest({ tags: [] })).request!
    const record = buildXiaohongshuDryRunRecord(normalized, imageChecks(), FIXED_NOW)

    expect(record.args).not.toContain("--tags")
  })
})
