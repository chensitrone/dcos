import { createHash } from "node:crypto"
import path from "node:path"

import type { PublishImageCheck } from "@/lib/publish/types"

export type NormalizedPublishDraft = {
  taskId: string
  platform: "xiaohongshu"
  contentType: "note"
  accountAlias: string
  title: string
  note: string
  images: string[]
  tags: string[]
}

export type PublishDraftNormalization = {
  draft?: NormalizedPublishDraft
  errors: string[]
}

const ACCOUNT_ALIAS_PATTERN = /^[A-Za-z0-9_-]+$/

function asObject(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null ? input as Record<string, unknown> : {}
}

function normalizeString(value: unknown) {
  return typeof value === "string" ? value.trim() : ""
}

function normalizeStringArray(value: unknown) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
}

function uniqueStable(values: string[], key: (value: string) => string = (value) => value) {
  const seen = new Set<string>()
  return values.filter((value) => {
    const normalizedKey = key(value)
    if (seen.has(normalizedKey)) return false
    seen.add(normalizedKey)
    return true
  })
}

function pathKey(value: string) {
  return process.platform === "win32" ? value.toLowerCase() : value
}

export function normalizePublishDraft(input: unknown): PublishDraftNormalization {
  const value = asObject(input)
  const errors: string[] = []

  const taskId = normalizeString(value.taskId)
  const platform = normalizeString(value.platform)
  const contentType = normalizeString(value.contentType)
  const accountAlias = normalizeString(value.accountAlias)
  const title = normalizeString(value.title)
  const note = normalizeString(value.note)
  const rawImages = normalizeStringArray(value.images)
  const tags = uniqueStable(normalizeStringArray(value.tags))
  const images = uniqueStable(rawImages.map((imagePath) => path.normalize(imagePath)), pathKey)

  if (!Array.isArray(value.images) || value.images.some((item) => typeof item !== "string")) {
    errors.push("图片路径必须是字符串数组。")
  }
  if (!Array.isArray(value.tags) || value.tags.some((item) => typeof item !== "string")) {
    errors.push("标签必须是字符串数组。")
  }
  if (!taskId) errors.push("任务 ID 不能为空。")
  if (platform !== "xiaohongshu") errors.push("平台只允许 xiaohongshu。")
  if (contentType !== "note") errors.push("内容类型只允许 note。")
  if (!accountAlias || !ACCOUNT_ALIAS_PATTERN.test(accountAlias)) {
    errors.push("账号别名只能包含字母、数字、短横线和下划线。")
  }
  if (!title) errors.push("标题不能为空。")
  if (!note) errors.push("正文不能为空。")
  if (images.length === 0) errors.push("至少需要一张图片。")
  for (const imagePath of images) {
    if (!path.isAbsolute(imagePath)) errors.push("图片路径必须是绝对路径：" + imagePath)
  }

  if (errors.length > 0) return { errors }

  return {
    errors,
    draft: {
      taskId,
      platform: "xiaohongshu",
      contentType: "note",
      accountAlias,
      title,
      note,
      images,
      tags,
    },
  }
}

export function createPublishFingerprint(
  draft: NormalizedPublishDraft,
  imageChecks: PublishImageCheck[],
): string {
  const fingerprint = JSON.stringify({
    taskId: draft.taskId,
    platform: draft.platform,
    contentType: draft.contentType,
    accountAlias: draft.accountAlias,
    title: draft.title,
    note: draft.note,
    tags: draft.tags,
    images: imageChecks.map((image) => ({
      path: image.path,
      size: image.size,
      modifiedAtMs: image.modifiedAtMs,
    })),
  })

  return "PUB-XHS-NOTE-" + createHash("sha256").update(fingerprint).digest("hex")
}

export function buildSauUploadArgs(draft: NormalizedPublishDraft): string[] {
  const args = [
    "xiaohongshu",
    "upload-note",
    "--account",
    draft.accountAlias,
    "--images",
    ...draft.images,
    "--title",
    draft.title,
    "--note",
    draft.note,
  ]

  if (draft.tags.length > 0) args.push("--tags", draft.tags.join(","))
  return args
}
