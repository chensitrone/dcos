"use client"

import Link from "next/link"
import { useState } from "react"
import type { FormEvent } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { PublishApproval } from "@/lib/publish/approval-types"

type PublishReviewControlsProps = {
  approval: PublishApproval
  onReviewed: (approval: PublishApproval) => void
  onBusyChange: (busy: boolean) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function reviewedApprovalFrom(value: unknown): PublishApproval | null {
  if (!isRecord(value) || !isRecord(value.approval)) return null
  const approval = value.approval
  if (
    typeof approval.id !== "string"
    || typeof approval.taskId !== "string"
    || !["approved", "rejected"].includes(String(approval.status))
  ) {
    return null
  }
  return approval as PublishApproval
}

function isReviewerAuthResult(value: unknown): value is { authenticated: true } {
  return isRecord(value) && value.authenticated === true
}

function apiErrorCode(value: unknown): string | null {
  if (!isRecord(value)) return null
  return typeof value.code === "string" ? value.code : null
}

export function PublishReviewControls({
  approval,
  onReviewed,
  onBusyChange,
}: PublishReviewControlsProps) {
  const [reviewerSecret, setReviewerSecret] = useState("")
  const [rejectionReason, setRejectionReason] = useState("")
  const [authenticated, setAuthenticated] = useState(false)
  const [operatorAuthRequired, setOperatorAuthRequired] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  if (approval.status !== "pending_review") return null

  async function authenticateReviewer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    onBusyChange(true)
    setMessage(null)
    try {
      const response = await fetch("/api/publish/reviewer-auth", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: reviewerSecret }),
      })
      const payload: unknown = await response.json().catch(() => null)
      const code = apiErrorCode(payload)
      setOperatorAuthRequired(code === "operator-auth-required")
      if (!response.ok || !isReviewerAuthResult(payload)) {
        setAuthenticated(false)
        setMessage(
          code === "reviewer-auth-invalid"
            ? "御史口令无效，请重新验证御史身份。"
            : code === "operator-auth-required"
              ? "操作员身份未验证，请先完成远程写入授权。"
              : "御史身份验证服务暂不可用。",
        )
        return
      }
      setOperatorAuthRequired(false)
      setAuthenticated(true)
      setMessage("御史身份已验证；尚未批准发布审批。")
    } catch {
      setAuthenticated(false)
      setMessage("御史身份验证服务暂不可用。")
    } finally {
      setReviewerSecret("")
      setBusy(false)
      onBusyChange(false)
    }
  }

  async function submitReview(action: "approve" | "reject") {
    if (!authenticated) return
    if (action === "reject" && !rejectionReason.trim()) {
      setMessage("请填写驳回原因。")
      return
    }

    setBusy(true)
    onBusyChange(true)
    setMessage(null)
    try {
      const response = await fetch(
        `/api/publish/approvals/${encodeURIComponent(approval.id)}/review`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            action === "approve"
              ? { action: "approve" }
              : { action: "reject", reason: rejectionReason.trim() },
          ),
        },
      )
      const payload: unknown = await response.json().catch(() => null)
      const code = apiErrorCode(payload)
      setOperatorAuthRequired(code === "operator-auth-required")
      if (code === "reviewer-auth-required" || code === "reviewer-auth-invalid") {
        setAuthenticated(false)
      }
      if (!response.ok) {
        setMessage(
          code === "reviewer-auth-required" || code === "reviewer-auth-invalid"
            ? "御史身份已失效，请重新验证御史身份。"
            : code === "operator-auth-required"
              ? "操作员身份未验证，请先完成远程写入授权。"
              : "审核提交失败；请检查驳回原因。",
        )
        return
      }

      const reviewed = reviewedApprovalFrom(payload)
      if (!reviewed) {
        setMessage("审核服务返回了无法识别的结果。")
        return
      }
      setRejectionReason("")
      onReviewed(reviewed)
    } catch {
      setMessage("审核服务暂不可用。")
    } finally {
      setBusy(false)
      onBusyChange(false)
    }
  }

  return (
    <section className="grid gap-3 rounded border border-violet-200 bg-violet-50 p-3 text-violet-950">
      <strong>御史独立审核</strong>
      <p className="leading-5">
        安全门演练，不会真实发布。身份验证只确认御史角色，不代表审批通过。
      </p>

      {operatorAuthRequired ? (
        <p role="alert" className="rounded border border-amber-300 bg-amber-50 p-2 text-amber-900">
          操作员授权可能缺失或已失效。请先前往 <Link className="underline" href="/remote-access">远程写入授权</Link>。
        </p>
      ) : null}

      <form className="grid gap-2" onSubmit={authenticateReviewer}>
        <label className="grid gap-1 font-medium">
          御史口令
          <Input
            type="password"
            value={reviewerSecret}
            onChange={(event) => setReviewerSecret(event.target.value)}
            autoComplete="current-password"
            required
          />
        </label>
        <Button type="submit" size="sm" variant="outline" disabled={busy || !reviewerSecret}>
          {busy ? "验证中..." : "验证御史身份"}
        </Button>
      </form>

      {authenticated ? (
        <div className="grid gap-2 border-t border-violet-200 pt-3">
          <Badge className="w-fit" variant="outline">御史身份已验证</Badge>
          <Button type="button" disabled={busy} onClick={() => void submitReview("approve")}>
            审核通过
          </Button>
          <label className="grid gap-1 font-medium">
            驳回原因
            <Textarea
              value={rejectionReason}
              onChange={(event) => setRejectionReason(event.target.value)}
              maxLength={500}
              placeholder="说明需要修改的内容；不要填写口令或其他凭证。"
            />
          </label>
          <Button
            type="button"
            variant="outline"
            className="border-red-300 text-red-800 hover:bg-red-50"
            disabled={busy || !rejectionReason.trim()}
            onClick={() => void submitReview("reject")}
          >
            驳回并要求修改
          </Button>
        </div>
      ) : null}

      {message ? <p role="status" className="text-muted-foreground">{message}</p> : null}
    </section>
  )
}
