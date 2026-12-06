"use client"

import { useEffect, useMemo, useState } from "react"
import type { FormEvent } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  getLocalPublishRecords,
  saveLocalPublishRecords,
} from "@/lib/local-store"
import {
  getRecentPublishRecords,
  isPublishDryRunEligible,
  publishAuditMessage,
  upsertPublishDryRunRecord,
} from "@/lib/publish/records"
import type {
  PublishDryRunRequest,
  PublishDryRunResult,
} from "@/lib/publish/types"
import type { Task } from "@/lib/types"

import { PublishApprovalPanel } from "./publish-approval-panel"

type PublishDryRunPanelProps = {
  task: Pick<Task, "id" | "status">
}

function isPublishDryRunResult(value: unknown): value is PublishDryRunResult {
  if (typeof value !== "object" || value === null) return false
  const status = (value as Record<string, unknown>).status
  return status === "dry-run-ready" || status === "validation-failed"
}

function apiErrorMessage(value: unknown) {
  if (typeof value !== "object" || value === null) return "发布预演请求失败。"
  const error = (value as Record<string, unknown>).error
  return typeof error === "string" ? error : "发布预演请求失败。"
}

export function PublishDryRunPanel({ task }: PublishDryRunPanelProps) {
  const [accountAlias, setAccountAlias] = useState("")
  const [title, setTitle] = useState("")
  const [note, setNote] = useState("")
  const [imagesText, setImagesText] = useState("")
  const [tagsText, setTagsText] = useState("")
  const [records, setRecords] = useState<PublishDryRunResult[]>([])
  const [result, setResult] = useState<PublishDryRunResult | null>(null)
  const [formErrors, setFormErrors] = useState<string[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setRecords(getLocalPublishRecords())
  }, [])

  const recentRecords = useMemo(
    () => getRecentPublishRecords(records, task.id),
    [records, task.id],
  )

  if (!isPublishDryRunEligible(task.status)) return null

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setMessage(null)
    setCopied(false)
    setResult(null)

    const images = imagesText.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
    const tags = tagsText.split(/[,，]/).map((value) => value.trim()).filter(Boolean)
    const errors: string[] = []
    const normalizedAccountAlias = accountAlias.trim()

    if (!normalizedAccountAlias) {
      errors.push("请填写账号别名。")
    } else if (!/^[A-Za-z0-9_-]+$/.test(normalizedAccountAlias)) {
      errors.push("账号别名只能包含字母、数字、短横线和下划线。")
    }
    if (!title.trim()) errors.push("请填写标题。")
    if (!note.trim()) errors.push("请填写正文。")
    if (images.length === 0) errors.push("请至少填写一个图片绝对路径。")

    setFormErrors(errors)
    if (errors.length > 0) return

    const requestBody: PublishDryRunRequest = {
      taskId: task.id,
      taskStatus: "已完成",
      approvalSource: "client-local",
      platform: "xiaohongshu",
      contentType: "note",
      mode: "dry-run",
      accountAlias: normalizedAccountAlias,
      title: title.trim(),
      note: note.trim(),
      images,
      tags,
    }

    setSubmitting(true)
    try {
      const response = await fetch("/api/publish/dry-run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody),
      })
      const payload: unknown = await response.json().catch(() => null)

      if (!isPublishDryRunResult(payload)) {
        setMessage(apiErrorMessage(payload))
        return
      }

      setResult(payload)
      const next = upsertPublishDryRunRecord(records, payload)
      setRecords(next.records)
      const saved = saveLocalPublishRecords(next.records)
      setMessage(publishAuditMessage(saved, next.repeated, payload.status))
    } catch {
      setMessage("无法连接发布预演 API。")
    } finally {
      setSubmitting(false)
    }
  }

  async function copyCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
    } catch {
      setMessage("命令复制失败，请手动选择文本复制。")
    }
  }

  return (
    <details className="min-w-[20rem] rounded-md border bg-background">
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium">
        小红书发布预演
      </summary>
      <div className="grid gap-3 border-t p-3">
        <div className="flex flex-wrap gap-2">
          <Badge variant="outline">xiaohongshu / note</Badge>
          <Badge variant="secondary">dry-run</Badge>
          <Badge variant="outline">client-local</Badge>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          只生成命令预览和本地审计，不登录、不读 Cookie、不真实发布。
        </p>

        <form className="grid gap-3" onSubmit={handleSubmit}>
          <label className="grid gap-1 text-xs font-medium">
            账号别名
            <Input
              value={accountAlias}
              onChange={(event) => setAccountAlias(event.target.value)}
              placeholder="例如 meichengfang_test"
            />
          </label>
          <label className="grid gap-1 text-xs font-medium">
            标题
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="公开发布标题"
            />
          </label>
          <label className="grid gap-1 text-xs font-medium">
            正文
            <Textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="公开发布正文"
            />
          </label>
          <label className="grid gap-1 text-xs font-medium">
            图片绝对路径（一行一个）
            <Textarea
              value={imagesText}
              onChange={(event) => setImagesText(event.target.value)}
              placeholder="C:\assets\menu-01.png"
            />
          </label>
          <label className="grid gap-1 text-xs font-medium">
            标签（逗号分隔）
            <Input
              value={tagsText}
              onChange={(event) => setTagsText(event.target.value)}
              placeholder="咖啡,门店活动"
            />
          </label>

          {formErrors.length > 0 ? (
            <div className="grid gap-1 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-800">
              {formErrors.map((error) => <div key={error}>- {error}</div>)}
            </div>
          ) : null}

          <Button type="submit" disabled={submitting}>
            {submitting ? "生成中..." : "生成 Dry-run"}
          </Button>
        </form>

        {message ? <p className="text-xs text-muted-foreground">{message}</p> : null}

        {result?.status === "validation-failed" ? (
          <div className="grid gap-1 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
            <strong>validation-failed</strong>
            {result.errors.map((error) => <div key={error}>- {error}</div>)}
          </div>
        ) : null}

        {result?.status === "dry-run-ready" ? (
          <div className="grid gap-3 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-950">
            <div className="flex flex-wrap gap-2">
              <Badge variant="secondary">dry-run-ready</Badge>
              <Badge variant="outline">{result.imageChecks.length} 张图片</Badge>
            </div>
            <div className="break-all">幂等键：{result.idempotencyKey}</div>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-2 leading-5">
              {result.commandPreview}
            </pre>
            <Button type="button" size="sm" variant="outline" onClick={() => copyCommand(result.commandPreview)}>
              {copied ? "已复制" : "复制 PowerShell 命令"}
            </Button>
            {result.warnings.map((warning) => <div key={warning}>提醒：{warning}</div>)}
          </div>
        ) : null}

        {result?.status === "dry-run-ready" ? (
          <PublishApprovalPanel key={result.id} dryRun={result} />
        ) : null}

        {recentRecords.length > 0 ? (
          <div className="grid gap-2 border-t pt-3 text-xs">
            <strong>最近预演记录</strong>
            {recentRecords.map((record) => (
              <div key={record.id} className="rounded border p-2">
                <div className="flex justify-between gap-3">
                  <span>{record.status}</span>
                  <span>{new Date(record.createdAt).toLocaleString()}</span>
                </div>
                <div className="mt-1 break-all text-muted-foreground">
                  {record.idempotencyKey ?? record.id}
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </details>
  )
}
