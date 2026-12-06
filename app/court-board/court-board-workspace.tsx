"use client"

import Link from "next/link"
import { useEffect, useMemo, useState } from "react"
import { Copy, RotateCcw } from "lucide-react"
import { DataTable } from "@/components/data-table"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { fetchCourtBoardItems, fetchReviewQueue, fetchReviewState, fetchScheduledWorkflowProjection, fetchTriggerRegistry, migrateLegacyCourtBoardItems, upsertCourtBoardItem } from "@/lib/court-board-api"
import {
  calculateCourtBoardDraft,
  calculateCourtBoardHeartbeat,
  filterBoardItemsByView,
  getUnresolvedBlockers,
  groupBoardItemsByConvoy,
  isReadyToClaim,
  type BoardViewFilter,
} from "@/lib/court-board"
import { getOfficialName, getProjectName, getTaskTitle } from "@/lib/lookup"
import type { PublicReviewQueue, ReviewQueueBottleneckCode } from "@/lib/review/queue"
import type { PublicReviewState, ReviewAttemptStatus, ReviewHandoffStatus, ReviewVerdictName } from "@/lib/review/types"
import type { ScheduledWorkAdmissionDecision, ScheduledWorkflowProjection } from "@/lib/scheduled-workflow/types"
import type { PublicTriggerRegistry, TriggerDriftCode, TriggerObservationStatus, TriggerProvenanceGap } from "@/lib/triggers/types"
import type { CourtBoardHeartbeatAction, CourtBoardItem, CourtBoardItemType, CourtBoardProject, CourtBoardStatus } from "@/lib/types"
import { ReviewControls } from "@/app/court-board/review-controls"
import { DecisionControls, useDecisionApprovalVerification } from "@/app/court-board/decision-controls"

type ProjectFilter = "all" | CourtBoardProject

const projectFilterOptions: { label: string; value: ProjectFilter }[] = [
  { label: "全部", value: "all" },
  { label: "BeanLink", value: "BeanLink" },
  { label: "DCOS", value: "DCOS" },
  { label: "BeanRecruit", value: "BeanRecruit" },
  { label: "Career", value: "Career" },
]

const statusLabels: Record<CourtBoardStatus, string> = {
  open: "待领取",
  in_progress: "执行中",
  review_pending: "待审核",
  done: "已交付",
  needs_human: "待朱批",
  blocked: "阻塞",
}

function DecisionStatusBadge({ item }: { item: CourtBoardItem }) {
  const verification = useDecisionApprovalVerification(item)
  const label = verification === "valid" ? "已裁定"
    : verification === "invalid" ? "裁定记录失效"
    : verification === "pending" ? "裁定记录待核验" : statusLabels[item.status]
  return <Badge variant={statusVariant[item.status]}>{label}</Badge>
}

const typeLabels: Record<CourtBoardItemType, string> = {
  task: "任务",
  result: "结果",
  review: "审查",
  question: "提问",
  escalation: "升级",
}

const statusVariant: Record<CourtBoardStatus, "default" | "secondary" | "outline" | "muted"> = {
  open: "default",
  in_progress: "secondary",
  review_pending: "outline",
  done: "muted",
  needs_human: "outline",
  blocked: "outline",
}

const priorityLabels: Record<CourtBoardHeartbeatAction["priority"], string> = {
  high: "高",
  medium: "中",
  low: "低",
}

const reviewBottleneckLabels: Record<ReviewQueueBottleneckCode, string> = {
  needs_human: "待人工裁决",
  no_snapshot: "缺交审快照",
  handoff_not_submitted: "快照未提交",
  review_not_started: "待启动审查",
  review_running: "审查运行中",
  review_failed: "审查失败",
  review_stale: "审查已陈旧",
  revision_required: "需要返工",
  awaiting_finalization: "待受控收单",
  awaiting_review: "待审查",
}

const triggerDriftLabels: Record<TriggerDriftCode, string> = {
  observation_unavailable: "观测不可用",
  task_missing: "宿主任务缺失",
  task_disabled: "宿主任务已禁用",
  action_mismatch: "Action 与已知契约不一致",
  cadence_mismatch: "Cadence 与已知契约不一致",
  run_level_mismatch: "RunLevel 与安全预期不一致",
}

const triggerProvenanceLabels: Record<TriggerProvenanceGap, string> = {
  approved_policy_ref_missing: "缺正式 approvedPolicyRef",
  registration_provenance_unmanaged: "宿主注册来源未纳入 DCOS desired-state",
}

const handoffStatusLabels: Record<ReviewHandoffStatus, string> = {
  ready: "就绪",
  submitted: "已提交",
  returned: "已打回",
  escalated: "已升级",
  completed: "已完成",
}

const attemptStatusLabels: Record<ReviewAttemptStatus, string> = {
  running: "运行中",
  failed: "失败",
  stale: "已陈旧",
  completed: "已结束",
}

const verdictStatusLabels: Record<ReviewVerdictName, string> = {
  approved: "通过",
  "needs-revision": "需返工",
  rejected: "已驳回",
  escalated: "已升级",
}

const triggerObservationLabels: Record<TriggerObservationStatus, string> = {
  observed: "已观测",
  missing: "缺失",
  unavailable: "不可用",
}

const scheduledDecisionLabels: Record<ScheduledWorkAdmissionDecision["decision"], string> = {
  would_admit: "可准入（演练）",
  paused: "已暂停",
  denied: "已拒绝",
  stale: "已陈旧",
}

function StatusWithRaw({ label, raw }: { label: string; raw: string }) {
  return (
    <span className="inline-flex flex-wrap items-baseline gap-1">
      <span>{label}</span>
      <span className="font-mono text-[11px] font-normal text-muted-foreground opacity-75">{raw}</span>
    </span>
  )
}

function formatTriggerTime(value: string | null) {
  if (!value) return "—"
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString()
}


function formatQueueAge(ageMs: number | null) {
  if (ageMs === null) return "未知"
  const minutes = Math.floor(ageMs / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  return `${days}d ${hours % 24}h`
}

function formatOfficial(officialId: string) {
  return officialId === "all" ? "全员" : getOfficialName(officialId)
}

async function fetchFilteredCourtBoardItems(projectFilter: ProjectFilter) {
  if (projectFilter === "all") {
    return fetchCourtBoardItems()
  }

  const response = await fetch(`/api/court-board?project=${encodeURIComponent(projectFilter)}`, { cache: "no-store" })
  const data = (await response.json()) as { items?: CourtBoardItem[]; error?: string }

  if (!response.ok) {
    throw new Error(data.error ?? "议事厅状态读取失败")
  }

  return data.items ?? []
}

function MetricCard({ title, value, helper }: { title: string; value: number; helper: string }) {
  return (
    <Card>
      <CardContent className="pt-5">
        <div className="text-2xl font-semibold tabular-nums">{value}</div>
        <div className="mt-1 text-sm font-medium">{title}</div>
        <p className="mt-1 break-words text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{helper}</p>
      </CardContent>
    </Card>
  )
}

function ActionCard({ action }: { action: CourtBoardHeartbeatAction }) {
  return (
    <div className="min-w-0 rounded-md border bg-background p-3 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={action.priority === "high" ? "default" : "secondary"}>优先级 {priorityLabels[action.priority]}</Badge>
        <Badge variant="outline">{formatOfficial(action.targetOfficialId)}</Badge>
      </div>
      <div className="mt-2 text-sm font-medium">{action.title}</div>
      <p className="mt-1 text-sm leading-6 text-muted-foreground">{action.description}</p>
      <ul className="mt-2 space-y-1 text-xs leading-5 text-muted-foreground">
        {action.evidence.map((item) => (
          <li key={item}>依据：{item}</li>
        ))}
      </ul>
    </div>
  )
}

const commentTypeOptions = ["汇报", "建议", "提醒"] as const
const commentVerdictOptions = ["通过", "打回", "升级"] as const

const verdictTextClass: Record<(typeof commentVerdictOptions)[number], string> = {
  通过: "text-foreground",
  打回: "text-destructive",
  升级: "text-muted-foreground",
}

function CommentTrail({ comments }: { comments: NonNullable<CourtBoardItem["comments"]> }) {
  return (
    <div className="mt-3 space-y-2 border-t pt-3">
      {comments.map((comment, index) => (
        <div key={`${comment.ts}-${index}`} className="min-w-0 rounded-md bg-muted px-3 py-2 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge variant="outline">{comment.type}</Badge>
            {comment.verdict ? (
              <span className={`font-medium ${verdictTextClass[comment.verdict]}`}>裁决：{comment.verdict}</span>
            ) : null}
            <span className="font-medium">{comment.role}</span>
            <span className="text-muted-foreground">{comment.ts}</span>
          </div>
          <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">{comment.body}</p>
        </div>
      ))}
    </div>
  )
}

function CommentForm({ taskId, onSubmitted }: { taskId: string; onSubmitted: () => void }) {
  const [role, setRole] = useState("中书令")
  const [type, setType] = useState<(typeof commentTypeOptions)[number]>("汇报")
  const [body, setBody] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)

  const handleSubmit = async () => {
    if (!body.trim() || submitting) return
    setSubmitting(true)
    setFeedback(null)
    try {
      const response = await fetch("/api/court-board/comment", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId,
          role,
          type,
          body,
        }),
      })
      const data = (await response.json()) as { error?: string; dryRun?: boolean }
      if (!response.ok) {
        setFeedback(`提交失败：${data.error ?? response.status}`)
        return
      }
      if (data.dryRun) {
        setFeedback("评论已被 dry-run 接收，未写入文件（需 DCOS_ALLOW_JSON_WRITE=true）。")
        return
      }
      setBody("")
      setFeedback("评论已写入。")
      onSubmitted()
    } catch (error) {
      setFeedback(`提交失败：${error instanceof Error ? error.message : "网络错误"}`)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="mt-3 space-y-2 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-muted-foreground">
          角色
          <input
            value={role}
            onChange={(event) => setRole(event.target.value)}
            className="ml-1 h-8 w-28 rounded-md border bg-background px-2 text-xs"
          />
        </label>
        <label className="text-xs text-muted-foreground">
          类型
          <select
            value={type}
            onChange={(event) => setType(event.target.value as (typeof commentTypeOptions)[number])}
            className="ml-1 h-8 rounded-md border bg-background px-2 text-xs"
          >
            {commentTypeOptions.map((option) => (
              <option key={option} value={option}>{option}</option>
            ))}
          </select>
        </label>
      </div>
      <textarea
        value={body}
        onChange={(event) => setBody(event.target.value)}
        placeholder="评论正文（走 /api/court-board/comment 端点追加，不改任务状态）"
        rows={2}
        className="w-full rounded-md border bg-background px-3 py-2 text-xs leading-5"
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" onClick={handleSubmit} disabled={submitting || !body.trim()}>
          {submitting ? "提交中…" : "提交评论"}
        </Button>
        {!body.trim() && !feedback ? (
          <span className="text-xs text-muted-foreground">正文为空时不可提交。</span>
        ) : null}
        {feedback ? <span className="break-words text-xs text-muted-foreground">{feedback}</span> : null}
      </div>
    </div>
  )
}

function RecallPreviewPanel({ item }: { item: CourtBoardItem }) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ prompt: string; warnings: string[] } | null>(null)
  const [copied, setCopied] = useState(false)

  const loadPreview = async () => {
    if (loading) return
    setOpen(true)
    setLoading(true)
    setError(null)
    setCopied(false)
    try {
      const agentId = item.toOfficialId === "all" ? "works" : item.toOfficialId
      const params = new URLSearchParams({ agentId })
      if (item.linkedTaskId) params.set("taskId", item.linkedTaskId)
      if (item.projectId) params.set("projectId", item.projectId)

      const response = await fetch(`/api/recall-preview?${params.toString()}`)
      const data = (await response.json()) as { ok?: boolean; prompt?: string; warnings?: string[]; error?: string }
      if (!response.ok || !data.ok) {
        throw new Error(data.error ?? "Recall 预览失败")
      }
      setPreview({ prompt: data.prompt ?? "", warnings: Array.isArray(data.warnings) ? data.warnings : [] })
    } catch (err) {
      setPreview(null)
      setError(err instanceof Error ? err.message : "Recall 预览失败")
    } finally {
      setLoading(false)
    }
  }

  const copyPrompt = () => {
    if (!preview?.prompt) return
    void navigator.clipboard?.writeText(preview.prompt)
    setCopied(true)
  }

  if (!open) {
    return (
      <div className="mt-2">
        <Button size="sm" variant="outline" onClick={loadPreview}>
          Recall 预览
        </Button>
      </div>
    )
  }

  return (
    <div className="mt-2 min-w-0 space-y-2 rounded-md border bg-muted/50 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium">Recall 预览（只读，不写入）</span>
        <Button size="sm" variant="outline" onClick={copyPrompt} disabled={!preview?.prompt}>
          {copied ? "已复制" : "复制 Prompt"}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          收起
        </Button>
      </div>
      {loading ? <p className="text-xs text-muted-foreground">正在加载 Recall 上下文…</p> : null}
      {error ? <p className="text-xs text-destructive">加载失败：{error}</p> : null}
      {preview ? (
        <>
          {preview.warnings.length > 0 ? (
            <ul className="space-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {preview.warnings.map((warning, index) => (
                <li key={index}>⚠ {warning}</li>
              ))}
            </ul>
          ) : null}
          <pre className="max-h-64 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-background p-2 text-xs leading-5">
            {preview.prompt || "（Recall 上下文为空）"}
          </pre>
        </>
      ) : null}
    </div>
  )
}

function ThreadCard({ threadId, items, onRefresh }: { threadId: string; items: CourtBoardItem[]; onRefresh: () => void }) {
  const sorted = items.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="min-w-0 [overflow-wrap:anywhere]">{threadId}</CardTitle>
          <Badge variant="outline">{items.length} 条交接</Badge>
        </div>
        <CardDescription>同一件事的结构化交接，不是实时群聊。</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="space-y-3">
          {sorted.map((item) => (
            <div key={item.id} className="min-w-0 rounded-md border bg-background p-3 [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center gap-2">
                <DecisionStatusBadge item={item} />
                <Badge variant="secondary">{typeLabels[item.type]}</Badge>
                <span className="text-xs text-muted-foreground">
                  {formatOfficial(item.fromOfficialId)} → {formatOfficial(item.toOfficialId)}
                </span>
              </div>
              <div className="mt-2 text-sm font-medium">{item.title}</div>
              <p className="mt-1 text-sm leading-6 text-muted-foreground">{item.body}</p>
              {item.nextAction ? (
                <p className="mt-2 rounded-md bg-muted px-3 py-2 text-xs leading-5 text-muted-foreground">
                  下一步：{item.nextAction}
                </p>
              ) : null}
              <div className="mt-2 flex flex-wrap gap-3 text-xs">
                <Link className="font-medium underline underline-offset-4" href={`/decisions?ticketId=${encodeURIComponent(item.id)}#operational-ledger`}>
                  查看 Decision Ledger
                </Link>
                {item.linkedTaskId ? (
                  <Link className="font-medium underline underline-offset-4" href={`/tasks?taskId=${encodeURIComponent(item.linkedTaskId)}`}>
                    查看 Task Authority
                  </Link>
                ) : null}
              </div>
              <RecallPreviewPanel item={item} />
              {item.comments && item.comments.length > 0 ? <CommentTrail comments={item.comments} /> : null}
              <CommentForm taskId={item.id} onSubmitted={onRefresh} />
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

function BoardActions({ item, onStatusChange, onChanged }: { item: CourtBoardItem; onStatusChange: (id: string, status: CourtBoardStatus) => void; onChanged: () => void }) {
  if ((item.type === "question" || item.type === "escalation") &&
      (item.status === "open" || item.status === "needs_human" || item.decisionApproval !== undefined)) {
    return <DecisionControls key={`${item.id}:${item.updatedAt}`} item={item} onChanged={onChanged} />
  }
  if (item.status === "open") {
    return (
      <Button size="sm" onClick={() => onStatusChange(item.id, "in_progress")}>
        领取
      </Button>
    )
  }

  if (item.status === "in_progress") {
    return (
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => onStatusChange(item.id, "review_pending")}>
          提交审核
        </Button>
        <Button size="sm" variant="outline" onClick={() => onStatusChange(item.id, "blocked")}>
          阻塞
        </Button>
        <Button size="sm" variant="outline" onClick={() => onStatusChange(item.id, "needs_human")}>
          待朱批
        </Button>
      </div>
    )
  }

  if (item.status === "review_pending") {
    return null
  }

  if (item.status === "blocked") {
    return (
      <Button size="sm" variant="outline" onClick={() => onStatusChange(item.id, "open")}>
        解除阻塞
      </Button>
    )
  }

  if (item.status === "needs_human") {
    return (
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" asChild>
          <Link href="/collab">前往工作台终审</Link>
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onStatusChange(item.id, "open")}>
          退回待领取
        </Button>
      </div>
    )
  }

  return (
    <Button size="sm" variant="ghost" onClick={() => onStatusChange(item.id, "open")}>
      重开
    </Button>
  )
}

const ENGINE_SECTION_HASHES = new Set(["#review-queue", "#trigger-registry", "#scheduled-workflow"])

export function CourtBoardWorkspace({ initialItems, initialGeneratedAt, focusTaskId, hasOperatorCookie = false }: {
  initialItems: CourtBoardItem[]
  initialGeneratedAt: string
  focusTaskId?: string
  hasOperatorCookie?: boolean
}) {
  // 首屏复用服务器序列化的真实生成时间；后续仅在取得新黑板快照时重新计时。
  const [boardSnapshot, setBoardSnapshot] = useState({ items: initialItems, generatedAt: initialGeneratedAt })
  const { items, generatedAt } = boardSnapshot
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>("all")
  const [viewFilter, setViewFilter] = useState<BoardViewFilter>("all")
  const [copiedDraft, setCopiedDraft] = useState<"chronicle" | "decision" | "combined" | null>(null)
  const [boardError, setBoardError] = useState<string | null>(null)
  const [enginePanelOpen, setEnginePanelOpen] = useState(false)
  const [reviewStates, setReviewStates] = useState<Record<string, PublicReviewState>>({})
  const [reviewStateErrors, setReviewStateErrors] = useState<Record<string, string>>({})
  const [reviewQueue, setReviewQueue] = useState<PublicReviewQueue | null>(null)
  const [reviewQueueError, setReviewQueueError] = useState<string | null>(null)
  const [triggerRegistry, setTriggerRegistry] = useState<PublicTriggerRegistry | null>(null)
  const [triggerRegistryError, setTriggerRegistryError] = useState<string | null>(null)
  const [scheduledWorkflow, setScheduledWorkflow] = useState<ScheduledWorkflowProjection | null>(null)
  const [scheduledWorkflowError, setScheduledWorkflowError] = useState<string | null>(null)

  useEffect(() => {
    const syncHash = () => {
      const hash = window.location.hash
      if (ENGINE_SECTION_HASHES.has(hash)) {
        setEnginePanelOpen(true)
        const targetId = hash.slice(1)
        window.requestAnimationFrame(() => {
          document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "start" })
        })
      }
    }
    syncHash()
    window.addEventListener("hashchange", syncHash)
    return () => window.removeEventListener("hashchange", syncHash)
  }, [])

  useEffect(() => {
    if (!hasOperatorCookie) {
      // 本机回环免登录态下复用服务端首屏快照，避免无 Cookie 自动请求触发 401 风暴。
      if (projectFilter === "all") {
        setBoardSnapshot({ items: initialItems, generatedAt: initialGeneratedAt })
      } else {
        setBoardSnapshot({
          items: initialItems.filter((item) => item.project === projectFilter),
          generatedAt: initialGeneratedAt,
        })
      }
      return
    }

    let cancelled = false

    async function loadBoardItems() {
      try {
        const migratedItems = projectFilter === "all" ? await migrateLegacyCourtBoardItems() : null
        const latestItems = migratedItems ?? (await fetchFilteredCourtBoardItems(projectFilter))
        if (!cancelled) {
          setBoardSnapshot({ items: latestItems, generatedAt: new Date().toISOString() })
          setBoardError(null)
        }
      } catch (error) {
        if (!cancelled) {
          setBoardError(error instanceof Error ? error.message : "议事厅状态读取失败")
        }
      }
    }

    void loadBoardItems()

    return () => {
      cancelled = true
    }
  }, [hasOperatorCookie, initialGeneratedAt, initialItems, projectFilter])

  useEffect(() => {
    if (!hasOperatorCookie || !enginePanelOpen) return
    let cancelled = false
    void fetchReviewQueue()
      .then((queue) => {
        if (!cancelled) {
          setReviewQueue(queue)
          setReviewQueueError(null)
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setReviewQueue(null)
          setReviewQueueError(error instanceof Error ? error.message : "审核队列读取失败")
        }
      })
    return () => {
      cancelled = true
    }
  }, [hasOperatorCookie, enginePanelOpen, items])

  useEffect(() => {
    if (!hasOperatorCookie || !enginePanelOpen) return
    let cancelled = false
    void fetchTriggerRegistry()
      .then((registry) => {
        if (!cancelled) {
          setTriggerRegistry(registry)
          setTriggerRegistryError(null)
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setTriggerRegistry(null)
          setTriggerRegistryError(error instanceof Error ? error.message : "触发器注册表读取失败")
        }
      })
    return () => {
      cancelled = true
    }
  }, [hasOperatorCookie, enginePanelOpen])


  useEffect(() => {
    if (!hasOperatorCookie || !enginePanelOpen) return
    let cancelled = false
    void fetchScheduledWorkflowProjection()
      .then((controlPlane) => {
        if (!cancelled) {
          setScheduledWorkflow(controlPlane)
          setScheduledWorkflowError(null)
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setScheduledWorkflow(null)
          setScheduledWorkflowError(error instanceof Error ? error.message : "Scheduled workflow control plane read failed")
        }
      })
    return () => {
      cancelled = true
    }
  }, [hasOperatorCookie, enginePanelOpen])

  useEffect(() => {
    if (!hasOperatorCookie) return
    let cancelled = false
    const reviewableItems = items.filter((item) => item.status === "review_pending" || item.status === "needs_human")
    // 仅对活跃待审核/待朱批工单读取回证，避免对大量历史 done 工单产生 N+1 请求风暴。
    for (const item of reviewableItems) {
      void fetchReviewState(item.id)
        .then((state) => {
          if (!cancelled) {
            setReviewStates((previous) => ({ ...previous, [item.id]: state }))
            setReviewStateErrors((previous) => {
              const next = { ...previous }
              delete next[item.id]
              return next
            })
          }
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            setReviewStates((previous) => {
              const next = { ...previous }
              delete next[item.id]
              return next
            })
            setReviewStateErrors((previous) => ({
              ...previous,
              [item.id]: error instanceof Error ? error.message : "审查回证读取失败",
            }))
          }
        })
    }
    return () => {
      cancelled = true
    }
  }, [hasOperatorCookie, items])

  const heartbeat = useMemo(() => calculateCourtBoardHeartbeat(items, new Date(generatedAt)), [items, generatedAt])
  const draft = useMemo(() => calculateCourtBoardDraft(items, heartbeat, new Date(generatedAt)), [items, heartbeat, generatedAt])
  const unresolved = items.filter((item) => item.status !== "done")
  const open = items.filter((item) => item.status === "open")
  const needsHuman = items.filter((item) => item.status === "needs_human")
  const blocked = items.filter((item) => item.status === "blocked")
  const reviewPending = items.filter((item) => item.status === "review_pending")
  const readyToClaimCount = useMemo(
    () => items.filter((item) => isReadyToClaim(item, items)).length,
    [items],
  )
  const filteredItems = useMemo(
    () => filterBoardItemsByView(items, viewFilter),
    [items, viewFilter],
  )
  const convoyGroups = useMemo(() => groupBoardItemsByConvoy(items), [items])
  const namedConvoyCount = useMemo(
    () => convoyGroups.filter((group) => group.isNamed).length,
    [convoyGroups],
  )
  const focusedItems = useMemo(
    () => focusTaskId
      ? [...items]
          .filter((item) => item.id === focusTaskId || item.linkedTaskId === focusTaskId)
          .sort((left, right) => left.id.localeCompare(right.id))
      : [],
    [focusTaskId, items],
  )

  const threadMap = Object.groupBy(items, (item) => item.threadId)

  const threads = Object.entries(threadMap).map(
    ([threadId, threadItems]) => [threadId, threadItems ?? []] as const,
  )

  const handleStatusChange = async (id: string, status: CourtBoardStatus) => {
    const targetItem = items.find((item) => item.id === id)
    if (!targetItem) return

    const nextItem = {
      ...targetItem,
      status,
      updatedAt: new Date().toISOString(),
    }

    try {
      await upsertCourtBoardItem(nextItem)
      const latestItems = await fetchFilteredCourtBoardItems(projectFilter)
      setBoardSnapshot({ items: latestItems, generatedAt: new Date().toISOString() })
      setBoardError(null)
    } catch (error) {
      setBoardError(error instanceof Error ? error.message : "议事厅状态写入失败")
    }
  }

  // 只重新拉取，不回写。旧实现会把全部工单回写成构建期快照（initialItems），
  // 误点一次即批量丢失此后的运行态变更；如需真正的重置能力，走带鉴权的专用
  // 端点 + seed 文件 + 审计记录（见 DCOS-BOARD-RESET-1）。
  const handleReset = async () => {
    try {
      const latestItems = await fetchFilteredCourtBoardItems(projectFilter)
      setBoardSnapshot({ items: latestItems, generatedAt: new Date().toISOString() })
      setBoardError(null)
    } catch (error) {
      setBoardError(error instanceof Error ? error.message : "议事厅刷新失败")
    }
  }

  const handleCopyDraft = (kind: "chronicle" | "decision" | "combined", content: string) => {
    void navigator.clipboard.writeText(content)
    setCopiedDraft(kind)
    window.setTimeout(() => setCopiedDraft(null), 1600)
  }

  return (
    <>
      {boardError ? (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {boardError}
        </div>
      ) : null}
      {focusTaskId ? (
        <Card className="border-primary/30 bg-primary/5" id="board-focus">
          <CardHeader>
            <CardTitle>深链聚焦</CardTitle>
            <CardDescription>只按明确的 Board item id 或 linkedTaskId 聚焦；不会从标题/正文推断身份。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-2 text-sm">
            <div className="break-all font-mono text-xs">requested: {focusTaskId}</div>
            {focusedItems.length ? focusedItems.map((item) => (
              <div key={item.id} className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border bg-background p-3 [overflow-wrap:anywhere]">
                <DecisionStatusBadge item={item} />
                <span className="font-medium">{item.id}</span>
                {item.linkedTaskId ? <span className="text-xs text-muted-foreground">linkedTaskId={item.linkedTaskId}</span> : null}
                <Link className="text-xs font-medium underline underline-offset-4" href={`/decisions?ticketId=${encodeURIComponent(item.id)}#operational-ledger`}>Decision Ledger</Link>
                {item.linkedTaskId ? <Link className="text-xs font-medium underline underline-offset-4" href={`/tasks?taskId=${encodeURIComponent(item.linkedTaskId)}`}>Task Authority</Link> : null}
              </div>
            )) : <p className="text-muted-foreground">当前 Board 没有匹配记录；不会用本地/历史任务状态补成 Board 事实。</p>}
          </CardContent>
        </Card>
      ) : null}
      <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
        <MetricCard title="未结工单" value={unresolved.length} helper="待领取、执行中、待审核、阻塞和待朱批都算未结。" />
        <MetricCard title="待领取" value={open.length} helper="对应官员只需要查看分配给自己的 open 工单。" />
        <MetricCard title="待审核" value={reviewPending.length} helper="交付先停这里，御史台「审核·通过」后才能收单。" />
        <MetricCard title="待朱批" value={needsHuman.length} helper="花钱、对外、动核心或拿不准时停在这里。" />
        <MetricCard title="阻塞" value={blocked.length} helper="等待外部条件或上一棒结果，不空转消耗 token。" />
      </section>

      <div className="min-w-0 space-y-3">
        <search aria-label="议事厅工单筛选" className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-muted-foreground">项目</span>
            {projectFilterOptions.map((option) => (
              <Button
                key={option.value}
                type="button"
                size="sm"
                variant={projectFilter === option.value ? "default" : "outline"}
                aria-pressed={projectFilter === option.value}
                onClick={() => setProjectFilter(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-muted-foreground">视图</span>
            {(
              [
                { value: "all", label: `全部 (${items.length})` },
                { value: "ready_to_claim", label: `可立即领取 (${readyToClaimCount})` },
                { value: "needs_human", label: `待人工 / 朱批 (${needsHuman.length})` },
                { value: "convoy", label: `按批次分组 (${namedConvoyCount})` },
              ] as const
            ).map((option) => (
              <Button
                key={option.value}
                type="button"
                size="sm"
                variant={viewFilter === option.value ? "default" : "outline"}
                aria-pressed={viewFilter === option.value}
                onClick={() => setViewFilter(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </search>

        {viewFilter === "convoy" ? (
          <Card>
            <CardHeader>
              <CardTitle>批次分组总览（Convoy）</CardTitle>
              <CardDescription>按 convoyId 聚合关联工单，快速查看各批次已交付、可领取与阻塞情况。</CardDescription>
            </CardHeader>
            <CardContent>
              {namedConvoyCount === 0 ? (
                <p className="text-sm text-muted-foreground">
                  当前尚无带 convoyId 的批次工单；建单或更新工单时提供 convoyId 即可自动按批次聚合。
                </p>
              ) : null}
              <div className={`grid gap-3 md:grid-cols-2 xl:grid-cols-3 ${namedConvoyCount === 0 ? "mt-3" : ""}`}>
                {convoyGroups.map((group) => (
                  <div key={group.convoyId} className="min-w-0 rounded-md border bg-background p-3 [overflow-wrap:anywhere]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-sm">{group.label}</span>
                      <Badge variant={group.isNamed ? "secondary" : "outline"}>
                        已交付 {group.doneCount} / {group.items.length}
                      </Badge>
                    </div>
                    <div className="mt-1.5 text-xs text-muted-foreground">
                      可领取 {group.readyCount} · 阻塞/待前置 {group.blockedCount}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {group.items.map((member) => (
                        <Badge key={member.id} variant="outline" className="font-mono text-[11px]">
                          {member.id}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        ) : null}

        <DataTable
          title="黑板工单"
          rows={filteredItems}
          getRowKey={(item) => item.id}
          columns={[
            {
              header: "状态",
              className: "min-w-28",
              cell: (item) => <DecisionStatusBadge item={item} />,
            },
            {
              header: "类型",
              className: "min-w-24",
              cell: (item) => <Badge variant="secondary">{typeLabels[item.type]}</Badge>,
            },
            {
              header: "标题",
              className: "min-w-72",
              cell: (item) => {
                const unresolvedBlockers = getUnresolvedBlockers(item, items)
                return (
                  <div>
                    <div className="font-medium">{item.title}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{item.id}</span>
                      {item.convoyId ? <Badge variant="outline">批次 {item.convoyId}</Badge> : null}
                    </div>
                    {unresolvedBlockers.length > 0 ? (
                      <div className="mt-1 text-xs text-amber-800">前置未结：{unresolvedBlockers.join("、")}</div>
                    ) : null}
                  </div>
                )
              },
            },
            {
              header: "交接",
              className: "min-w-48",
              cell: (item) => `${formatOfficial(item.fromOfficialId)} → ${formatOfficial(item.toOfficialId)}`,
            },
            {
              header: "项目",
              className: "min-w-40",
              cell: (item) => getProjectName(item.projectId),
            },
            {
              header: "关联任务",
              className: "min-w-48",
              cell: (item) => (item.linkedTaskId ? getTaskTitle(item.linkedTaskId) : "无"),
            },
            {
              header: "操作",
              className: "min-w-56",
              cell: (item) => (
                <div className="flex flex-col gap-2">
                  <BoardActions item={item} onStatusChange={handleStatusChange} onChanged={handleReset} />
                  {item.status === "review_pending" || item.status === "done" || item.status === "needs_human" ? (
                    <ReviewControls
                      item={item}
                      reviewState={reviewStates[item.id] ?? null}
                      error={reviewStateErrors[item.id]}
                      onChanged={handleReset}
                    />
                  ) : null}
                </div>
              ),
            },
          ]}
        />
      </div>

      <section className="grid gap-4 xl:grid-cols-2">
        {threads.map(([threadId, threadItems]) => (
          <ThreadCard key={threadId} threadId={threadId} items={threadItems} onRefresh={handleReset} />
        ))}
      </section>
      <details
        className="rounded-md border bg-card p-4"
        open={enginePanelOpen}
        onToggle={(event) => setEnginePanelOpen(event.currentTarget.open)}
      >
        <summary className="cursor-pointer text-sm font-medium text-muted-foreground outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          内部引擎监控与决策草稿（默认折叠，按需展开）
        </summary>
        <div className="mt-4 space-y-6">
          {!hasOperatorCookie ? (
            <p className="rounded-md border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900">
              当前为本机免登录只读视图；如需查看实时审核队列、触发器与调度控制面，请先
              <Link className="ml-1 underline underline-offset-4" href="/remote-access">完成操作员登录</Link>。
            </p>
          ) : null}
      <nav className="flex flex-wrap gap-2 rounded-md border bg-muted/20 p-3 text-sm" aria-label="Court Board sections">
        <Link className="underline underline-offset-4" href="#review-queue">Human Review Queue</Link>
        <Link className="underline underline-offset-4" href="#trigger-registry">Trigger Registry</Link>
        <Link className="underline underline-offset-4" href="#scheduled-workflow">Scheduled Workflow</Link>
      </nav>
      <Card id="review-queue">
        <CardHeader>
          <CardTitle>Human Review Queue</CardTitle>
          <CardDescription>只读聚合投影：显示审核积压、等待年龄、handoff/attempt 状态与瓶颈；不会启动 reviewer 或修改 Board。</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {reviewQueue ? (
            <>
              <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
                <MetricCard title="队列总量" value={reviewQueue.metrics.totalQueued} helper={`最老：${formatQueueAge(reviewQueue.metrics.oldestAgeMs)}${reviewQueue.metrics.oldestTaskId ? ` · ${reviewQueue.metrics.oldestTaskId}` : ""}`} />
                <MetricCard title="待审核" value={reviewQueue.metrics.pendingCount} helper="议事厅状态：待审核（review_pending）" />
                <MetricCard title="待朱批" value={reviewQueue.metrics.needsHumanCount} helper="议事厅状态：待朱批（needs_human）" />
                <MetricCard title="审查运行中" value={reviewQueue.metrics.runningReviewCount} helper="最近审查：运行中（running）" />
                <MetricCard title="失败/陈旧" value={reviewQueue.metrics.failedOrStaleReviewCount} helper="最近审查：失败或已陈旧（failed / stale）" />
                <MetricCard title="24h 审查结论" value={reviewQueue.metrics.reviewDecisionsLast24h} helper={`7d=${reviewQueue.metrics.reviewDecisionsLast7d} · 日均=${reviewQueue.metrics.averageReviewDecisionsPerDay7d}`} />
              </section>
              <DataTable
                rows={reviewQueue.items}
                getRowKey={(item) => item.taskId}
                columns={[
                  { header: "工单", className: "min-w-56", cell: (item) => <div><div className="font-medium">{item.title}</div><div className="text-xs text-muted-foreground">{item.taskId}</div></div> },
                  { header: "状态", className: "min-w-28", cell: (item) => <Badge variant="outline" className="gap-1"><span>{statusLabels[item.boardStatus]}</span><span className="font-mono text-[10px] font-normal opacity-70">{item.boardStatus}</span></Badge> },
                  { header: "队列年龄", className: "min-w-24", cell: (item) => <span title={`derived from ${item.queueEnteredAtSource}: ${item.queueEnteredAt}`}>{formatQueueAge(item.derivedAgeMs)}</span> },
                  { header: "交审快照", className: "min-w-32", cell: (item) => item.handoffStatus ? <StatusWithRaw label={handoffStatusLabels[item.handoffStatus]} raw={item.handoffStatus} /> : "无快照" },
                  { header: "审查状态", className: "min-w-32", cell: (item) => item.latestAttemptStatus ? <StatusWithRaw label={attemptStatusLabels[item.latestAttemptStatus]} raw={item.latestAttemptStatus} /> : "未开始" },
                  { header: "审查结论", className: "min-w-32", cell: (item) => item.latestVerdict ? <StatusWithRaw label={verdictStatusLabels[item.latestVerdict]} raw={item.latestVerdict} /> : "—" },
                  { header: "瓶颈", className: "min-w-40", cell: (item) => <div><span className="font-medium">{reviewBottleneckLabels[item.bottleneckCode]}</span>{item.warnings.length ? <div className="text-xs text-amber-700">{item.warnings.length} warning(s)</div> : null}</div> },
                  { header: "Reviewer", className: "min-w-36", cell: (item) => item.assignedReviewer ?? "无权威指派来源" },
                  {
                    header: "Navigation",
                    className: "min-w-52",
                    cell: (item) => (
                      <div className="flex flex-wrap gap-2 text-xs">
                        <Link className="underline underline-offset-4" href={`/court-board?taskId=${encodeURIComponent(item.taskId)}#board-focus`}>Board</Link>
                        <Link className="underline underline-offset-4" href={`/decisions?ticketId=${encodeURIComponent(item.taskId)}#operational-ledger`}>Decision Ledger</Link>
                      </div>
                    ),
                  },
                ]}
              />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {reviewQueueError ? `审核队列暂不可用：${reviewQueueError}` : "正在读取审核队列…"}
            </p>
          )}
        </CardContent>
      </Card>

      <Card id="trigger-registry">
        <CardHeader>
          <CardTitle>Trigger Registry</CardTitle>
          <CardDescription>只读宿主触发器观测：显示 live state、cadence、action、provenance gap 与 allowed-effect 上限；不会修改 Scheduler，也不会创建 Task/Execution。</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {triggerRegistry ? (
            <>
              <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
                <MetricCard title="已登记" value={triggerRegistry.metrics.total} helper="当前只登记已知受审触发器" />
                <MetricCard title="Live observed" value={triggerRegistry.metrics.observed} helper="宿主状态读取成功" />
                <MetricCard title="Drift" value={triggerRegistry.metrics.withDrift} helper="仅报告，不自动 reconcile" />
                <MetricCard title="缺审批引用" value={triggerRegistry.metrics.missingApprovedPolicyRef} helper="approvedPolicyRef = null" />
                <MetricCard title="宿主未托管" value={triggerRegistry.metrics.unmanagedRegistration} helper="无 DCOS registration desired-state" />
                <MetricCard title="Execution authority" value={triggerRegistry.authority.canCreateExecution ? 1 : 0} helper="必须保持 0" />
              </section>
              <DataTable
                rows={triggerRegistry.triggers}
                getRowKey={(item) => item.triggerId}
                columns={[
                  { header: "Trigger", className: "min-w-56", cell: (item) => <div><div className="font-medium">{item.triggerId}</div><div className="text-xs text-muted-foreground">{item.sourceRef}</div></div> },
                  { header: "观测状态", className: "min-w-36", cell: (item) => <div><Badge variant="outline" className="gap-1"><span>{triggerObservationLabels[item.observationStatus]}</span><span className="font-mono text-[10px] font-normal opacity-70">{item.observationStatus}</span></Badge><div className="mt-1 text-xs text-muted-foreground">启用：{item.observedEnabled === null ? "未知" : item.observedEnabled ? "是" : "否"}（{String(item.observedEnabled)}）</div></div> },
                  { header: "Cadence", className: "min-w-44", cell: (item) => <div>{item.cadence ?? "—"}<div className="text-xs text-muted-foreground">next {formatTriggerTime(item.nextRunAt)}</div></div> },
                  { header: "Last run", className: "min-w-44", cell: (item) => <div>{formatTriggerTime(item.lastRunAt)}<div className="text-xs text-muted-foreground">result={item.lastResult ?? "—"} · missed={item.missedRuns ?? "—"}</div></div> },
                  { header: "Allowed effect", className: "min-w-56", cell: (item) => <div className="text-xs leading-5"><div>Board suggestion: {String(item.allowedEffect.canWriteBoardSuggestion)}</div><div>Task: {String(item.allowedEffect.canCreateTask)} · Execution: {String(item.allowedEffect.canCreateExecution)}</div><div>Status/finalize/provider: {String(item.allowedEffect.canChangeBoardStatus)}/{String(item.allowedEffect.canFinalize)}/{String(item.allowedEffect.canInvokeProvider)}</div></div> },
                  { header: "Drift", className: "min-w-52", cell: (item) => item.driftCodes.length ? <ul className="space-y-1 text-xs text-amber-700">{item.driftCodes.map((code) => <li key={code}>{triggerDriftLabels[code]}</li>)}</ul> : <span className="text-xs text-muted-foreground">无 live contract drift</span> },
                  { header: "Provenance", className: "min-w-64", cell: (item) => <div className="text-xs leading-5"><div>managedByDcos={String(item.managedByDcos)}</div><div>approvedPolicyRef={item.approvedPolicyRef ?? "null"}</div>{item.provenanceGaps.map((gap) => <div key={gap} className="text-amber-700">{triggerProvenanceLabels[gap]}</div>)}</div> },
                ]}
              />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {triggerRegistryError ? `触发器注册表暂不可用：${triggerRegistryError}` : "正在读取宿主触发器…"}
            </p>
          )}
        </CardContent>
      </Card>

      <Card id="scheduled-workflow">
        <CardHeader>
          <CardTitle>Scheduled Workflow Control Plane</CardTitle>
          <CardDescription>Read-only dry-run projection. Policies, proposals, and admission evidence never create Tasks/Executions, invoke providers, mutate Scheduler state, or finalize Board work.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {scheduledWorkflow ? (
            <>
              <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
                <MetricCard title="Policies" value={scheduledWorkflow.metrics.policies} helper="Human approval required; production activation mode remains forbidden" />
                <MetricCard title="Proposals" value={scheduledWorkflow.metrics.proposals} helper="existing_task_only immutable evidence" />
                <MetricCard title="Admission evidence" value={scheduledWorkflow.metrics.admissionDecisions} helper="dry-run operational decisions only" />
                <MetricCard title="Would admit" value={scheduledWorkflow.metrics.wouldAdmitDryRuns} helper="still cannot create Execution" />
                <MetricCard title="Execution authority" value={scheduledWorkflow.authority.canCreateExecution ? 1 : 0} helper="must remain 0" />
                <MetricCard title="Scheduler authority" value={scheduledWorkflow.authority.canMutateScheduler ? 1 : 0} helper="must remain 0" />
              </section>
              <DataTable
                rows={scheduledWorkflow.admissionDecisions.slice(-8).reverse()}
                getRowKey={(item) => item.admissionDecisionId}
                columns={[
                  { header: "准入结论", className: "min-w-44", cell: (item) => <div><Badge variant="outline" className="gap-1"><span>{scheduledDecisionLabels[item.decision]}</span><span className="font-mono text-[10px] font-normal opacity-70">{item.decision}</span></Badge><div className="mt-1 text-xs text-muted-foreground">{item.reasonCodes.join(", ")}</div></div> },
                  { header: "Proposal", className: "min-w-56", cell: (item) => <div className="text-xs"><div>{item.proposalId}</div><div className="text-muted-foreground">policy={item.policyRef}</div></div> },
                  { header: "Authority", className: "min-w-56", cell: (item) => <div className="text-xs leading-5"><div>createExecution={String(item.canCreateExecution)}</div><div>providerInvocations={item.providerInvocationCount}</div><div>finalTruthAuthority={String(item.finalTruthAuthority)}</div></div> },
                ]}
              />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {scheduledWorkflowError ? `Scheduled workflow control plane unavailable: ${scheduledWorkflowError}` : "Reading scheduled workflow control plane..."}
            </p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>调度巡检建议视图</CardTitle>
              <CardDescription>页面内推导本身只读；宿主机可由外部调度器调用受控 API 追加建议评论，但不会改 Board 状态或唤醒真实 Agent。</CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">focus: {heartbeat.focusThreadId ?? "无"}</Badge>
              <Button size="sm" variant="outline" onClick={handleReset}>
                <RotateCcw className="size-3.5" />
                刷新看板
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="rounded-md bg-muted px-3 py-2 text-sm leading-6 text-muted-foreground">{heartbeat.summary}</p>
          <div className="grid gap-3 lg:grid-cols-3">
            {heartbeat.actions.map((action) => (
              <ActionCard key={action.id} action={action} />
            ))}
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            <div className="min-w-0 rounded-md border bg-background p-3 [overflow-wrap:anywhere]">
              <div className="text-sm font-medium">待人类终审</div>
              <div className="mt-2 space-y-2">
                {heartbeat.humanApprovals.length ? (
                  heartbeat.humanApprovals.map((item) => (
                    <div key={item.id} className="text-sm leading-6 text-muted-foreground">
                      {item.title}：{item.nextAction ?? item.body}
                    </div>
                  ))
                ) : (
                  <div className="text-sm text-muted-foreground">本轮没有待人类终审事项。</div>
                )}
              </div>
            </div>
            <div className="min-w-0 rounded-md border bg-background p-3 [overflow-wrap:anywhere]">
              <div className="text-sm font-medium">安全约束</div>
              <ul className="mt-2 space-y-1 text-sm leading-6 text-muted-foreground">
                {heartbeat.constraints.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
              <div className="mt-2 text-xs text-muted-foreground">下一轮：{heartbeat.nextWakeup}</div>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>治理流转协议</CardTitle>
          <CardDescription>先手动跑通，再考虑定时调度巡检自动化。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm leading-6 text-muted-foreground sm:grid-cols-2 lg:grid-cols-5">
          {["主控派发", "执行端领取", "交付结果", "独立审校", "人类终审"].map((step, index) => (
            <div key={step} className="min-w-0 rounded-md border bg-background p-3">
              <div className="text-xs text-muted-foreground">Step {index + 1}</div>
              <div className="mt-1 font-medium text-foreground">{step}</div>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <CardTitle>执行日志 / 决策草稿</CardTitle>
              <CardDescription>从当前工单状态本地生成，只复制，不自动写入知识库或运行态文件。</CardDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => handleCopyDraft("chronicle", draft.chronicleMarkdown)}>
                <Copy className="size-3.5" />
                {copiedDraft === "chronicle" ? "已复制" : "复制执行日志"}
              </Button>
              <Button size="sm" variant="outline" onClick={() => handleCopyDraft("decision", draft.decisionMarkdown)}>
                <Copy className="size-3.5" />
                {copiedDraft === "decision" ? "已复制" : "复制决策草稿"}
              </Button>
              <Button size="sm" onClick={() => handleCopyDraft("combined", draft.combinedMarkdown)}>
                <Copy className="size-3.5" />
                {copiedDraft === "combined" ? "已复制" : "复制合并草稿"}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <pre className="max-h-96 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/50 p-4 text-xs leading-6 text-muted-foreground">
            {draft.combinedMarkdown}
          </pre>
        </CardContent>
      </Card>

        </div>
      </details>
    </>
  )
}
