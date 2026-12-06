import {
  buildSauUploadArgs,
  createPublishFingerprint,
  normalizePublishDraft,
} from "@/lib/publish/draft"
import type {
  NormalizedPublishDryRunRequest,
  PublishDryRunRecord,
  PublishImageCheck,
  PublishRequestNormalization,
} from "@/lib/publish/types"

function asObject(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null ? input as Record<string, unknown> : {}
}

export function normalizePublishDryRunRequest(input: unknown): PublishRequestNormalization {
  const value = asObject(input)
  const normalization = normalizePublishDraft(value)
  const errors = [...normalization.errors]

  if (value.taskStatus !== "已完成") errors.push("任务状态必须是“已完成”。")
  if (value.approvalSource !== "client-local") errors.push("审批来源只允许 client-local。")
  if (value.mode !== "dry-run") errors.push("模式只允许 dry-run。")

  if (errors.length > 0 || !normalization.draft) return { errors }

  return {
    errors,
    request: {
      ...normalization.draft,
      taskStatus: "已完成",
      approvalSource: "client-local",
      mode: "dry-run",
    },
  }
}

function quotePowerShellArgument(value: string) {
  return "'" + value.replace(/'/g, "''") + "'"
}

export function renderPowerShellCommand(args: string[]) {
  return "sau " + args.map(quotePowerShellArgument).join(" ")
}

function buildArgs(request: NormalizedPublishDryRunRequest) {
  return buildSauUploadArgs(request)
}

export function buildXiaohongshuDryRunRecord(
  request: NormalizedPublishDryRunRequest,
  imageChecks: PublishImageCheck[],
  now = new Date(),
): PublishDryRunRecord {
  const args = buildArgs(request)

  return {
    id: "PUB-DRY-" + now.getTime(),
    idempotencyKey: createPublishFingerprint(request, imageChecks),
    taskId: request.taskId,
    taskStatus: "已完成",
    approvalSource: "client-local",
    platform: "xiaohongshu",
    contentType: "note",
    mode: "dry-run",
    accountAlias: request.accountAlias,
    status: "dry-run-ready",
    draft: {
      title: request.title,
      note: request.note,
      images: request.images,
      tags: request.tags,
    },
    imageChecks,
    args,
    commandPreview: renderPowerShellCommand(args),
    warnings: ["平台字数和标签限制可能变化，真实发布前仍需人工复核。"],
    createdAt: now.toISOString(),
  }
}
