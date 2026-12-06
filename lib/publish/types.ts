import type { NormalizedPublishDraft } from "@/lib/publish/draft"

export type PublishDryRunRequest = {
  taskId: string
  taskStatus: string
  approvalSource: string
  platform: string
  contentType: string
  mode: string
  accountAlias: string
  title: string
  note: string
  images: string[]
  tags: string[]
}

export type NormalizedPublishDryRunRequest = NormalizedPublishDraft & {
  taskStatus: "已完成"
  approvalSource: "client-local"
  mode: "dry-run"
}

export type PublishImageCheck = {
  path: string
  size: number
  modifiedAtMs: number
}

export type PublishDryRunRecord = {
  id: string
  idempotencyKey: string
  taskId: string
  taskStatus: "已完成"
  approvalSource: "client-local"
  platform: "xiaohongshu"
  contentType: "note"
  mode: "dry-run"
  accountAlias: string
  status: "dry-run-ready"
  draft: {
    title: string
    note: string
    images: string[]
    tags: string[]
  }
  imageChecks: PublishImageCheck[]
  args: string[]
  commandPreview: string
  warnings: string[]
  createdAt: string
}

export type PublishDryRunFailure = {
  id: string
  taskId: string
  status: "validation-failed"
  errors: string[]
  createdAt: string
  idempotencyKey?: string
}

export type PublishDryRunResult = PublishDryRunRecord | PublishDryRunFailure

export type PublishRequestNormalization = {
  request?: NormalizedPublishDryRunRequest
  errors: string[]
}
