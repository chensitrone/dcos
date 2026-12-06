"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { decisionApprovalMatches, decisionProposalContent } from "@/lib/court-board-decision-contract"
import { upsertCourtBoardItem } from "@/lib/court-board-api"
import type { DecisionApprovalInput } from "@/lib/decision-approval"
import type { CourtBoardItem } from "@/lib/types"

async function proposalDigest(item: CourtBoardItem) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(decisionProposalContent(item)))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}

export function useDecisionApprovalVerification(item: CourtBoardItem): "none" | "pending" | "valid" | "invalid" {
  const binding = JSON.stringify([decisionProposalContent(item), item.status, item.updatedAt, item.decisionApproval ?? null])
  const [verification, setVerification] = useState<{ binding: string; valid: boolean } | null>(null)
  useEffect(() => {
    if (item.decisionApproval === undefined) return
    let current = true
    void proposalDigest(item).then(digest => {
      if (current) setVerification({ binding, valid: decisionApprovalMatches(item, digest) })
    }).catch(() => {
      if (current) setVerification({ binding, valid: false })
    })
    return () => { current = false }
  }, [item, binding])
  if (item.decisionApproval === undefined) return "none"
  if (verification?.binding !== binding) return "pending"
  return verification.valid ? "valid" : "invalid"
}

export function DecisionControls({ item, onChanged }: { item: CourtBoardItem; onChanged: () => void }) {
  const [rationale, setRationale] = useState("")
  const [preview, setPreview] = useState<DecisionApprovalInput | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const verification = useDecisionApprovalVerification(item)

  async function submit(input: DecisionApprovalInput) {
    const response = await fetch("/api/court-board/decision-approval", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    const result = await response.json() as { ok?: boolean; error?: string; preview?: boolean; item?: CourtBoardItem }
    if (!response.ok || !result.ok) throw new Error(result.error ?? "裁定请求失败。")
    return result
  }

  async function requestPreview(verdict: DecisionApprovalInput["verdict"]) {
    setBusy(true); setError(null); setPreview(null)
    try {
      const input: DecisionApprovalInput = {
        decisionId: item.id, verdict, expectedUpdatedAt: item.updatedAt, proposalDigest: await proposalDigest(item),
        rationale: rationale.trim(), idempotencyKey: crypto.randomUUID(), confirm: false,
      }
      const result = await submit(input)
      if (!result.preview) throw new Error("提案已有裁定，请刷新查看。")
      setPreview(input)
    } catch (caught) { setError(caught instanceof Error ? caught.message : "预览失败。") }
    finally { setBusy(false) }
  }

  async function confirmPreview() {
    if (!preview) return
    setBusy(true); setError(null)
    try { await submit({ ...preview, confirm: true }); setPreview(null); onChanged() }
    catch (caught) { setError(caught instanceof Error ? caught.message : "裁定失败。") }
    finally { setBusy(false) }
  }

  async function queueDecision() {
    setBusy(true); setError(null)
    try {
      await upsertCourtBoardItem({ ...item, status: "needs_human" }, {
        expectedUpdatedAt: item.updatedAt, expectedProposalDigest: await proposalDigest(item),
      })
      onChanged()
    }
    catch (caught) { setError(caught instanceof Error ? caught.message : "提交失败。") }
    finally { setBusy(false) }
  }

  if (item.decisionApproval !== undefined) {
    if (verification === "pending") return <p className="text-xs leading-5" role="status">裁定记录待核验，核验完成前不能作为有效裁定。</p>
    if (verification !== "valid") return <p className="text-xs leading-5" role="alert">裁定记录已失效，不能作为有效裁定。请核对当前提案与原裁定记录。</p>
    return (
      <div className="text-xs leading-5">
        裁定记录：{item.decisionApproval.verdict === "approved" ? "批准" : "驳回"}。{item.decisionApproval.rationale}
        <p className="text-muted-foreground">裁定仅针对这份提案；执行任务仍须单独创建和审核。</p>
      </div>
    )
  }
  if (item.status !== "open" && item.status !== "needs_human") return null
  return (
    <div className="space-y-2 text-xs">
      {item.status === "open" ? <Button size="sm" disabled={busy} onClick={queueDecision}>提交朱批</Button> : (
        <>
          <p>先预览裁定，再确认；此操作只裁定提案。</p>
          <Input aria-label="决策裁定理由" value={rationale} maxLength={2000} onChange={event => { setRationale(event.target.value); setPreview(null) }} placeholder="说明批准或驳回的理由" disabled={busy} />
          {preview ? (
            <div className="space-y-2 rounded border p-2">
              <p>确认{preview.verdict === "approve" ? "批准" : "驳回"}「{item.title}」：{preview.rationale}</p>
              <Button size="sm" disabled={busy} onClick={confirmPreview}>确认裁定</Button>{" "}
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setPreview(null)}>取消</Button>
            </div>
          ) : (
            <div className="flex gap-2">
              <Button size="sm" disabled={busy || !rationale.trim()} onClick={() => requestPreview("approve")}>预览批准</Button>
              <Button size="sm" variant="outline" disabled={busy || !rationale.trim()} onClick={() => requestPreview("reject")}>预览驳回</Button>
            </div>
          )}
        </>
      )}
      {error ? <p role="alert">{error} <Link className="underline" href="/remote-access">检查操作员授权</Link></p> : null}
    </div>
  )
}
