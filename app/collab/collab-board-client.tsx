"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useState, type FormEvent } from "react"
import {
  AlertTriangle,
  BellRing,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  FileCode2,
  FileText,
  FolderGit2,
  Loader2,
  Plug,
  Plus,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  UserCheck,
  XCircle,
} from "lucide-react"

import { AgentHubDrawer } from "@/app/collab/agent-hub-drawer"
import { CreateTicketModal } from "@/app/collab/create-ticket-modal"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import type { CollabBoardSnapshot, ReadOnlyGitDiffResult } from "@/lib/collab-board"
import { REJECTION_REASON_OPTIONS } from "@/lib/review/rejection-taxonomy"
import type { CourtBoardItem, CourtBoardReviewSummary } from "@/lib/types"

const REASON_LABEL_MAP = new Map<string, string>(
  REJECTION_REASON_OPTIONS.map((opt) => [opt.code, opt.label]),
)

const SEVERITY_BADGE_CLASS: Record<string, string> = {
  critical: "border-red-300 bg-red-50 text-red-700",
  high: "border-amber-300 bg-amber-50 text-amber-800",
  medium: "border-sky-300 bg-sky-50 text-sky-800",
  low: "border-slate-300 bg-slate-50 text-slate-700",
}

function buildClientDispatchPack(item: CourtBoardItem, resourceHash?: string): string {
  return [
    "DCOS_TASK_CONTEXT_V1",
    `taskId: ${item.id}`,
    `projectId: ${item.projectId}`,
    `assignedRole: executor`,
    `targetAgent: ${item.claimedBy ?? item.toOfficialId}`,
    ...(resourceHash ? [`expectedResourceHash: ${resourceHash}`] : []),
    `title: ${item.title}`,
    "",
    "执行与治理红线：",
    "1. 写入前必须携带上述 expectedResourceHash（防止多 Agent 并发覆盖）；",
    "2. 若尚未领单请先调用 dcos_claim_task（role=executor），严格在工单范围内实现并跑通验证；",
    "3. 严禁自审通过或自动标为 DONE，严禁写入 memory/approved/，完成后提交独立审校并等待人类终审。",
    "",
    "验收标准：",
    item.body || "(请参考工单说明)",
    ...(item.nextAction ? ["", `下一步提示：${item.nextAction}`] : []),
  ].join("\n")
}

type DryRunResponse = {
  ok: boolean
  elapsedMs?: number
  error?: string
  code?: string
  result?: {
    taskId: string
    status: string
    dryRun: boolean
    requiresHumanConfirmation: true
    review: CourtBoardReviewSummary
  }
}

type PendingOperatorAction =
  | { type: "dry-run" }
  | { type: "diff"; baseRef: string }
  | { type: "signoff"; taskId: string; action: "approve_done" | "return_in_progress" }

type Props = {
  initialSnapshot: CollabBoardSnapshot
  hasOperatorCookie: boolean
}

export function CollabRemoteLoginPrompt() {
  const router = useRouter()
  const [token, setToken] = useState("")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !token) return
    setBusy(true)
    setMessage(null)
    try {
      const response = await fetch("/api/remote-auth", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      })
      if (!response.ok) {
        setMessage("登录失败，请核对操作员口令。")
        return
      }
      const verification = await fetch("/api/remote-auth", {
        credentials: "same-origin",
        cache: "no-store",
      })
      const session = (await verification.json()) as { authenticated?: boolean }
      if (!verification.ok || session.authenticated !== true) {
        setMessage("口令已提交，但浏览器登录会话未确认；请检查当前网址与 Cookie 设置。")
        return
      }
      setMessage("登录成功，正在加载工作台…")
      router.refresh()
    } catch {
      setMessage("登录请求未完成，请检查服务连接后重试。")
    } finally {
      setToken("")
      setBusy(false)
    }
  }

  return (
    <Card className="mx-6 max-w-lg border-amber-300 bg-amber-50/60">
      <CardContent className="pt-4">
        <form className="flex flex-col gap-3" onSubmit={handleLogin}>
          <div>
            <h2 className="text-sm font-semibold">登录后查看工作台</h2>
            <p className="mt-1 text-sm text-muted-foreground">输入操作员口令，在当前页面完成登录。</p>
          </div>
          <label htmlFor="collab-remote-token" className="text-sm font-medium">操作员口令</label>
          <Input
            id="collab-remote-token"
            name="token"
            type="password"
            autoComplete="current-password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            disabled={busy}
            required
          />
          <Button type="submit" disabled={busy || !token} className="min-h-11 self-start">
            {busy ? "正在确认登录…" : "登录"}
          </Button>
          {message && <p className="text-sm" role={message.startsWith("登录成功") ? "status" : "alert"}>{message}</p>}
        </form>
      </CardContent>
    </Card>
  )
}

export function CollabBoardClient({ initialSnapshot, hasOperatorCookie }: Props) {
  const router = useRouter()
  const [snapshot, setSnapshot] = useState<CollabBoardSnapshot>(initialSnapshot)
  const [operatorSession, setOperatorSession] = useState(hasOperatorCookie)
  const [operatorAuthPrompt, setOperatorAuthPrompt] = useState(false)
  const [operatorToken, setOperatorToken] = useState("")
  const [operatorAuthBusy, setOperatorAuthBusy] = useState(false)
  const [operatorAuthError, setOperatorAuthError] = useState<string | null>(null)
  const [pendingOperatorAction, setPendingOperatorAction] = useState<PendingOperatorAction | null>(null)
  const [inboxOpen, setInboxOpen] = useState(initialSnapshot.inbox.totalCount > 0)
  const [copiedTaskId, setCopiedTaskId] = useState<string | null>(null)
  const [highlightedTaskId, setHighlightedTaskId] = useState<string | null>(null)

  // Done column folding / pagination
  const [doneExpanded, setDoneExpanded] = useState(false)
  const [doneVisibleCount, setDoneVisibleCount] = useState(6)

  // Inline read-only git diff per card
  const [openDiffTaskIds, setOpenDiffTaskIds] = useState<Record<string, boolean>>({})
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [diffData, setDiffData] = useState<ReadOnlyGitDiffResult | null>(null)
  const [expandedDiffFiles, setExpandedDiffFiles] = useState<Record<string, boolean>>({})

  // Human sign-off action state (in-memory only, never persisted)
  const [humanSignoffToken, setHumanSignoffToken] = useState("")
  const [signoffNotes, setSignoffNotes] = useState<Record<string, string>>({})
  const [signoffBusyTaskId, setSignoffBusyTaskId] = useState<string | null>(null)
  const [signoffFeedback, setSignoffFeedback] = useState<{ taskId: string; type: "ok" | "error"; message: string } | null>(null)

  // Bridge Hold queue action state
  const [holdPatchedArgs, setHoldPatchedArgs] = useState<Record<string, string>>({})
  const [holdNotes, setHoldNotes] = useState<Record<string, string>>({})
  const [holdBusyId, setHoldBusyId] = useState<string | null>(null)
  const [holdFeedback, setHoldFeedback] = useState<{ holdId: string; type: "ok" | "error"; message: string } | null>(null)

  // Agent Hub drawer, Create Ticket modal, and lightweight toast
  const [agentHubOpen, setAgentHubOpen] = useState(false)
  const [createTicketOpen, setCreateTicketOpen] = useState(false)
  const [toastMessage, setToastMessage] = useState<string | null>(null)

  // Dry-run rehearsal drawer state
  const defaultDryRunTaskId =
    snapshot.columns.reviewAndSignoff[0]?.id ??
    snapshot.columns.inProgress[0]?.id ??
    snapshot.columns.ready[0]?.id ??
    snapshot.allTasks[0]?.id ??
    ""
  const [dryRunTaskId, setDryRunTaskId] = useState(defaultDryRunTaskId)
  const [dryRunBaseRef, setDryRunBaseRef] = useState("master")
  const [dryRunLoading, setDryRunLoading] = useState(false)
  const [dryRunResponse, setDryRunResponse] = useState<DryRunResponse | null>(null)
  const [showRawDryRunJson, setShowRawDryRunJson] = useState(false)

  function showToast(message: string) {
    setToastMessage(message)
    window.setTimeout(() => {
      setToastMessage((current) => (current === message ? null : current))
    }, 2600)
  }

  function handleTicketCreated(item: CourtBoardItem) {
    setSnapshot((prev) => {
      const nextReady = [item, ...prev.columns.ready.filter((existing) => existing.id !== item.id)]
      return {
        ...prev,
        terminals: {
          ...prev.terminals,
          gemini: { readyCount: nextReady.length },
        },
        columns: {
          ...prev.columns,
          ready: nextReady,
        },
        allTasks: [
          {
            id: item.id,
            title: item.title,
            status: item.status,
            projectId: item.projectId,
            claimedBy: item.claimedBy,
          },
          ...prev.allTasks.filter((t) => t.id !== item.id),
        ],
      }
    })
    showToast(`已新建工单 ${item.id}，已加入「待派发」列`)
    router.refresh()
  }

  async function handleCopyDispatchPack(item: CourtBoardItem) {
    const hash = snapshot.taskHashes?.[item.id]
    const text = buildClientDispatchPack(item, hash)
    try {
      await navigator.clipboard.writeText(text)
      setCopiedTaskId(item.id)
      showToast(`已复制 ${item.id} 派发指令（含 CAS 哈希与红线约束）`)
      setTimeout(() => setCopiedTaskId((current) => (current === item.id ? null : current)), 2000)
    } catch {
      setCopiedTaskId(null)
      showToast("复制失败，请检查浏览器剪贴板权限。")
    }
  }

  function jumpToTask(taskId: string) {
    setHighlightedTaskId(taskId)
    const el = document.getElementById(`collab-task-${taskId}`)
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" })
    }
    setTimeout(() => setHighlightedTaskId((curr) => (curr === taskId ? null : curr)), 3000)
  }

  async function toggleInlineDiff(taskId: string) {
    const nextOpen = !openDiffTaskIds[taskId]
    setOpenDiffTaskIds((prev) => ({ ...prev, [taskId]: nextOpen }))
    if (nextOpen && !diffData && !diffLoading) {
      await loadReadOnlyDiff("master")
    }
  }

  async function loadReadOnlyDiff(baseRef: string) {
    setDiffLoading(true)
    setDiffError(null)
    try {
      const response = await fetch(`/api/collab/diff?base=${encodeURIComponent(baseRef)}`, {
        cache: "no-store",
      })
      const json = (await response.json()) as { ok: boolean; diff?: ReadOnlyGitDiffResult; error?: string }
      if (response.status === 401) {
        setPendingOperatorAction({ type: "diff", baseRef })
        setOperatorAuthPrompt(true)
        setOperatorAuthError("查看只读 git diff 需要先完成操作员登录，请输入口令后自动加载。")
        setDiffError("需要操作员登录后查看只读 git diff（已在顶部弹出登录框）。")
        return
      }
      if (!response.ok || !json.ok || !json.diff) {
        setDiffError(json.error ?? `加载失败（HTTP ${response.status}）`)
      } else {
        setDiffData(json.diff)
      }
    } catch (error) {
      setDiffError(error instanceof Error ? error.message : "网络错误")
    } finally {
      setDiffLoading(false)
    }
  }

  async function sendHumanSignoff(taskId: string, action: "approve_done" | "return_in_progress") {
    setSignoffBusyTaskId(taskId)
    setSignoffFeedback(null)
    try {
      const headers: Record<string, string> = { "content-type": "application/json" }
      if (humanSignoffToken.trim()) {
        headers["x-dcos-human-signoff-token"] = humanSignoffToken.trim()
      }
      const response = await fetch("/api/collab/signoff", {
        method: "POST",
        headers,
        body: JSON.stringify({
          taskId,
          action,
          note: signoffNotes[taskId] ?? "",
        }),
      })
      const json = (await response.json()) as {
        ok?: boolean
        error?: string
        item?: CourtBoardItem
        nextStatus?: string
      }
      if (!response.ok || !json.ok || !json.item) {
        setSignoffFeedback({
          taskId,
          type: "error",
          message: json.error ?? `操作失败（HTTP ${response.status}）`,
        })
        return
      }

      const updatedItem = json.item
      setSnapshot((prev) => {
        const nextReview = prev.columns.reviewAndSignoff.filter((item) => item.id !== taskId)
        const nextReady =
          updatedItem.status === "open"
            ? [updatedItem, ...prev.columns.ready.filter((item) => item.id !== taskId)]
            : prev.columns.ready
        const nextInProgress =
          updatedItem.status === "in_progress"
            ? [updatedItem, ...prev.columns.inProgress.filter((item) => item.id !== taskId)]
            : prev.columns.inProgress
        const nextDone =
          updatedItem.status === "done"
            ? [updatedItem, ...prev.columns.done.filter((item) => item.id !== taskId)]
            : prev.columns.done
        const nextHumanInbox = prev.inbox.humanSignoffItems.filter((item) => item.id !== taskId)
        const nextActiveClaimed = nextInProgress.filter((item) => Boolean(item.claimedBy))
        const nextPendingReview = nextReview.filter((item) => item.status === "review_pending").length
        return {
          ...prev,
          inbox: {
            ...prev.inbox,
            humanSignoffItems: nextHumanInbox,
            totalCount: nextHumanInbox.length + prev.inbox.memoryDrafts.length + prev.inbox.bridgeHolds.length,
          },
          terminals: {
            ...prev.terminals,
            gemini: { readyCount: nextReady.length },
            antigravity: {
              activeCount: nextActiveClaimed.length,
              latestClaimedAt:
                nextActiveClaimed
                  .map((item) => item.claimedAt ?? item.updatedAt)
                  .sort((a, b) => b.localeCompare(a))[0] ?? null,
            },
            codex: {
              ...prev.terminals.codex,
              pendingCount: nextPendingReview,
            },
          },
          columns: {
            ready: nextReady,
            inProgress: nextInProgress,
            reviewAndSignoff: nextReview,
            done: nextDone,
          },
          allTasks: prev.allTasks.map((t) =>
            t.id === taskId ? { ...t, status: updatedItem.status, claimedBy: updatedItem.claimedBy } : t,
          ),
        }
      })
      setSignoffFeedback({
        taskId,
        type: "ok",
        message:
          action === "approve_done"
            ? `已人工终审通过，工单 ${taskId} 已结案（Done）。`
            : `已人工打回重做，工单 ${taskId} 已回流至 ${updatedItem.status}。`,
      })
    } catch (error) {
      setSignoffFeedback({
        taskId,
        type: "error",
        message: error instanceof Error ? error.message : "网络错误",
      })
    } finally {
      setSignoffBusyTaskId(null)
    }
  }

  async function handleHumanSignoff(taskId: string, action: "approve_done" | "return_in_progress") {
    // /api/collab/signoff 使用独立的 DCOS_HUMAN_SIGNOFF_TOKEN，不依赖通用 DCOS_WRITE_TOKEN 登录态。
    await sendHumanSignoff(taskId, action)
  }

  async function handleResolveHold(holdId: string, action: "approve" | "reject") {
    setHoldBusyId(holdId)
    setHoldFeedback(null)
    try {
      let patchedArgs: Record<string, unknown> | undefined
      const rawPatch = (holdPatchedArgs[holdId] ?? "").trim()
      if (action === "approve" && rawPatch) {
        try {
          const parsed = JSON.parse(rawPatch) as unknown
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            setHoldFeedback({ holdId, type: "error", message: "改参内容必须是合法 JSON 对象。" })
            return
          }
          patchedArgs = parsed as Record<string, unknown>
        } catch {
          setHoldFeedback({ holdId, type: "error", message: "改参 JSON 解析失败，请检查格式。" })
          return
        }
      }

      const headers: Record<string, string> = { "content-type": "application/json" }
      if (humanSignoffToken.trim()) {
        headers["x-dcos-human-signoff-token"] = humanSignoffToken.trim()
      }
      const response = await fetch("/api/collab/bridge-holds", {
        method: "POST",
        headers,
        body: JSON.stringify({
          holdId,
          action,
          ...(patchedArgs ? { patchedArgs } : {}),
          ...(holdNotes[holdId]?.trim() ? { note: holdNotes[holdId].trim() } : {}),
        }),
      })
      const json = (await response.json()) as { ok?: boolean; error?: string; code?: string }
      if (!response.ok || !json.ok) {
        setHoldFeedback({
          holdId,
          type: "error",
          message: `${json.code ? `[${json.code}] ` : ""}${json.error ?? `处理失败（HTTP ${response.status}）`}`,
        })
        return
      }

      setSnapshot((prev) => {
        const nextHolds = prev.inbox.bridgeHolds.filter((h) => h.holdId !== holdId)
        return {
          ...prev,
          inbox: {
            ...prev.inbox,
            bridgeHolds: nextHolds,
            totalCount: prev.inbox.humanSignoffItems.length + prev.inbox.memoryDrafts.length + nextHolds.length,
          },
        }
      })
      setHoldFeedback({
        holdId,
        type: "ok",
        message: action === "approve" ? `Hold ${holdId} 已放行执行。` : `Hold ${holdId} 已拒绝。`,
      })
      if (action === "approve") {
        router.refresh()
      }
    } catch (error) {
      setHoldFeedback({
        holdId,
        type: "error",
        message: error instanceof Error ? error.message : "网络错误",
      })
    } finally {
      setHoldBusyId(null)
    }
  }

  async function sendDryRun() {
    if (!dryRunTaskId) return
    setDryRunLoading(true)
    setDryRunResponse(null)
    try {
      const response = await fetch("/api/collab/dry-run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId: dryRunTaskId,
          base: dryRunBaseRef.trim() || "master",
          timeoutMs: 90_000,
        }),
      })
      const json = (await response.json()) as DryRunResponse
      if (response.status === 401) {
        setPendingOperatorAction({ type: "dry-run" })
        setOperatorAuthPrompt(true)
        setOperatorAuthError("操作员登录已失效，请输入口令后继续刚才的演练。")
      }
      if (!response.ok && !json.error) {
        setDryRunResponse({
          ok: false,
          error:
            response.status === 401
              ? "操作员登录失效，请在本页输入口令后继续演练。"
              : `请求失败（HTTP ${response.status}）`,
        })
      } else {
        setDryRunResponse(json)
      }
    } catch (error) {
      setDryRunResponse({
        ok: false,
        error: error instanceof Error ? error.message : "请求异常",
      })
    } finally {
      setDryRunLoading(false)
    }
  }

  async function handleRunDryRun() {
    if (!operatorSession) {
      setPendingOperatorAction({ type: "dry-run" })
      setOperatorAuthError(null)
      setOperatorAuthPrompt(true)
      return
    }
    await sendDryRun()
  }

  async function handleOperatorAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (operatorAuthBusy || !operatorToken) return
    setOperatorAuthBusy(true)
    setOperatorAuthError(null)
    try {
      const response = await fetch("/api/remote-auth", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: operatorToken }),
      })
      if (!response.ok) {
        setOperatorAuthError("登录失败，请核对操作员口令。")
        return
      }
      const verification = await fetch("/api/remote-auth", {
        credentials: "same-origin",
        cache: "no-store",
      })
      const session = (await verification.json()) as { authenticated?: boolean }
      if (!verification.ok || session.authenticated !== true) {
        setOperatorAuthError("口令已提交，但浏览器登录会话未确认；请检查当前网址与 Cookie 设置。")
        return
      }

      setOperatorSession(true)
      setOperatorToken("")
      setOperatorAuthPrompt(false)
      const action = pendingOperatorAction
      setPendingOperatorAction(null)
      if (action?.type === "dry-run") await sendDryRun()
      if (action?.type === "diff") await loadReadOnlyDiff(action.baseRef)
      if (action?.type === "signoff") await sendHumanSignoff(action.taskId, action.action)
    } catch {
      setOperatorAuthError("登录请求未完成，请检查服务连接后重试。")
    } finally {
      setOperatorToken("")
      setOperatorAuthBusy(false)
    }
  }

  const visibleDoneItems = snapshot.columns.done.slice(0, doneVisibleCount)

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-10"
          onClick={() => setAgentHubOpen(true)}
        >
          <Plug aria-hidden="true" className="mr-1.5 size-4" />
          智能体接入 ({snapshot.agents.length})
        </Button>
        <Button
          type="button"
          className="min-h-10"
          onClick={() => setCreateTicketOpen(true)}
        >
          <Plus aria-hidden="true" className="mr-1.5 size-4" />
          新建工单
        </Button>
        <Button asChild variant="ghost" className="min-h-10 text-xs">
          <Link href="/human-intent">结构化需求向导</Link>
        </Button>
      </div>

      {toastMessage && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-50 rounded-md border border-emerald-300 bg-emerald-950 px-4 py-2.5 text-xs font-medium text-emerald-50 shadow-lg"
        >
          {toastMessage}
        </div>
      )}

      <AgentHubDrawer
        open={agentHubOpen}
        agents={snapshot.agents}
        codexAvailable={snapshot.codexEngine.available}
        onClose={() => setAgentHubOpen(false)}
        onAgentsChange={(agents) => setSnapshot((prev) => ({ ...prev, agents }))}
        onRequireOperatorAuth={(msg) => {
          setOperatorAuthError(msg)
          setOperatorAuthPrompt(true)
        }}
        onToast={showToast}
      />

      <CreateTicketModal
        open={createTicketOpen}
        agents={snapshot.agents}
        onClose={() => setCreateTicketOpen(false)}
        onCreated={handleTicketCreated}
        onRequireOperatorAuth={(msg) => {
          setOperatorAuthError(msg)
          setOperatorAuthPrompt(true)
        }}
      />

      {operatorAuthPrompt && (
        <Card className="border-amber-300 bg-amber-50/60">
          <CardContent className="flex flex-col gap-3 pt-4 sm:flex-row sm:items-end">
            <form className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-end" onSubmit={handleOperatorAuth}>
              <div className="min-w-0 flex-1">
                <label htmlFor="collab-operator-token" className="mb-1 block text-sm font-medium">
                  操作员口令
                </label>
                <Input
                  id="collab-operator-token"
                  name="token"
                  type="password"
                  autoComplete="current-password"
                  value={operatorToken}
                  onChange={(event) => setOperatorToken(event.target.value)}
                  disabled={operatorAuthBusy}
                  required
                />
              </div>
              <Button type="submit" disabled={operatorAuthBusy || !operatorToken} className="min-h-11">
                {operatorAuthBusy ? "正在登录并继续…" : "登录并继续"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={operatorAuthBusy}
                onClick={() => {
                  setOperatorAuthPrompt(false)
                  setOperatorToken("")
                  setPendingOperatorAction(null)
                  setOperatorAuthError(null)
                }}
              >
                取消
              </Button>
            </form>
            {operatorAuthError && <p className="text-sm text-red-700" role="alert">{operatorAuthError}</p>}
          </CardContent>
        </Card>
      )}

      {/* 1. 待我拍板（Inbox）置顶提醒条 */}
      <Card
        className={
          snapshot.inbox.totalCount > 0
            ? "border-amber-300 bg-amber-50/60"
            : "border-emerald-200 bg-emerald-50/40"
        }
      >
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div
                className={`flex size-9 items-center justify-center rounded-md ${
                  snapshot.inbox.totalCount > 0 ? "bg-amber-600 text-white" : "bg-emerald-600 text-white"
                }`}
              >
                <BellRing className="size-4" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle className="text-base">待我拍板（Inbox）</CardTitle>
                  <Badge
                    variant="outline"
                    className={
                      snapshot.inbox.totalCount > 0
                        ? "border-amber-400 bg-amber-100 text-amber-900"
                        : "border-emerald-300 bg-emerald-100 text-emerald-800"
                    }
                  >
                    {snapshot.inbox.totalCount} 项待处理
                  </Badge>
                  <Badge variant="outline">待终审工单 {snapshot.inbox.humanSignoffItems.length}</Badge>
                  <Badge variant="outline">Bridge Hold 挂起 {snapshot.inbox.bridgeHolds.length}</Badge>
                  <Badge variant="outline">memory/inbox 草稿 {snapshot.inbox.memoryDrafts.length}</Badge>
                </div>
                <CardDescription className="mt-0.5">
                  聚合待人类确认的终审工单（requiresHumanConfirmation=true）、Bridge Hold 写操作挂起队列与待归档记忆草稿；页面严格只读，绝不自动结案或修改 memory/approved/。
                </CardDescription>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {!operatorSession && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setPendingOperatorAction(null)
                    setOperatorAuthError(null)
                    setOperatorAuthPrompt(true)
                  }}
                >
                  <UserCheck className="mr-1 size-3.5" />
                  操作员登录
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setInboxOpen((prev) => !prev)}
              >
                {inboxOpen ? (
                  <>
                    <ChevronDown className="mr-1 size-4" />
                    收起明细
                  </>
                ) : (
                  <>
                    <ChevronRight className="mr-1 size-4" />
                    展开明细
                  </>
                )}
              </Button>
            </div>
          </div>
        </CardHeader>

        {inboxOpen && (
          <CardContent className="grid gap-4 border-t pt-4 md:grid-cols-2">
            {/* 待终审工单快捷定位 */}
            <div className="space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                待人工终审工单（{snapshot.inbox.humanSignoffItems.length}）
              </div>
              {snapshot.inbox.humanSignoffItems.length === 0 ? (
                <p className="rounded-md border bg-background/80 p-3 text-xs text-muted-foreground">
                  当前没有等待人工拍板的终审工单。
                </p>
              ) : (
                <div className="space-y-2">
                  {snapshot.inbox.humanSignoffItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => jumpToTask(item.id)}
                      className="flex w-full items-center justify-between gap-2 rounded-md border bg-background p-2.5 text-left text-xs transition hover:border-amber-400 hover:bg-amber-50/40"
                    >
                      <div className="min-w-0">
                        <div className="font-mono text-[11px] text-muted-foreground">{item.id}</div>
                        <div className="truncate font-medium text-foreground">{item.title}</div>
                      </div>
                      <Badge variant={item.lastReview?.verdict === "PASS" ? "secondary" : "outline"}>
                        {item.lastReview?.verdict ?? item.status}
                      </Badge>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* memory/inbox/ 草稿列表 */}
            <div className="space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                memory/inbox/ 待审记忆草稿（{snapshot.inbox.memoryDrafts.length}）
              </div>
              {snapshot.inbox.memoryDrafts.length === 0 ? (
                <p className="rounded-md border bg-background/80 p-3 text-xs text-muted-foreground">
                  memory/inbox/ 当前为空（所有记忆草稿仅由 Agent 写入 inbox，经人类审定后手动归入 approved）。
                </p>
              ) : (
                <div className="space-y-2">
                  {snapshot.inbox.memoryDrafts.map((draft) => (
                    <div key={draft.fileName} className="rounded-md border bg-background p-2.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 font-medium text-foreground">
                          <FileText className="size-3.5 text-muted-foreground" />
                          {draft.title}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">{draft.fileName}</span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-muted-foreground">{draft.preview}</p>
                      <div className="mt-1.5 flex flex-wrap gap-2 text-[11px] text-muted-foreground">
                        {draft.source && <span>来源：{draft.source}</span>}
                        {draft.suggestedApprovedFile && <span>建议归入：{draft.suggestedApprovedFile}</span>}
                        {draft.authorId && <span>写入者：{draft.authorId}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Bridge Hold 写操作挂起队列 */}
            <div className="space-y-2 md:col-span-2 border-t pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  dcos-bridge 写操作 Hold 挂起队列（{snapshot.inbox.bridgeHolds.length}）
                </div>
                <Input
                  type="password"
                  value={humanSignoffToken}
                  onChange={(e) => setHumanSignoffToken(e.target.value)}
                  placeholder="专用人类终审口令（DCOS_HUMAN_SIGNOFF_TOKEN，用于 Hold 放行/拒绝）"
                  className="h-8 max-w-sm text-xs"
                />
              </div>
              {holdFeedback && (
                <p
                  role={holdFeedback.type === "ok" ? "status" : "alert"}
                  className={`text-xs ${holdFeedback.type === "ok" ? "text-emerald-700" : "text-red-700"}`}
                >
                  {holdFeedback.message}
                </p>
              )}
              {snapshot.inbox.bridgeHolds.length === 0 ? (
                <p className="rounded-md border bg-background/80 p-3 text-xs text-muted-foreground">
                  当前没有挂起等待人类确认的 Bridge 写操作（覆写草稿、高危状态变更或配置策略挂起的调用会进入此处）。
                </p>
              ) : (
                <div className="grid gap-3 lg:grid-cols-2">
                  {snapshot.inbox.bridgeHolds.map((hold) => (
                    <div key={hold.holdId} className="space-y-2 rounded-md border border-amber-300 bg-background p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-foreground">{hold.holdId}</span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">{hold.toolName}</Badge>
                          <Badge variant="secondary">{hold.actor.role}/{hold.actor.actorId}</Badge>
                        </div>
                      </div>
                      <p className="text-muted-foreground">{hold.reason}</p>
                      <div className="text-[11px] text-muted-foreground font-mono">
                        目标：{hold.resourceTarget} · 锚定哈希：{hold.expectedResourceHash ? `${hold.expectedResourceHash.slice(0, 12)}…` : "NEW"}
                      </div>
                      <pre className="max-h-32 overflow-auto rounded bg-muted/60 p-2 font-mono text-[11px] text-foreground">
                        {JSON.stringify(hold.args, null, 2)}
                      </pre>
                      <textarea
                        rows={2}
                        value={holdPatchedArgs[hold.holdId] ?? ""}
                        onChange={(e) => setHoldPatchedArgs((prev) => ({ ...prev, [hold.holdId]: e.target.value }))}
                        placeholder='可选改参 JSON（如 {"summary":"补充说明"}；放行前会重新执行全部安全校验与哈希漂移校验）'
                        className="w-full rounded-md border bg-background p-2 font-mono text-[11px]"
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          value={holdNotes[hold.holdId] ?? ""}
                          onChange={(e) => setHoldNotes((prev) => ({ ...prev, [hold.holdId]: e.target.value }))}
                          placeholder="可选：处理批注"
                          className="h-8 flex-1 text-xs"
                        />
                        <Button
                          type="button"
                          size="sm"
                          disabled={holdBusyId === hold.holdId}
                          onClick={() => handleResolveHold(hold.holdId, "approve")}
                          className="bg-emerald-700 text-xs text-white hover:bg-emerald-800"
                        >
                          {holdBusyId === hold.holdId ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <CheckCircle2 className="mr-1 size-3.5" />}
                          放行执行
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={holdBusyId === hold.holdId}
                          onClick={() => handleResolveHold(hold.holdId, "reject")}
                          className="border-red-200 text-xs text-red-700 hover:bg-red-50"
                        >
                          <XCircle className="mr-1 size-3.5" />
                          拒绝
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </CardContent>
        )}
      </Card>

      {/* 2. 四端协同状态条 */}
      <section aria-label="四端协同状态条" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* 主控参谋 · Gemini */}
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm font-semibold">主控参谋 · Gemini</CardTitle>
              <Badge variant="secondary" className="shrink-0 whitespace-nowrap">派发中枢</Badge>
            </div>
            <CardDescription className="text-xs">过滤 blockedBy 后的可派发工单</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-bold">{snapshot.terminals.gemini.readyCount}</span>
              <span className="text-xs text-muted-foreground">
                条待派发（阻塞 {snapshot.blockedCount} 条）
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              可在下方「待派发 / 执行中」卡片一键复制带 CAS 哈希的标准派发指令。
            </p>
          </CardContent>
        </Card>

        {/* 代码执行 · Antigravity */}
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm font-semibold">代码执行 · Antigravity</CardTitle>
              <Badge variant="outline" className="shrink-0 whitespace-nowrap">MCP 执行端</Badge>
            </div>
            <CardDescription className="text-xs">已记录 claimedBy 的在办工单</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-bold">{snapshot.terminals.antigravity.activeCount}</span>
              <span className="text-xs text-muted-foreground">条在办执行中</span>
            </div>
            <p className="truncate text-xs text-muted-foreground">
              最近领取：{snapshot.terminals.antigravity.latestClaimedAt ?? "暂无在办领单"}
            </p>
          </CardContent>
        </Card>

        {/* 独立审校 · Codex CLI */}
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm font-semibold">独立审校 · Codex CLI</CardTitle>
              <Badge
                className={`shrink-0 whitespace-nowrap ${
                  snapshot.terminals.codex.engine.available
                    ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                    : "border-red-300 bg-red-50 text-red-700"
                }`}
                variant="outline"
              >
                {snapshot.terminals.codex.engine.available ? "引擎就绪" : "未检测到"}
              </Badge>
            </div>
            <CardDescription className="text-xs">只读审校沙箱与结构化结论</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-bold">{snapshot.terminals.codex.pendingCount}</span>
              <span className="text-xs text-muted-foreground">
                待审校 · 已出结论 {snapshot.terminals.codex.reviewedCount} 条
              </span>
            </div>
            <p className="truncate font-mono text-[11px] text-muted-foreground" title={snapshot.terminals.codex.engine.resolvedPath ?? ""}>
              {snapshot.terminals.codex.engine.available
                ? `${snapshot.terminals.codex.engine.source}: ${snapshot.terminals.codex.engine.resolvedPath}`
                : "未在 PATH 或本地沙箱路径检测到 codex"}
            </p>
          </CardContent>
        </Card>

        {/* 巡检运维 · Hermes */}
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm font-semibold">巡检运维 · Hermes</CardTitle>
              <Badge
                variant="outline"
                className={`shrink-0 whitespace-nowrap ${
                  snapshot.terminals.hermes.inboxCount > 0
                    ? "border-amber-400 bg-amber-50 text-amber-800"
                    : "border-emerald-300 bg-emerald-50 text-emerald-800"
                }`}
              >
                {snapshot.terminals.hermes.inboxCount > 0 ? "有待审草稿" : "巡检清空"}
              </Badge>
            </div>
            <CardDescription className="text-xs">memory/inbox/ 隔离区监控</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-bold">{snapshot.terminals.hermes.inboxCount}</span>
              <span className="text-xs text-muted-foreground">份待审记忆草稿</span>
            </div>
            <p className="text-xs text-muted-foreground">
              memory/approved/ 严格只读，仅由人工审定归档。
            </p>
          </CardContent>
        </Card>
      </section>

      {/* 3. 中间：四列治理流转看板 */}
      <section aria-label="四列治理流转看板" className="grid gap-4 lg:grid-cols-2 xl:grid-cols-4">
        {/* 列 1: 待派发 (Ready) */}
        <div className="flex flex-col gap-3 rounded-lg border bg-card/60 p-3">
          <div className="flex items-center justify-between border-b pb-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold">待派发</span>
              <span className="text-xs text-muted-foreground">Ready</span>
            </div>
            <Badge variant="secondary">{snapshot.columns.ready.length}</Badge>
          </div>
          {snapshot.columns.ready.length === 0 ? (
            <p className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
              当前没有未被阻塞的待派发工单。
            </p>
          ) : (
            snapshot.columns.ready.map((item) => (
              <Card key={item.id} id={`collab-task-${item.id}`} className="shadow-none">
                <CardHeader className="p-3 pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-muted-foreground">{item.id}</span>
                    <Badge variant="outline">{item.projectId}</Badge>
                  </div>
                  <CardTitle className="text-sm leading-snug">{item.title}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-2.5 p-3 pt-0">
                  <p className="line-clamp-3 text-xs leading-relaxed text-muted-foreground">{item.body}</p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="w-full text-xs"
                    onClick={() => handleCopyDispatchPack(item)}
                  >
                    {copiedTaskId === item.id ? (
                      <>
                        <Check className="mr-1.5 size-3.5 text-emerald-600" />
                        已复制派发指令
                      </>
                    ) : (
                      <>
                        <ClipboardCopy className="mr-1.5 size-3.5" />
                        复制派发指令
                      </>
                    )}
                  </Button>
                </CardContent>
              </Card>
            ))
          )}
        </div>

        {/* 列 2: 执行中 (In Progress) */}
        <div className="flex flex-col gap-3 rounded-lg border bg-card/60 p-3">
          <div className="flex items-center justify-between border-b pb-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold">执行中</span>
              <span className="text-xs text-muted-foreground">In Progress</span>
            </div>
            <Badge variant="secondary">{snapshot.columns.inProgress.length}</Badge>
          </div>
          {snapshot.columns.inProgress.length === 0 ? (
            <p className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
              当前没有正在执行中的工单。
            </p>
          ) : (
            snapshot.columns.inProgress.map((item) => (
              <Card key={item.id} id={`collab-task-${item.id}`} className="shadow-none">
                <CardHeader className="p-3 pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-muted-foreground">{item.id}</span>
                    <Badge variant="outline">
                      <Bot className="mr-1 size-3" />
                      {item.claimedBy ?? item.toOfficialId}
                    </Badge>
                  </div>
                  <CardTitle className="text-sm leading-snug">{item.title}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-2 p-3 pt-0 text-xs">
                  {item.claimedAt && (
                    <div className="text-[11px] text-muted-foreground">领取时间：{item.claimedAt}</div>
                  )}
                  <div className="rounded-md bg-muted/50 p-2 text-muted-foreground">
                    <div className="mb-1 text-[11px] font-medium text-foreground">验收标准</div>
                    <p className="line-clamp-4 leading-relaxed">{item.body}</p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="w-full text-xs"
                    onClick={() => handleCopyDispatchPack(item)}
                  >
                    {copiedTaskId === item.id ? (
                      <>
                        <Check className="mr-1.5 size-3.5 text-emerald-600" />
                        已复制派发指令
                      </>
                    ) : (
                      <>
                        <ClipboardCopy className="mr-1.5 size-3.5" />
                        复制派发指令
                      </>
                    )}
                  </Button>
                </CardContent>
              </Card>
            ))
          )}
        </div>

        {/* 列 3: 独立审校 / 人类终审 (重点高亮区) */}
        <div className="flex flex-col gap-3 rounded-lg border-2 border-amber-300 bg-amber-50/30 p-3">
          <div className="flex items-center justify-between border-b border-amber-200 pb-2">
            <div className="flex items-center gap-2">
              <ShieldCheck className="size-4 text-amber-700" />
              <span className="text-sm font-semibold text-amber-950">独立审校 / 人类终审</span>
            </div>
            <Badge className="bg-amber-600 text-white">{snapshot.columns.reviewAndSignoff.length}</Badge>
          </div>
          {snapshot.columns.reviewAndSignoff.length === 0 ? (
            <p className="rounded-md border border-dashed border-amber-300 bg-white/70 p-4 text-center text-xs text-muted-foreground">
              当前没有待审校或待人类终审的工单。可使用下方「本地只读演练面板」试跑 Codex 审校。
            </p>
          ) : (
            snapshot.columns.reviewAndSignoff.map((item) => {
              const review = item.lastReview
              const isHighlighted = highlightedTaskId === item.id
              const diffOpen = Boolean(openDiffTaskIds[item.id])
              const hasApprovedBoardComment = (item.comments ?? []).some(
                (comment) => comment.type === "审核" && comment.verdict === "通过",
              )
              const canApprove =
                (review?.verdict === "PASS" && review.requiresHumanConfirmation) ||
                (item.status === "needs_human" && hasApprovedBoardComment)

              return (
                <Card
                  key={item.id}
                  id={`collab-task-${item.id}`}
                  className={`border-amber-200 bg-white shadow-sm transition ${
                    isHighlighted ? "ring-2 ring-amber-500" : ""
                  }`}
                >
                  <CardHeader className="p-3 pb-2">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="font-mono text-[11px] text-muted-foreground">{item.id}</span>
                      <div className="flex items-center gap-1.5">
                        <Badge variant="outline">{item.status}</Badge>
                        {review && (
                          <Badge
                            variant="outline"
                            className={
                              review.verdict === "PASS"
                                ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                                : "border-red-300 bg-red-50 text-red-700"
                            }
                          >
                            {review.verdict === "PASS" ? (
                              <CheckCircle2 className="mr-1 size-3" />
                            ) : (
                              <XCircle className="mr-1 size-3" />
                            )}
                            {review.verdict}
                          </Badge>
                        )}
                      </div>
                    </div>
                    <CardTitle className="text-sm leading-snug">{item.title}</CardTitle>
                  </CardHeader>

                  <CardContent className="space-y-3 p-3 pt-0 text-xs">
                    {/* Codex 结构化审查结论 */}
                    {review ? (
                      <div className="space-y-2 rounded-md border bg-muted/30 p-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
                          <span>审查官：{review.reviewerId}</span>
                          <span>{review.reviewedAt}</span>
                        </div>
                        {review.reasonCodes.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {review.reasonCodes.map((code) => (
                              <Badge key={code} variant="outline" className="border-red-200 bg-red-50 text-[11px] text-red-700">
                                {code} · {REASON_LABEL_MAP.get(code) ?? code}
                              </Badge>
                            ))}
                          </div>
                        )}
                        {review.findings.length > 0 ? (
                          <ul className="space-y-1.5">
                            {review.findings.map((finding, idx) => (
                              <li key={`${finding.file}-${idx}`} className="rounded border bg-background p-2">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge
                                    variant="outline"
                                    className={`text-[10px] uppercase ${SEVERITY_BADGE_CLASS[finding.severity] ?? ""}`}
                                  >
                                    {finding.severity}
                                  </Badge>
                                  <span className="font-mono text-[11px] font-medium text-foreground">
                                    {finding.file}
                                    {finding.line ? `:${finding.line}` : ""}
                                  </span>
                                </div>
                                <p className="mt-1 leading-relaxed text-muted-foreground">{finding.issue}</p>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-emerald-700">无阻断性问题（findings 为空）。</p>
                        )}
                      </div>
                    ) : (
                      <div className="rounded-md border border-dashed p-2 text-muted-foreground">
                        尚未写入结构化 Codex 审查结论（可先运行御史台只读审查）。
                      </div>
                    )}

                    {/* 内联只读 git diff 预览 */}
                    <div className="space-y-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="w-full justify-between text-xs"
                        onClick={() => toggleInlineDiff(item.id)}
                      >
                        <span className="flex items-center gap-1.5">
                          <FolderGit2 className="size-3.5" />
                          内联只读 git diff 预览
                        </span>
                        {diffOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      </Button>

                      {diffOpen && (
                        <div className="space-y-2 rounded-md border bg-slate-950 p-2.5 text-[11px] text-slate-100">
                          {diffLoading && (
                            <div className="flex items-center gap-2 text-slate-300">
                              <Loader2 className="size-3.5 animate-spin" />
                              正在读取只读 git diff...
                            </div>
                          )}
                          {diffError && <div className="text-red-300">{diffError}</div>}
                          {diffData && !diffLoading && (
                            <>
                              <div className="flex items-center justify-between text-slate-400">
                                <span>基线：{diffData.baseRef}</span>
                                <span>变更文件：{diffData.totalFilesCount}</span>
                              </div>
                              {diffData.stat && (
                                <pre className="overflow-x-auto rounded bg-slate-900 p-2 font-mono text-[10px] leading-relaxed text-slate-200">
                                  {diffData.stat}
                                </pre>
                              )}
                              {diffData.empty ? (
                                <div className="text-slate-400">当前工作区相对 {diffData.baseRef} 无代码 diff。</div>
                              ) : (
                                <div className="space-y-1.5">
                                  {diffData.files.map((file) => {
                                    const fileKey = `${item.id}:${file.path}`
                                    const expanded = Boolean(expandedDiffFiles[fileKey])
                                    return (
                                      <div key={file.path} className="rounded border border-slate-800 bg-slate-900">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setExpandedDiffFiles((prev) => ({ ...prev, [fileKey]: !expanded }))
                                          }
                                          className="flex w-full items-center justify-between px-2 py-1.5 text-left font-mono text-[11px] text-slate-200 hover:bg-slate-800"
                                        >
                                          <span className="flex items-center gap-1.5 truncate">
                                            <FileCode2 className="size-3 shrink-0 text-sky-400" />
                                            <span className="truncate">{file.path}</span>
                                          </span>
                                          <span className="shrink-0 text-[10px] text-slate-400">
                                            {file.lineCount} 行{file.truncated ? "（已截断）" : ""}
                                          </span>
                                        </button>
                                        {expanded && (
                                          <pre className="max-h-64 overflow-auto border-t border-slate-800 p-2 font-mono text-[10px] leading-relaxed text-slate-200">
                                            {file.patch}
                                          </pre>
                                        )}
                                      </div>
                                    )
                                  })}
                                  {diffData.truncatedFilesCount > 0 && (
                                    <div className="text-[10px] text-amber-300">
                                      另有 {diffData.truncatedFilesCount} 个文件已按只读安全上限省略。
                                    </div>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    {/* 人工终审操作区 */}
                    <div className="space-y-2 border-t pt-2.5">
                      <Input
                        type="password"
                        value={humanSignoffToken}
                        onChange={(e) => setHumanSignoffToken(e.target.value)}
                        placeholder="专用人类终审口令（DCOS_HUMAN_SIGNOFF_TOKEN，不落盘）"
                        className="h-8 text-xs"
                      />
                      <Input
                        value={signoffNotes[item.id] ?? ""}
                        onChange={(e) => setSignoffNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                        placeholder="可选：填写人工终审批注或打回说明"
                        className="h-8 text-xs"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <Button
                          type="button"
                          size="sm"
                          disabled={!canApprove || signoffBusyTaskId === item.id}
                          onClick={() => handleHumanSignoff(item.id, "approve_done")}
                          className="bg-emerald-700 text-xs text-white hover:bg-emerald-800"
                        >
                          {signoffBusyTaskId === item.id ? (
                            <Loader2 className="mr-1 size-3.5 animate-spin" />
                          ) : (
                            <CheckCircle2 className="mr-1 size-3.5" />
                          )}
                          终审通过 → Done
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={signoffBusyTaskId === item.id}
                          onClick={() => handleHumanSignoff(item.id, "return_in_progress")}
                          className="border-red-200 text-xs text-red-700 hover:bg-red-50"
                        >
                          <RotateCcw className="mr-1 size-3.5" />
                          打回重做
                        </Button>
                      </div>
                      {!canApprove && (
                        <p className="text-[11px] text-muted-foreground">
                          需先通过御史台只读审查（PASS / needs_human）后方可启用「终审通过 → Done」。
                        </p>
                      )}
                      {signoffFeedback && signoffFeedback.taskId === item.id && (
                        <p
                          className={`text-[11px] ${
                            signoffFeedback.type === "ok" ? "text-emerald-700" : "text-red-600"
                          }`}
                        >
                          {signoffFeedback.message}
                        </p>
                      )}
                    </div>
                  </CardContent>
                </Card>
              )
            })
          )}
        </div>

        {/* 列 4: 已结案 (Done) - 默认折叠/分页 */}
        <div className="flex flex-col gap-3 rounded-lg border bg-card/60 p-3">
          <div className="flex items-center justify-between border-b pb-2">
            <button
              type="button"
              onClick={() => setDoneExpanded((prev) => !prev)}
              className="flex items-center gap-1.5 text-left"
            >
              {doneExpanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
              <span className="text-sm font-semibold">已结案</span>
              <span className="text-xs text-muted-foreground">Done</span>
            </button>
            <Badge variant="secondary">{snapshot.columns.done.length}</Badge>
          </div>

          {!doneExpanded ? (
            <div className="space-y-2 rounded-md border border-dashed p-3 text-xs text-muted-foreground">
              <p>已默认折叠 {snapshot.columns.done.length} 条历史结案工单，保持看板聚焦当前在办与待拍板事项。</p>
              <Button type="button" size="sm" variant="outline" className="w-full text-xs" onClick={() => setDoneExpanded(true)}>
                展开最近 {Math.min(doneVisibleCount, snapshot.columns.done.length)} 条结案记录
              </Button>
            </div>
          ) : (
            <div className="space-y-2">
              {visibleDoneItems.map((item) => {
                const lastReviewComment = [...(item.comments ?? [])].reverse().find((c) => c.type === "审核")
                return (
                  <Card key={item.id} id={`collab-task-${item.id}`} className="shadow-none">
                    <CardHeader className="p-3 pb-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] text-muted-foreground">{item.id}</span>
                        <Badge variant="secondary">done</Badge>
                      </div>
                      <CardTitle className="text-xs font-medium leading-snug">{item.title}</CardTitle>
                    </CardHeader>
                    <CardContent className="p-3 pt-0 text-[11px] text-muted-foreground">
                      <div>更新：{item.updatedAt}</div>
                      {lastReviewComment && (
                        <div className="mt-1 truncate">
                          最近审核：{lastReviewComment.role}（{lastReviewComment.verdict ?? "已审"}）
                        </div>
                      )}
                    </CardContent>
                  </Card>
                )
              })}
              {doneVisibleCount < snapshot.columns.done.length && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full text-xs"
                  onClick={() => setDoneVisibleCount((c) => c + 10)}
                >
                  加载更多（已显示 {visibleDoneItems.length} / {snapshot.columns.done.length}）
                </Button>
              )}
            </div>
          )}
        </div>
      </section>

      {/* 4. 底部：本地只读演练与巡检面板 */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Terminal className="size-4 text-primary" />
              <CardTitle className="text-base">本地只读演练与巡检面板（Codex --dry-run）</CardTitle>
            </div>
            <Badge variant="outline" className="shrink-0 whitespace-nowrap border-emerald-300 bg-emerald-50 text-emerald-800">
              强制只读 · 零看板污染
            </Badge>
          </div>
          <CardDescription>
            选择任意工单，通过受控后端 API 触发一次只读 <code className="font-mono text-xs">run-codex-review --dry-run</code>（带超时保护），实时查看结构化 JSON 审查明细，绝不写入 <code className="font-mono text-xs">court_board.json</code>。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 md:grid-cols-[1fr_180px_auto]">
            <select
              aria-label="选择演练工单"
              value={dryRunTaskId}
              onChange={(e) => setDryRunTaskId(e.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 text-sm"
            >
              {snapshot.allTasks.map((task) => (
                <option key={task.id} value={task.id}>
                  [{task.status}] {task.id} — {task.title}
                </option>
              ))}
            </select>
            <Input
              aria-label="git diff 基线分支"
              value={dryRunBaseRef}
              onChange={(e) => setDryRunBaseRef(e.target.value)}
              placeholder="base (默认 master)"
              className="h-9 text-sm"
            />
            <Button
              type="button"
              disabled={!dryRunTaskId || dryRunLoading}
              onClick={handleRunDryRun}
              className="h-9"
            >
              {dryRunLoading ? (
                <>
                  <Loader2 className="mr-1.5 size-4 animate-spin" />
                  只读审查运行中...
                </>
              ) : (
                <>
                  <Play className="mr-1.5 size-4" />
                  运行只读 Dry-Run
                </>
              )}
            </Button>
          </div>

          {dryRunResponse && (
            <div className="space-y-3 rounded-md border bg-muted/30 p-4 text-xs">
              {!dryRunResponse.ok ? (
                <div className="flex items-start gap-2 text-red-700">
                  <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                  <div>
                    <div className="font-semibold">
                      演练未通过{dryRunResponse.code ? `（${dryRunResponse.code}）` : ""}
                    </div>
                    <p className="mt-0.5">{dryRunResponse.error}</p>
                  </div>
                </div>
              ) : dryRunResponse.result ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant="outline"
                        className={
                          dryRunResponse.result.review.verdict === "PASS"
                            ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                            : "border-red-300 bg-red-50 text-red-700"
                        }
                      >
                        verdict: {dryRunResponse.result.review.verdict}
                      </Badge>
                      <Badge variant="secondary">dryRun: true</Badge>
                      <span className="font-mono text-muted-foreground">{dryRunResponse.result.taskId}</span>
                      {typeof dryRunResponse.elapsedMs === "number" && (
                        <span className="text-muted-foreground">耗时 {(dryRunResponse.elapsedMs / 1000).toFixed(1)}s</span>
                      )}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={() => setShowRawDryRunJson((prev) => !prev)}
                    >
                      {showRawDryRunJson ? "隐藏原始 JSON" : "查看原始 JSON"}
                    </Button>
                  </div>

                  {dryRunResponse.result.review.reasonCodes.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {dryRunResponse.result.review.reasonCodes.map((code) => (
                        <Badge key={code} variant="outline" className="border-red-200 bg-red-50 text-red-700">
                          {code} · {REASON_LABEL_MAP.get(code) ?? code}
                        </Badge>
                      ))}
                    </div>
                  )}

                  {dryRunResponse.result.review.findings.length > 0 ? (
                    <div className="space-y-1.5">
                      {dryRunResponse.result.review.findings.map((finding, idx) => (
                        <div key={`${finding.file}-${idx}`} className="rounded border bg-background p-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge
                              variant="outline"
                              className={`text-[10px] uppercase ${SEVERITY_BADGE_CLASS[finding.severity] ?? ""}`}
                            >
                              {finding.severity}
                            </Badge>
                            <span className="font-mono font-medium">
                              {finding.file}
                              {finding.line ? `:${finding.line}` : ""}
                            </span>
                          </div>
                          <p className="mt-1 text-muted-foreground">{finding.issue}</p>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5 text-emerald-700">
                      <AlertTriangle className="size-3.5" />
                      本次只读演练未发现阻断性问题。
                    </div>
                  )}

                  {showRawDryRunJson && (
                    <pre className="max-h-72 overflow-auto rounded bg-slate-950 p-3 font-mono text-[11px] text-slate-100">
                      {JSON.stringify(dryRunResponse.result, null, 2)}
                    </pre>
                  )}
                </>
              ) : null}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
