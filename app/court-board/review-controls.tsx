"use client"

import Link from "next/link"
import { useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  escalateCourtBoardReview,
  returnCourtBoardReview,
  runCourtBoardReview,
} from "@/lib/court-board-api"
import {
  REJECTION_REASON_OPTIONS,
  formatRejectionReason,
  type RejectionReasonCode,
} from "@/lib/review/rejection-taxonomy"
import type { PublicReviewState, ReviewVerdictName } from "@/lib/review/types"
import type { CourtBoardItem } from "@/lib/types"

const REVIEWER_LABEL = "御史台 / Hermes / DeepSeek V4 Flash"
const attemptLabels = { running: "运行中", failed: "失败", stale: "已陈旧", completed: "已结束" }
const verdictLabels: Record<ReviewVerdictName, string> = {
  approved: "通过",
  "needs-revision": "需返工",
  rejected: "已驳回",
  escalated: "已升级",
}

function reviewTime(value: string) {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })
}

type ReviewControlsProps = {
  item: CourtBoardItem
  reviewState: PublicReviewState | null
  error?: string
  onChanged: () => void
}

function shortId(value: string) {
  return value.length > 24 ? `${value.slice(0, 12)}…${value.slice(-8)}` : value
}

function snapshotError(error: Error & { status?: number }): { operatorAuth: boolean; message: string } {
  if (error.status === 401 || error.status === 403) {
    return { operatorAuth: true, message: "操作员授权缺失或已失效。" }
  }
  return { operatorAuth: false, message: error.message }
}

export function ReviewControls({ item, reviewState, error, onChanged }: ReviewControlsProps) {
  const [busy, setBusy] = useState(false)
  const [reasonCode, setReasonCode] = useState<RejectionReasonCode>("regression")
  const [reason, setReason] = useState("")
  const [actionError, setActionError] = useState<string | null>(null)
  const [operatorAuthRequired, setOperatorAuthRequired] = useState(false)

  if (item.status !== "review_pending" && item.status !== "done" && item.status !== "needs_human") return null

  if (!reviewState) {
    return (
      <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
        {operatorAuthRequired ? (
          <span>
            操作员授权缺失或已失效。请先前往 <Link className="underline" href="/remote-access">远程写入授权</Link>。
          </span>
        ) : error ? (
          <span>审查回证读取失败：{error}。请刷新页面重试。</span>
        ) : (
          <span>正在加载审查回证…</span>
        )}
      </div>
    )
  }

  if (!reviewState.snapshotId) {
    return (
      <div className="mt-2 rounded-md border bg-muted p-3 text-xs leading-5 text-muted-foreground">
        {item.status === "review_pending"
          ? "该工单没有可用交审快照；完成权只能来自服务端终审编排，这里不提供通用收单按钮。"
          : "暂无审查回证。"}
      </div>
    )
  }

  const snapshotId = reviewState.snapshotId
  const baseCommit = reviewState.baseCommit ?? ""
  const headCommit = reviewState.headCommit ?? ""
  const latestVerdict = reviewState.latestVerdict
  const latestAttempt = reviewState.latestAttempt
  const canAct = item.status === "review_pending" && reviewState.handoffStatus === "submitted"
  const nonApproved = latestVerdict?.verdict === "needs-revision" || latestVerdict?.verdict === "rejected"

  async function handleRunReview() {
    if (!canAct || !snapshotId || busy) return
    setBusy(true)
    setActionError(null)
    setOperatorAuthRequired(false)
    try {
      const result = await runCourtBoardReview(item.id, snapshotId)
      if (result.attempt.status === "failed") {
        setActionError(`御史审查失败：${result.attempt.error ?? "未知错误"}`)
      }
      onChanged()
    } catch (caught) {
      const parsed = snapshotError(caught as Error & { status?: number })
      setOperatorAuthRequired(parsed.operatorAuth)
      setActionError(parsed.message)
    } finally {
      setBusy(false)
    }
  }

  async function handleReturn() {
    const formatted = formatRejectionReason(reasonCode, reason)
    if (!canAct || !snapshotId || busy || !formatted) return
    setBusy(true)
    setActionError(null)
    setOperatorAuthRequired(false)
    try {
      await returnCourtBoardReview(item.id, snapshotId, formatted)
      setReason("")
      onChanged()
    } catch (caught) {
      const parsed = snapshotError(caught as Error & { status?: number })
      setOperatorAuthRequired(parsed.operatorAuth)
      setActionError(parsed.message)
    } finally {
      setBusy(false)
    }
  }

  async function handleEscalate() {
    const formatted = formatRejectionReason(reasonCode, reason)
    if (!canAct || !snapshotId || busy || !formatted) return
    setBusy(true)
    setActionError(null)
    setOperatorAuthRequired(false)
    try {
      await escalateCourtBoardReview(item.id, snapshotId, formatted)
      setReason("")
      onChanged()
    } catch (caught) {
      const parsed = snapshotError(caught as Error & { status?: number })
      setOperatorAuthRequired(parsed.operatorAuth)
      setActionError(parsed.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-2 min-w-0 rounded-md border border-violet-200 bg-violet-50 p-3 text-xs leading-5 text-violet-950 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{canAct ? "自动交审" : "审查回证（只读）"}</Badge>
        <span className="font-medium">{REVIEWER_LABEL}</span>
        {latestVerdict ? (
          <Badge variant={latestVerdict.verdict === "approved" ? "default" : "outline"} className="gap-1">
            <span>{verdictLabels[latestVerdict.verdict]}</span>
            <span className="font-mono text-[10px] font-normal opacity-75">{latestVerdict.verdict}</span>
          </Badge>
        ) : null}
      </div>
      <div className="mt-2 grid gap-1">
        <div>快照：{shortId(snapshotId)}</div>
        <div>冻结提交：{baseCommit.slice(0, 8)}..{headCommit.slice(0, 8)}</div>
        {latestAttempt ? (
          <>
            <div>最近审查：第 {latestAttempt.attemptNumber} 次，{attemptLabels[latestAttempt.status]}</div>
            <div>审查开始：<time dateTime={latestAttempt.startedAt}>{reviewTime(latestAttempt.startedAt)}</time>（北京时间）</div>
            {latestAttempt.finishedAt ? <div>审查结束：<time dateTime={latestAttempt.finishedAt}>{reviewTime(latestAttempt.finishedAt)}</time>（北京时间）</div> : null}
          </>
        ) : null}
        <div>
          变更文件：{reviewState.changedFileCount ?? 0}；验证通过：{reviewState.verification?.passed ?? 0}
          {reviewState.verification && reviewState.verification.failed > 0 ? `；失败：${reviewState.verification.failed}` : ""}
        </div>
        {latestVerdict ? (
          <>
            <p>审查摘要：{latestVerdict.summary}</p>
            <div>必须修复：{latestVerdict.requiredFixes.length}；风险：{latestVerdict.risks.length}；建议：{latestVerdict.suggestions.length}</div>
            {latestVerdict.evidence.length + latestVerdict.requiredFixes.length + latestVerdict.risks.length + latestVerdict.suggestions.length > 0 ? (
              <details className="mt-1">
                <summary className="cursor-pointer font-medium">查看裁定详情</summary>
                {latestVerdict.evidence.length > 0 ? (
                  <div className="mt-1">审查依据：<ul className="list-disc pl-4">{latestVerdict.evidence.map((evidence, index) => <li key={index}>{evidence.file ? `${evidence.file}：` : ""}{evidence.claim}</li>)}</ul></div>
                ) : null}
                {latestVerdict.requiredFixes.length > 0 ? (
                  <div className="mt-1">必须修复：<ul className="list-disc pl-4">{latestVerdict.requiredFixes.map((fix, index) => <li key={index}>{fix}</li>)}</ul></div>
                ) : null}
                {latestVerdict.risks.length > 0 ? (
                  <div className="mt-1">风险：<ul className="list-disc pl-4">{latestVerdict.risks.map((risk, index) => <li key={index}>[{risk.severity}] {risk.finding}</li>)}</ul></div>
                ) : null}
                {latestVerdict.suggestions.length > 0 ? (
                  <div className="mt-1">建议：<ul className="list-disc pl-4">{latestVerdict.suggestions.map((suggestion, index) => <li key={index}>{suggestion}</li>)}</ul></div>
                ) : null}
              </details>
            ) : null}
          </>
        ) : null}
        {reviewState.warnings.length > 0 ? (
          <ul className="mt-1 space-y-1 text-amber-800">
            {reviewState.warnings.map((warning, index) => (
              <li key={index}>⚠ {warning}</li>
            ))}
          </ul>
        ) : null}
        {latestAttempt?.status === "failed" && latestAttempt.error ? (
          <p className="mt-1 text-red-800">最近一次审查失败：{latestAttempt.error}</p>
        ) : null}
      </div>

      {operatorAuthRequired ? (
        <p className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-amber-900">
          操作员授权缺失或已失效。请先前往 <Link className="underline" href="/remote-access">远程写入授权</Link>。
        </p>
      ) : null}
      {actionError ? <p className="mt-2 text-red-800">{actionError}</p> : null}

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {canAct ? (
          <Button size="sm" onClick={() => void handleRunReview()} disabled={busy || latestVerdict?.verdict === "approved"}>
            {busy ? "审查运行中…" : "开始御史审查"}
          </Button>
        ) : null}
        {latestVerdict?.verdict === "approved" ? <span className="text-xs text-muted-foreground">该快照审查通过。{item.status === "done" ? "收单完成。" : ""}</span> : null}
        {reviewState.handoffStatus === "escalated" || latestVerdict?.verdict === "escalated" ? <span className="text-xs text-muted-foreground">该快照已升级中书令。</span> : null}
      </div>

      {canAct && nonApproved ? (
        <div className="mt-3 space-y-2.5 border-t border-violet-200 pt-2">
          <p className="text-xs text-muted-foreground">御史结论非通过，请选择封驳分类并填写处置说明（首版不自动重新派发 Codex）。</p>
          <fieldset className="space-y-1.5">
            <legend className="text-xs font-medium text-violet-950">封驳 / 处置原因分类</legend>
            <div className="flex flex-wrap gap-2">
              {REJECTION_REASON_OPTIONS.map((option) => {
                const radioId = `rejection-code-${item.id}-${option.code}`
                const checked = reasonCode === option.code
                return (
                  <div
                    key={option.code}
                    className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1.5 text-xs ${
                      checked ? "border-violet-500 bg-background font-medium" : "border-violet-200 bg-background/70"
                    }`}
                  >
                    <input
                      id={radioId}
                      type="radio"
                      name={`rejection-code-${item.id}`}
                      value={option.code}
                      checked={checked}
                      disabled={busy}
                      onChange={() => setReasonCode(option.code)}
                      className="h-3.5 w-3.5 accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    />
                    <label htmlFor={radioId} title={option.hint} className="cursor-pointer">
                      {option.label}
                    </label>
                  </div>
                )
              })}
            </div>
          </fieldset>
          <div className="space-y-1">
            <label htmlFor={`review-disposition-reason-${item.id}`} className="block text-xs font-medium text-violet-950">
              具体处置说明（必填）
            </label>
            <Input
              id={`review-disposition-reason-${item.id}`}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={2_000}
              placeholder="处置原因（打回返工或升级中书令必填）"
              className="bg-background text-xs"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy || !reason.trim()} onClick={() => void handleReturn()}>
              打回 Codex 返工
            </Button>
            <Button size="sm" variant="outline" disabled={busy || !reason.trim()} onClick={() => void handleEscalate()}>
              升级中书令
            </Button>
            <Button size="sm" variant="ghost" disabled={busy}>
              保持待审核
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
