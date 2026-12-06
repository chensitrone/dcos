import path from "node:path"
import { describe, expect, it } from "vitest"

import {
  createPublishFingerprint,
  normalizePublishDraft,
} from "@/lib/publish/draft"
import type { NormalizedPublishDraft } from "@/lib/publish/draft"
import type { PublishImageCheck } from "@/lib/publish/types"

const IMAGE = path.resolve("public/icon-512.png")

function input(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "Z-DC-001",
    platform: "xiaohongshu",
    contentType: "note",
    accountAlias: "meichengfang_test",
    title: " 夏日新品 ",
    note: " 今日上新。 ",
    images: [IMAGE, IMAGE],
    tags: [" 咖啡 ", "", "咖啡", "门店活动"],
    ...overrides,
  }
}

const checks: PublishImageCheck[] = [{ path: IMAGE, size: 512, modifiedAtMs: 1000 }]

describe("normalizePublishDraft", () => {
  it("normalizes one authoritative draft without client approval fields", () => {
    const result = normalizePublishDraft(input({
      taskStatus: "已完成",
      approvalSource: "client-local",
      mode: "execute",
      idempotencyKey: "forged-idempotency-key",
      fingerprint: "forged-fingerprint",
    }))
    expect(result.errors).toEqual([])
    expect(result.draft).toEqual({
      taskId: "Z-DC-001",
      platform: "xiaohongshu",
      contentType: "note",
      accountAlias: "meichengfang_test",
      title: "夏日新品",
      note: "今日上新。",
      images: [IMAGE],
      tags: ["咖啡", "门店活动"],
    })
    expect(result.draft).not.toHaveProperty("taskStatus")
    expect(result.draft).not.toHaveProperty("approvalSource")
    expect(result.draft).not.toHaveProperty("mode")
    expect(result.draft).not.toHaveProperty("idempotencyKey")
    expect(result.draft).not.toHaveProperty("fingerprint")
  })

  it.runIf(process.platform === "win32")(
    "deduplicates equivalent Windows paths across case and separator differences",
    () => {
      const firstPath = String.raw`C:\Content\Menu.PNG`
      const result = normalizePublishDraft(input({
        images: [firstPath, "c:/content/menu.png"],
      }))

      expect(result.errors).toEqual([])
      expect(result.draft?.images).toEqual([path.normalize(firstPath)])
    },
  )

  it("rejects invalid platform, account, content, and relative image paths", () => {
    const result = normalizePublishDraft(input({
      platform: "douyin",
      accountAlias: "门店 1",
      title: " ",
      note: " ",
      images: ["relative/image.png"],
    }))
    expect(result.draft).toBeUndefined()
    expect(result.errors).toEqual(expect.arrayContaining([
      "平台只允许 xiaohongshu。",
      "账号别名只能包含字母、数字、短横线和下划线。",
      "标题不能为空。",
      "正文不能为空。",
    ]))
    expect(result.errors.some((error) => error.startsWith("图片路径必须是绝对路径："))).toBe(true)
  })

  it("creates the known canonical fingerprint for a fixed draft and metadata", () => {
    const draft: NormalizedPublishDraft = {
      taskId: "FIXED-TASK-1",
      platform: "xiaohongshu",
      contentType: "note",
      accountAlias: "fixed_account",
      title: "Fixed title",
      note: "Fixed note",
      images: ["/content/menu.png"],
      tags: ["coffee", "launch"],
    }
    const fixedChecks: PublishImageCheck[] = [{
      path: "/content/menu.png",
      size: 2048,
      modifiedAtMs: 1700000000000,
    }]

    expect(createPublishFingerprint(draft, fixedChecks)).toBe(
      "PUB-XHS-NOTE-d5798bf5ae569474f84b2796acd68343e23efafb721ab8e173ab9ea7fa19a650",
    )
  })

  it.each([
    ["title", { title: "另一标题" }],
    ["note", { note: "另一正文" }],
    ["account", { accountAlias: "another_account" }],
    ["tags", { tags: ["新品"] }],
  ])("changes the fingerprint when %s changes", (_label, overrides) => {
    const first = normalizePublishDraft(input()).draft!
    const second = normalizePublishDraft(input(overrides)).draft!
    expect(createPublishFingerprint(first, checks)).not.toBe(createPublishFingerprint(second, checks))
  })

  it("changes the fingerprint when image metadata changes", () => {
    const draft = normalizePublishDraft(input()).draft!
    expect(createPublishFingerprint(draft, checks)).not.toBe(
      createPublishFingerprint(draft, [{ ...checks[0], modifiedAtMs: 2000 }]),
    )
  })
})
