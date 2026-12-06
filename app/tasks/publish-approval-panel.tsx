"use client"

import Link from "next/link"
import { useRef, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type {
  PublicPublishAuthorization,
  PublishApproval,
  PublishApprovalView,
  PublishGatePass,
} from "@/lib/publish/approval-types"
import type { PublishDryRunRecord } from "@/lib/publish/types"

import { PublishReviewControls } from "./publish-review-controls"

type PublishApprovalPanelProps = {
  dryRun: PublishDryRunRecord
}

const CONFIRMATION_PHRASE = "确认进入执行准备"
const TERMINAL_REDEEM_STATUSES = new Set([400, 404, 409, 410, 422])
const STATE_SYNC_STATUSES = new Set([409, 410, 422])

type BoundAuthorizationToken = {
  token: string
  approvalId: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function isImageCheck(value: unknown): boolean {
  return isRecord(value)
    && typeof value.path === "string"
    && typeof value.size === "number"
    && typeof value.modifiedAtMs === "number"
}

function isPublishApproval(value: unknown): value is PublishApproval {
  if (!isRecord(value)) return false
  const snapshot = value.snapshot
  return typeof value.id === "string"
    && typeof value.taskId === "string"
    && typeof value.accountAlias === "string"
    && typeof value.fingerprint === "string"
    && typeof value.requestedAt === "string"
    && value.platform === "xiaohongshu"
    && value.contentType === "note"
    && isRecord(snapshot)
    && typeof snapshot.title === "string"
    && typeof snapshot.note === "string"
    && isStringArray(snapshot.images)
    && isStringArray(snapshot.tags)
    && Array.isArray(snapshot.imageChecks)
    && snapshot.imageChecks.length === snapshot.images.length
    && snapshot.imageChecks.every(isImageCheck)
    && ["pending_review", "approved", "rejected", "superseded"].includes(
      String(value.status),
    )
}

function isPublicAuthorization(value: unknown): value is PublicPublishAuthorization {
  if (!isRecord(value)) return false
  return typeof value.id === "string"
    && typeof value.approvalId === "string"
    && ["issued", "consumed", "expired", "revoked"].includes(String(value.status))
}

function isApprovalView(value: unknown): value is PublishApprovalView {
  if (!isRecord(value) || !isPublishApproval(value.approval)) return false
  return Array.isArray(value.authorizations)
    && value.authorizations.every(isPublicAuthorization)
}

function approvalItemsFrom(value: unknown): PublishApprovalView[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null
  return value.items.every(isApprovalView) ? value.items : null
}

function approvalFrom(value: unknown): PublishApproval | null {
  if (!isRecord(value)) return null
  return isPublishApproval(value.approval) ? value.approval : null
}

type AuthorizationResponse = {
  approval: PublishApproval
  authorization: PublicPublishAuthorization
  token: string
}

function isAuthorizationResponse(value: unknown): value is AuthorizationResponse {
  return isRecord(value)
    && isPublishApproval(value.approval)
    && isPublicAuthorization(value.authorization)
    && typeof value.token === "string"
    && value.token.length > 0
}

function gatePassFrom(value: unknown): PublishGatePass | null {
  if (!isRecord(value)) return null
  if (
    value.status !== "gate-passed-no-execution"
    || value.executed !== false
    || typeof value.approvalId !== "string"
    || typeof value.authorizationId !== "string"
    || typeof value.consumedAt !== "string"
  ) {
    return null
  }
  return value as PublishGatePass
}

function errorMessage(value: unknown, fallback: string): string {
  if (!isRecord(value)) return fallback
  return typeof value.error === "string" ? value.error : fallback
}

function upsertApprovalView(
  current: PublishApprovalView[],
  approval: PublishApproval,
): PublishApprovalView[] {
  const existing = current.find((item) => item.approval.id === approval.id)
  const next = {
    approval,
    authorizations: existing?.authorizations ?? [],
  }
  if (!existing) return [next, ...current]
  return current.map((item) => item.approval.id === approval.id ? next : item)
}

function statusLabel(status: PublishApproval["status"]): string {
  const labels: Record<PublishApproval["status"], string> = {
    pending_review: "待御史审核",
    approved: "审核通过",
    rejected: "已驳回",
    superseded: "已被新版本替代",
  }
  return labels[status]
}

export function PublishApprovalPanel({ dryRun }: PublishApprovalPanelProps) {
  const [items, setItems] = useState<PublishApprovalView[]>([])
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null)
  const selectedApprovalIdRef = useRef<string | null>(null)
  const [confirmation, setConfirmation] = useState("")
  const [authorizationToken, setAuthorizationToken] = useState<BoundAuthorizationToken | null>(null)
  const [gatePass, setGatePass] = useState<PublishGatePass | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [reviewBusy, setReviewBusy] = useState(false)
  const [operatorAuthRequired, setOperatorAuthRequired] = useState(false)

  function applyApprovalItems(
    nextItems: PublishApprovalView[],
    preferredApprovalId?: string,
  ) {
    const currentId = selectedApprovalIdRef.current
    const preferredExists = preferredApprovalId
      ? nextItems.some((item) => item.approval.id === preferredApprovalId)
      : false
    const currentExists = currentId
      ? nextItems.some((item) => item.approval.id === currentId)
      : false
    const currentAccount = nextItems.find((item) => (
      item.approval.accountAlias === dryRun.accountAlias
      && (item.approval.status === "pending_review" || item.approval.status === "approved")
    ))
    const nextId = preferredExists
      ? preferredApprovalId ?? null
      : currentExists
        ? currentId
        : currentAccount?.approval.id
          ?? nextItems[nextItems.length - 1]?.approval.id
          ?? null

    if (nextId !== currentId) {
      setConfirmation("")
      setAuthorizationToken(null)
      setGatePass(null)
    }
    selectedApprovalIdRef.current = nextId
    setSelectedApprovalId(nextId)
    setItems(nextItems)
  }

  async function refreshApprovalItems(
    preferredApprovalId?: string,
  ): Promise<PublishApprovalView[] | null> {
    try {
      const params = new URLSearchParams({ taskId: dryRun.taskId })
      const response = await fetch(`/api/publish/approvals?${params.toString()}`, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      })
      const payload: unknown = await response.json().catch(() => null)
      if (response.status === 401) setOperatorAuthRequired(true)
      if (!response.ok) {
        setMessage(errorMessage(payload, "无法读取发布审批记录。"))
        return null
      }

      const nextItems = approvalItemsFrom(payload)
      if (!nextItems) {
        setMessage("发布审批记录响应格式不正确。")
        return null
      }
      setOperatorAuthRequired(false)
      applyApprovalItems(nextItems, preferredApprovalId)
      return nextItems
    } catch {
      setMessage("无法连接发布审批 API。")
      return null
    }
  }

  async function loadApprovals() {
    setBusy(true)
    setMessage(null)
    setConfirmation("")
    setAuthorizationToken(null)
    setGatePass(null)
    try {
      await refreshApprovalItems()
    } finally {
      setBusy(false)
    }
  }

  const selected = items.find((item) => item.approval.id === selectedApprovalId) ?? null

  async function submitApproval() {
    setBusy(true)
    setMessage(null)
    setGatePass(null)
    setAuthorizationToken(null)
    setConfirmation("")
    try {
      const response = await fetch("/api/publish/approvals", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId: dryRun.taskId,
          platform: dryRun.platform,
          contentType: dryRun.contentType,
          accountAlias: dryRun.accountAlias,
          title: dryRun.draft.title,
          note: dryRun.draft.note,
          images: dryRun.draft.images,
          tags: dryRun.draft.tags,
        }),
      })
      const payload: unknown = await response.json().catch(() => null)
      if (response.status === 401) setOperatorAuthRequired(true)
      if (!response.ok) {
        setMessage(errorMessage(payload, "送审失败。"))
        return
      }

      const approval = approvalFrom(payload)
      if (!approval) {
        setMessage("送审响应格式不正确。")
        return
      }
      setOperatorAuthRequired(false)
      setItems((current) => upsertApprovalView(current, approval))
      selectedApprovalIdRef.current = approval.id
      setSelectedApprovalId(approval.id)
      const refreshed = await refreshApprovalItems(approval.id)
      setMessage(
        refreshed
          ? "已送入独立发布审批流程，等待御史审核。"
          : "送审成功，但审批列表刷新失败；请手动刷新后继续。",
      )
    } catch {
      setMessage("无法连接发布审批 API。")
    } finally {
      setBusy(false)
    }
  }

  function selectApproval(approvalId: string) {
    if (busy || reviewBusy || approvalId === selectedApprovalIdRef.current) return
    selectedApprovalIdRef.current = approvalId
    setSelectedApprovalId(approvalId)
    setConfirmation("")
    setAuthorizationToken(null)
    setGatePass(null)
    setMessage(null)
  }

  function handleReviewed(approval: PublishApproval) {
    setItems((current) => upsertApprovalView(current, approval))
    setAuthorizationToken(null)
    setGatePass(null)
    setMessage(
      approval.status === "approved"
        ? "御史审核通过；仍需人工确认后才能签发一次性授权。"
        : "御史已驳回；修改内容后才可重新送审。",
    )
  }

  async function authorize() {
    if (
      !selected
      || selected.approval.status !== "approved"
      || selectedApprovalIdRef.current !== selected.approval.id
    ) return
    const targetApprovalId = selected.approval.id
    setBusy(true)
    setMessage(null)
    setGatePass(null)
    setAuthorizationToken(null)
    try {
      const response = await fetch(
        `/api/publish/approvals/${encodeURIComponent(targetApprovalId)}/authorize`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmation }),
        },
      )
      const payload: unknown = await response.json().catch(() => null)
      if (response.status === 401) setOperatorAuthRequired(true)
      if (!response.ok) {
        const failureMessage = errorMessage(payload, "一次性授权签发失败。")
        if (STATE_SYNC_STATUSES.has(response.status)) {
          await refreshApprovalItems(targetApprovalId)
        }
        setMessage(failureMessage)
        return
      }

      if (
        !isAuthorizationResponse(payload)
        || payload.approval.id !== targetApprovalId
        || payload.authorization.approvalId !== targetApprovalId
      ) {
        setMessage("授权响应格式不正确。")
        return
      }
      setOperatorAuthRequired(false)
      const refreshed = await refreshApprovalItems(targetApprovalId)
      const refreshedTarget = refreshed?.find(
        (item) => item.approval.id === targetApprovalId,
      )
      const issuedAuthorizationExists = refreshedTarget?.authorizations.some(
        (authorization) => (
          authorization.id === payload.authorization.id
          && authorization.status === "issued"
        ),
      )
      if (
        selectedApprovalIdRef.current !== targetApprovalId
        || refreshedTarget?.approval.status !== "approved"
        || !issuedAuthorizationExists
      ) {
        setMessage("授权已签发，但审批状态未能安全同步；一次性授权未保留。")
        return
      }
      setAuthorizationToken({ token: payload.token, approvalId: targetApprovalId })
      setConfirmation("")
      setMessage("一次性授权已签发，可立即执行零副作用消费演练。")
    } catch {
      setMessage("无法连接发布审批 API。")
    } finally {
      setBusy(false)
    }
  }

  async function redeem() {
    if (!authorizationToken || selectedApprovalIdRef.current !== authorizationToken.approvalId) {
      setAuthorizationToken(null)
      setMessage("一次性授权与当前审批不匹配，已从页面内存清除。")
      return
    }
    const boundAuthorization = authorizationToken
    setBusy(true)
    setMessage(null)
    try {
      const response = await fetch("/api/publish/authorizations/redeem", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: boundAuthorization.token }),
      })
      const payload: unknown = await response.json().catch(() => null)
      if (response.ok || TERMINAL_REDEEM_STATUSES.has(response.status)) {
        setAuthorizationToken(null)
      }
      if (response.status === 401) setOperatorAuthRequired(true)
      if (!response.ok) {
        const failureMessage = errorMessage(payload, "一次性授权消费失败。")
        if (STATE_SYNC_STATUSES.has(response.status)) {
          await refreshApprovalItems(boundAuthorization.approvalId)
        }
        setMessage(failureMessage)
        return
      }

      const result = gatePassFrom(payload)
      if (!result || result.approvalId !== boundAuthorization.approvalId) {
        setAuthorizationToken(null)
        setMessage("安全门响应格式不正确。")
        return
      }
      setOperatorAuthRequired(false)
      const refreshed = await refreshApprovalItems(boundAuthorization.approvalId)
      setGatePass(result)
      setMessage(
        refreshed
          ? "安全门演练已通过，未执行任何平台发布动作。"
          : "安全门演练已通过且未真实发布，但审批列表刷新失败。",
      )
    } catch {
      setMessage("无法连接发布审批 API；一次性授权仍只保留在当前页面内存中。")
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="grid gap-3 rounded-md border border-sky-200 bg-sky-50 p-3 text-xs text-sky-950">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <Badge variant="secondary">发布安全门</Badge>
          <Badge variant="outline">零副作用</Badge>
        </div>
        <Button type="button" size="sm" variant="outline" disabled={busy || reviewBusy} onClick={() => void loadApprovals()}>
          刷新审批记录
        </Button>
      </div>

      <p className="leading-5">
        安全门演练，不会真实发布。送审、御史审核、人工确认和一次性授权均独立于任务完成状态。
      </p>

      {operatorAuthRequired ? (
        <p role="alert" className="rounded border border-amber-300 bg-amber-50 p-2 text-amber-900">
          需要操作员授权。请先前往 <Link className="underline" href="/remote-access">远程写入授权</Link>。
        </p>
      ) : null}

      <Button type="button" disabled={busy || reviewBusy} onClick={() => void submitApproval()}>
        {busy ? "处理中..." : "将当前 Dry-run 送审"}
      </Button>

      {message ? <p role="status" className="text-muted-foreground">{message}</p> : null}

      {items.length > 0 ? (
        <div className="grid gap-2 border-t border-sky-200 pt-3">
          <strong>本任务发布审批</strong>
          <div className="grid gap-2">
            {items.map((item) => (
              <button
                key={item.approval.id}
                type="button"
                disabled={busy || reviewBusy}
                className={`rounded border p-2 text-left ${
                  item.approval.id === selectedApprovalId
                    ? "border-sky-500 bg-background"
                    : "border-sky-200 bg-sky-50"
                }`}
                onClick={() => selectApproval(item.approval.id)}
              >
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span>{statusLabel(item.approval.status)}</span>
                  <span className="text-muted-foreground">
                    {new Date(item.approval.requestedAt).toLocaleString()}
                  </span>
                </span>
                <span className="mt-1 block break-all text-muted-foreground">
                  {item.approval.accountAlias} · {item.approval.snapshot.title}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {selected ? (
        <div className="grid gap-3 rounded border border-sky-200 bg-background p-3">
          <div className="flex flex-wrap gap-2">
            <Badge variant="outline">{statusLabel(selected.approval.status)}</Badge>
            <Badge variant="outline">{selected.approval.accountAlias}</Badge>
          </div>
          <div className="grid gap-3 rounded border bg-muted/20 p-3">
            <strong>不可变审批快照</strong>
            <dl className="grid gap-2 sm:grid-cols-2">
              <div className="grid gap-0.5">
                <dt className="text-muted-foreground">approval id</dt>
                <dd className="break-all font-mono">{selected.approval.id}</dd>
              </div>
              <div className="grid gap-0.5">
                <dt className="text-muted-foreground">fingerprint</dt>
                <dd className="break-all font-mono">{selected.approval.fingerprint}</dd>
              </div>
              <div className="grid gap-0.5">
                <dt className="text-muted-foreground">platform</dt>
                <dd>{selected.approval.platform}</dd>
              </div>
              <div className="grid gap-0.5">
                <dt className="text-muted-foreground">accountAlias</dt>
                <dd className="break-all">{selected.approval.accountAlias}</dd>
              </div>
              <div className="grid gap-0.5 sm:col-span-2">
                <dt className="text-muted-foreground">action</dt>
                <dd className="font-mono">gate-noop-consume</dd>
              </div>
              <div className="grid gap-0.5 sm:col-span-2">
                <dt className="text-muted-foreground">title</dt>
                <dd className="whitespace-pre-wrap break-words">{selected.approval.snapshot.title}</dd>
              </div>
              <div className="grid gap-0.5 sm:col-span-2">
                <dt className="text-muted-foreground">note</dt>
                <dd className="whitespace-pre-wrap break-words">{selected.approval.snapshot.note}</dd>
              </div>
              <div className="grid gap-0.5 sm:col-span-2">
                <dt className="text-muted-foreground">tags</dt>
                <dd><code className="whitespace-pre-wrap break-all">{JSON.stringify(selected.approval.snapshot.tags)}</code></dd>
              </div>
              <div className="grid gap-1 sm:col-span-2">
                <dt className="text-muted-foreground">images</dt>
                <dd>
                  <ol className="grid gap-2">
                    {selected.approval.snapshot.images.map((image, index) => {
                      const check = selected.approval.snapshot.imageChecks[index]
                      return (
                        <li key={`${image}-${index}`} className="grid gap-1 rounded border p-2">
                          <code className="whitespace-pre-wrap break-all">{image}</code>
                          <span className="text-muted-foreground">
                            size: {check.size} bytes · modifiedAtMs: {check.modifiedAtMs}
                          </span>
                        </li>
                      )
                    })}
                  </ol>
                </dd>
              </div>
            </dl>
          </div>

          {selected.approval.status === "pending_review" ? (
            <PublishReviewControls
              approval={selected.approval}
              onReviewed={handleReviewed}
              onBusyChange={setReviewBusy}
            />
          ) : null}

          {selected.approval.status === "rejected" && selected.approval.rejectionReason ? (
            <p className="rounded border border-red-200 bg-red-50 p-2 text-red-800">
              驳回原因：{selected.approval.rejectionReason}
            </p>
          ) : null}

          {selected.approval.status === "approved" ? (
            <div className="grid gap-2 border-t pt-3">
              <label className="grid gap-1 font-medium">
                输入确认语句：{CONFIRMATION_PHRASE}
                <Input
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  autoComplete="off"
                />
              </label>
              <Button
                type="button"
                disabled={busy || confirmation !== CONFIRMATION_PHRASE}
                onClick={() => void authorize()}
              >
                签发 5 分钟一次性授权
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={
                  busy
                  || authorizationToken === null
                  || authorizationToken.approvalId !== selected.approval.id
                }
                onClick={() => void redeem()}
              >
                消费授权并验证安全门
              </Button>
              <p className="text-muted-foreground">
                授权内容不会显示、复制或持久化；消费成功或终止响应后立即从页面内存清除。
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      {gatePass ? (
        <div className="grid gap-1 rounded border border-emerald-300 bg-emerald-50 p-3 text-emerald-950" role="status">
          <strong>gate-passed-no-execution</strong>
          <span>executed: false</span>
          <span>安全门演练，不会真实发布。</span>
        </div>
      ) : null}
    </section>
  )
}
