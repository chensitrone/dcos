"use client"

import Link from "next/link"
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import {
  AlertTriangle,
  ArrowRight,
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  FileCode,
  GitBranch,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  XCircle,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { upsertCourtBoardItem } from "@/lib/court-board-api"
import {
  DISPATCH_TIER_OPTIONS,
  buildLocalDispatchBoardItem,
  buildLocalDispatchPromptPack,
  type DispatchTier,
} from "@/lib/human-intent-dispatch-pack"
import type { Project } from "@/lib/types"
import type {
  LocalMvpLifecycleState,
  LocalMvpPreflightResult,
  LocalMvpPresentationViewModel,
  LocalMvpRun,
} from "@/lib/human-intent-local-mvp"

export interface HumanIntentLocalMvpProps {
  projects: Project[]
  preflight?: LocalMvpPreflightResult
  initialRun?: LocalMvpRun
  initialPresentation?: LocalMvpPresentationViewModel
}

const LIFECYCLE_STEPS: { key: LocalMvpLifecycleState; label: string }[] = [
  { key: "draft", label: "草稿解析" },
  { key: "ready", label: "就绪待办" },
  { key: "human_started", label: "人工发起" },
  { key: "dispatching", label: "环境调度" },
  { key: "running", label: "代理作业" },
  { key: "review_pending", label: "冻结证据" },
  { key: "review_running", label: "独立审查" },
  { key: "human_decision_pending", label: "等待终审" },
  { key: "human_approved", label: "终审通过" },
]

export function HumanIntentLocalMvp({ projects, preflight, initialRun, initialPresentation }: HumanIntentLocalMvpProps) {
  const router = useRouter()
  const [checking, startChecking] = useTransition()
  const canStart = preflight?.ready === true
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    initialRun?.workspaceRef ?? projects.find((p) => p.id === "digital-court-os")?.id ?? projects[0]?.id ?? "",
  )
  const [inputText, setInputText] = useState(initialRun?.intentInput ?? "")
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [currentRun, setCurrentRun] = useState<LocalMvpRun | null>(initialRun ?? null)
  const [presentation, setPresentation] = useState<LocalMvpPresentationViewModel | null>(initialPresentation ?? null)
  const [diffExpanded, setDiffExpanded] = useState(false)
  const [operatorNote, setOperatorNote] = useState("")
  const [humanSignoffToken, setHumanSignoffToken] = useState("")
  const [decisionSubmitting, setDecisionSubmitting] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyRuns, setHistoryRuns] = useState<LocalMvpRun[]>([])
  const [dispatchTier, setDispatchTier] = useState<DispatchTier>("quick_fix")
  const [allowedPaths, setAllowedPaths] = useState("")
  const [boardSubmitting, setBoardSubmitting] = useState(false)
  const [createdBoardItemId, setCreatedBoardItemId] = useState<string | null>(null)
  const [boardError, setBoardError] = useState<string | null>(null)
  const [boardAuthRequired, setBoardAuthRequired] = useState(false)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle")
  const [copyStatusText, setCopyStatusText] = useState("")
  const restoreRequest = useRef(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastCopyMessageRef = useRef("")

  const selectedProject = projects.find((p) => p.id === selectedProjectId)

  const dispatchPack = useMemo(
    () =>
      buildLocalDispatchPromptPack({
        taskId: createdBoardItemId ?? currentRun?.boardItemId,
        projectId: selectedProject?.id ?? selectedProjectId,
        projectName: selectedProject?.name ?? selectedProjectId,
        workspacePath: selectedProject?.projectLocalPath || selectedProject?.path || "",
        intentText: inputText,
        tier: dispatchTier,
        allowedPaths,
        summaryZh: presentation?.dcosUnderstanding.summaryZh,
      }),
    [
      allowedPaths,
      createdBoardItemId,
      currentRun?.boardItemId,
      dispatchTier,
      inputText,
      presentation?.dcosUnderstanding.summaryZh,
      selectedProject?.id,
      selectedProject?.name,
      selectedProject?.path,
      selectedProject?.projectLocalPath,
      selectedProjectId,
    ],
  )

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const loadRun = useCallback(async (runId: string) => {
    const requestNumber = ++restoreRequest.current
    setLoading(true)
    setDecisionSubmitting(false)
    setErrorMsg(null)
    setCurrentRun(null)
    setPresentation(null)
    setOperatorNote("")
    setCreatedBoardItemId(null)
    setBoardError(null)
    setBoardAuthRequired(false)
    try {
      const response = await fetch(`/api/human-intent-local-mvp/${encodeURIComponent(runId)}`, { cache: "no-store" })
      const data = (await response.json()) as {
        ok?: boolean
        run?: LocalMvpRun
        presentation?: LocalMvpPresentationViewModel
        error?: string
      }
      if (!response.ok || !data.ok || !data.run || !data.presentation) {
        throw new Error(data.error ?? "历史工单读取失败，请检查登录状态后重试")
      }
      if (requestNumber !== restoreRequest.current) return
      setCurrentRun(data.run)
      setPresentation(data.presentation)
      setInputText(data.run.intentInput)
      setSelectedProjectId(data.run.workspaceRef)
    } catch (error) {
      if (requestNumber === restoreRequest.current) {
        setErrorMsg(error instanceof Error ? error.message : "历史工单读取失败，请重试")
      }
    } finally {
      if (requestNumber === restoreRequest.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const restoreFromUrl = () => {
      const runId = new URL(window.location.href).searchParams.get("runId")?.trim()
      if (runId) {
        void loadRun(runId)
      } else {
        restoreRequest.current += 1
        setCurrentRun(null)
        setPresentation(null)
        setOperatorNote("")
        setCreatedBoardItemId(null)
        setBoardError(null)
        setBoardAuthRequired(false)
        setErrorMsg(null)
        setLoading(false)
        setDecisionSubmitting(false)
      }
    }
    restoreFromUrl()
    window.addEventListener("popstate", restoreFromUrl)
    return () => window.removeEventListener("popstate", restoreFromUrl)
  }, [loadRun])

  function showRunInUrl(runId: string) {
    const url = new URL(window.location.href)
    if (url.searchParams.get("runId") === runId) return
    url.searchParams.set("runId", runId)
    window.history.pushState(null, "", url)
  }

  async function handleHistory() {
    if (historyOpen) {
      setHistoryOpen(false)
      return
    }
    setHistoryOpen(true)
    setHistoryLoading(true)
    setErrorMsg(null)
    try {
      const response = await fetch("/api/human-intent-local-mvp", { cache: "no-store" })
      const data = (await response.json()) as { ok?: boolean; runs?: LocalMvpRun[]; error?: string }
      if (!response.ok || !data.ok || !Array.isArray(data.runs)) {
        throw new Error(data.error ?? "历史工单列表读取失败，请检查登录状态后重试")
      }
      setHistoryRuns(data.runs)
    } catch (error) {
      setHistoryOpen(false)
      setErrorMsg(error instanceof Error ? error.message : "历史工单列表读取失败，请重试")
    } finally {
      setHistoryLoading(false)
    }
  }

  function handleSelectRun(runId: string) {
    showRunInUrl(runId)
    setHistoryOpen(false)
    void loadRun(runId)
  }

  async function handleCreateDraft() {
    if (!inputText.trim()) {
      setErrorMsg("请输入办理意图自然语言内容")
      return
    }
    const requestNumber = ++restoreRequest.current
    setLoading(true)
    setErrorMsg(null)
    try {
      const res = await fetch("/api/human-intent-local-mvp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_draft",
          humanText: inputText.trim(),
          projectId: selectedProjectId,
        }),
      })
      const data = (await res.json()) as { ok: boolean; run: LocalMvpRun; presentation: LocalMvpPresentationViewModel; error?: string }
      if (requestNumber !== restoreRequest.current) return
      if (!data.ok) {
        setErrorMsg(data.error ?? "意图解析失败")
        return
      }
      setCurrentRun(data.run)
      setPresentation(data.presentation)
      setOperatorNote("")
      showRunInUrl(data.run.runId)
    } catch (err) {
      if (requestNumber === restoreRequest.current) setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      if (requestNumber === restoreRequest.current) setLoading(false)
    }
  }

  async function handleStartRun() {
    if (!canStart) {
      setErrorMsg(preflight?.reasonZh ?? "执行环境尚未验证，请先重新检查。")
      return
    }
    if (!currentRun?.runId) return
    const requestNumber = ++restoreRequest.current
    setLoading(true)
    setErrorMsg(null)
    try {
      const res = await fetch("/api/human-intent-local-mvp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "start_run",
          runId: currentRun.runId,
        }),
      })
      const data = (await res.json()) as { ok: boolean; run: LocalMvpRun; presentation: LocalMvpPresentationViewModel; error?: string }
      if (requestNumber !== restoreRequest.current) return
      if (!data.ok) {
        setErrorMsg(data.error ?? "办理启动失败")
        return
      }
      setCurrentRun(data.run)
      setPresentation(data.presentation)
    } catch (err) {
      if (requestNumber === restoreRequest.current) setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      if (requestNumber === restoreRequest.current) setLoading(false)
    }
  }

  function showCopyFeedback(ok: boolean) {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    let message = ok ? "已复制本地派活契约包" : "复制失败，请手动展开下方契约包复制"
    if (message === lastCopyMessageRef.current) message += "\u00A0"
    lastCopyMessageRef.current = message
    setCopyState(ok ? "copied" : "failed")
    setCopyStatusText(message)
    copyTimerRef.current = setTimeout(() => {
      setCopyState("idle")
      setCopyStatusText("")
    }, 2500)
  }

  async function handleCopyDispatchPack() {
    if (!inputText.trim()) return
    try {
      await navigator.clipboard.writeText(dispatchPack.text)
      showCopyFeedback(true)
    } catch {
      showCopyFeedback(false)
    }
  }

  async function handleCreateBoardTicket() {
    if (!inputText.trim() || !selectedProject || boardSubmitting) return
    setBoardSubmitting(true)
    setBoardError(null)
    setBoardAuthRequired(false)
    try {
      const boardItem = buildLocalDispatchBoardItem({
        projectId: selectedProject.id,
        projectName: selectedProject.name,
        workspacePath: selectedProject.projectLocalPath || selectedProject.path,
        intentText: inputText,
        tier: dispatchTier,
        allowedPaths,
        summaryZh: presentation?.dcosUnderstanding.summaryZh,
        sourceRunId: currentRun?.runId,
      })
      await upsertCourtBoardItem(boardItem)
      setCreatedBoardItemId(boardItem.id)
    } catch (caught) {
      const err = caught as Error & { status?: number }
      if (err.status === 401 || err.status === 403) {
        setBoardAuthRequired(true)
        setBoardError("操作员写入授权缺失或已失效，未写入议事厅。")
      } else {
        setBoardError(err.message || "写入议事厅失败，请检查服务端状态后重试。")
      }
    } finally {
      setBoardSubmitting(false)
    }
  }

  async function handleDecision(decision: "approve" | "reject") {
    if (!currentRun || !presentation) return
    const boundProposalDigest = currentRun.proposalDigest
    const boundExecutorEvidenceDigest = currentRun.executorEvidence?.evidenceDigest
    const boundReviewerEvidenceDigest = currentRun.reviewerEvidence?.evidenceDigest

    if (!boundProposalDigest || !boundExecutorEvidenceDigest || !boundReviewerEvidenceDigest) {
      setErrorMsg("缺少必要证据摘要，无法绑定决议")
      return
    }

    const requestNumber = ++restoreRequest.current
    setDecisionSubmitting(true)
    setErrorMsg(null)
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" }
      if (humanSignoffToken.trim()) {
        headers["x-dcos-human-signoff-token"] = humanSignoffToken.trim()
      }
      const res = await fetch(`/api/human-intent-local-mvp/${encodeURIComponent(currentRun.runId)}/decision`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          decision,
          boundProposalDigest,
          boundExecutorEvidenceDigest,
          boundReviewerEvidenceDigest,
          operatorNote: operatorNote.trim() || undefined,
        }),
      })
      const data = (await res.json()) as { ok: boolean; run: LocalMvpRun; presentation: LocalMvpPresentationViewModel; error?: string }
      if (requestNumber !== restoreRequest.current) return
      if (!data.ok) {
        setErrorMsg(data.error ?? "终审提交失败")
        return
      }
      setCurrentRun(data.run)
      setPresentation(data.presentation)
    } catch (err) {
      if (requestNumber === restoreRequest.current) setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      if (requestNumber === restoreRequest.current) setDecisionSubmitting(false)
    }
  }

  const isTerminal =
    currentRun?.state === "human_approved" ||
    currentRun?.state === "human_rejected" ||
    currentRun?.state === "execution_failed" ||
    currentRun?.state === "review_failed"

  return (
    <div className="space-y-6">
      {/* 治理边界红线警示条 */}
      <div className="flex items-center justify-between rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-amber-200">
        <div className="flex items-center gap-3">
          <ShieldAlert className="size-5 shrink-0 text-amber-400" />
          <div className="text-xs md:text-sm">
            <span className="font-semibold text-amber-300">
              LOCAL MVP / 单机实验 / 非生产授权
            </span>
            <span className="mx-2 text-amber-500">|</span>
            <span>严格限制在本机已登记工作区 · 生产外部写权限 = 0 · 审查代理意见不自动结案 · Final Truth 调和专用</span>
          </div>
        </div>
      </div>

      <div className="rounded-lg border bg-card p-4 flex items-start justify-between gap-4">
        <div role="status" className="text-sm space-y-1">
          <p className="font-medium">执行环境：{canStart ? "可办理" : "暂不可办理"}</p>
          <p className="text-muted-foreground">{canStart ? (preflight?.reasonZh ?? "开始前服务端仍会再次检查。") : "此状态仅限制自动拉起内置代理；你仍可直接在下方输入需求并点击「分析并生成提案」，生成后复制发给 Antigravity / Codex / Hermes 执行。"}</p>
        </div>
        <button type="button" disabled={checking || loading} onClick={() => startChecking(() => router.refresh())}
          className="shrink-0 rounded-md border px-3 py-2 text-xs disabled:opacity-50">
          {checking ? "检查中…" : "重新检查"}
        </button>
      </div>

      {/* 意图输入与工作区卡片 */}
      <div className="rounded-lg border bg-card p-6 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row gap-4 items-start sm:items-center justify-between">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground flex items-center gap-2">
              <Sparkles className="size-4 text-primary" />
              自然语言意图输入
            </h2>
            <p className="text-xs text-muted-foreground">
              请输入您的具体变更需求。DCOS 将自动进行 Slice A 意图规整与严格边界检验。
            </p>
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="human-intent-project-select" className="text-xs font-medium text-muted-foreground whitespace-nowrap">
              目标工作区：
            </label>
            <select
              id="human-intent-project-select"
              value={selectedProjectId}
              onChange={(e) => {
                setSelectedProjectId(e.target.value)
                setCreatedBoardItemId(null)
                setBoardError(null)
              }}
              disabled={loading || Boolean(currentRun && currentRun.state !== "draft" && currentRun.state !== "needs_clarification")}
              className="rounded-md border bg-background px-3 py-1.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.id})
                </option>
              ))}
            </select>
          </div>
        </div>

        {selectedProject && (
          <div className="rounded-md bg-secondary/50 p-2.5 text-xs text-muted-foreground flex items-center gap-2">
            <GitBranch className="size-3.5 text-primary shrink-0" />
            <span className="font-medium text-foreground">物理路径:</span>
            <span className="font-mono truncate">{selectedProject.projectLocalPath || selectedProject.path}</span>
          </div>
        )}

        <textarea
          rows={3}
          value={inputText}
          onChange={(e) => {
            setInputText(e.target.value)
            setCreatedBoardItemId(null)
            setBoardError(null)
          }}
          disabled={loading || Boolean(currentRun && currentRun.state !== "draft" && currentRun.state !== "needs_clarification")}
          placeholder="例如：在本地项目中增加一份架构设计说明文档，并标明模块边界..."
          className="w-full rounded-md border bg-background p-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
        />

        {errorMsg && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        <div className="flex items-center justify-between pt-2">
          <div className="text-xs text-muted-foreground">
            {currentRun && (
              <span className="font-mono">
                当前工单 ID: {currentRun.runId}
              </span>
            )}
          </div>

          <div className="flex gap-2">
            <button type="button" onClick={handleHistory} disabled={historyLoading || loading}
              className="rounded-md border px-3 py-2 text-xs disabled:opacity-50">
              {historyLoading ? "读取中…" : historyOpen ? "收起历史工单" : "查看历史工单"}
            </button>
            {(!currentRun || currentRun.state === "draft" || currentRun.state === "needs_clarification") && (
              <button
                type="button"
                onClick={handleCreateDraft}
                disabled={loading || !inputText.trim()}
                className="inline-flex items-center gap-1.5 rounded-md bg-secondary px-4 py-2 text-xs font-medium text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50"
              >
                {loading ? <RefreshCw className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                分析并生成提案
              </button>
            )}

            {currentRun?.state === "ready" && (
              <button
                type="button"
                onClick={handleStartRun}
                disabled={loading || checking || !canStart}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary/90 shadow disabled:opacity-50"
              >
                {loading ? <RefreshCw className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                开始办理 (Human Start)
              </button>
            )}
          </div>
        </div>
        {historyOpen && (
          <div className="space-y-2 rounded-md border p-3" aria-label="历史工单">
            {historyRuns.length === 0 && !historyLoading && <p className="text-xs text-muted-foreground">暂无可恢复的工单。</p>}
            {historyRuns.map((run) => (
              <button key={run.runId} type="button" onClick={() => handleSelectRun(run.runId)}
                className="block w-full rounded border px-3 py-2 text-left text-xs hover:bg-secondary">
                <span className="font-medium">{run.intentInput}</span>
                <span className="ml-2 text-muted-foreground">{run.state} · {run.runId}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* 本地日常派活桥接 */}
      {selectedProject && (
        <section className="rounded-lg border bg-card p-6 shadow-sm space-y-4" aria-label="本地日常派活桥接">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">
              本地日常派活桥接（分流 → 议事厅建单 / 复制派活包）
            </h2>
            <p className="text-xs leading-5 text-muted-foreground">
              {canStart
                ? "也可跳过托管运行，直接生成议事厅待领取工单或复制无状态契约包给本地 Agent。"
                : "当前自动隔离后端默认冻结；推荐直接在此分流后写入议事厅待领取队列，或复制派活包交给本地 Codex / Antigravity / Claude 执行（零自动拉起）。"}
            </p>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-foreground">分流级别</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {DISPATCH_TIER_OPTIONS.map((option) => {
                const radioId = `dispatch-tier-${option.value}`
                const selected = dispatchTier === option.value
                return (
                  <div
                    key={option.value}
                    className={`flex items-start gap-2.5 rounded-md border p-3 text-xs ${
                      selected ? "border-primary bg-secondary/40" : "bg-background"
                    }`}
                  >
                    <input
                      id={radioId}
                      type="radio"
                      name="dispatch-tier"
                      value={option.value}
                      checked={selected}
                      onChange={() => setDispatchTier(option.value)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    />
                    <label htmlFor={radioId} className="cursor-pointer space-y-0.5">
                      <span className="block font-medium text-foreground">{option.label}</span>
                      <span className="block leading-5 text-muted-foreground">{option.hint}</span>
                    </label>
                  </div>
                )
              })}
            </div>
          </fieldset>

          <div className="space-y-1.5">
            <label htmlFor="dispatch-allowed-paths" className="block text-xs font-medium text-foreground">
              {dispatchTier === "standard_ticket"
                ? "允许改动路径（标准工单建议填写，作为 Plan Gate 边界）"
                : "允许改动路径（可选，留空按最小改动原则）"}
            </label>
            <Input
              id="dispatch-allowed-paths"
              type="text"
              value={allowedPaths}
              onChange={(e) => setAllowedPaths(e.target.value)}
              placeholder="例如：app/court-board/, lib/review/"
              className="text-xs"
            />
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              onClick={() => void handleCreateBoardTicket()}
              disabled={boardSubmitting || !inputText.trim()}
            >
              <Send className="size-3.5" aria-hidden="true" />
              {boardSubmitting ? "写入议事厅中…" : "写入议事厅待领取队列"}
            </Button>

            <span className="inline-flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleCopyDispatchPack()}
                disabled={!inputText.trim()}
                data-copied={copyState === "copied" ? "" : undefined}
                data-failed={copyState === "failed" ? "" : undefined}
              >
                {copyState === "copied" ? (
                  <Check className="size-3.5" aria-hidden="true" />
                ) : (
                  <ClipboardCopy className="size-3.5" aria-hidden="true" />
                )}
                复制本地派活包
              </Button>
              <span role="status" className="text-xs text-muted-foreground">
                {copyStatusText}
              </span>
            </span>
          </div>

          {createdBoardItemId && (
            <div role="status" className="rounded-md border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-900">
              <span>已写入议事厅待领取队列，工单编号：</span>
              <span className="font-mono font-semibold">{createdBoardItemId}</span>
              <span className="mx-2">·</span>
              <Link href="/court-board" className="underline font-medium">
                前往议事厅查看
              </Link>
            </div>
          )}

          {boardError && (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive space-y-1">
              <p>{boardError}</p>
              {boardAuthRequired && (
                <p>
                  <Link href="/remote-access" className="underline font-medium">
                    前往远程写入授权
                  </Link>
                </p>
              )}
            </div>
          )}

          <details className="rounded-md border bg-background p-3 text-xs">
            <summary className="cursor-pointer font-medium text-foreground">
              预览 DCOS_TASK_CONTEXT + WORKFLOW 本地派活契约包
            </summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-3 font-mono text-[11px] leading-5 text-foreground">
              {inputText.trim() ? dispatchPack.text : "请先在上方输入自然语言意图内容，此处将实时生成无状态派活契约包。"}
            </pre>
          </details>
        </section>
      )}

      {/* 状态流转指示器 */}
      {currentRun && (
        <div className="rounded-lg border bg-card p-4 shadow-sm">
          <div className="text-xs font-semibold text-muted-foreground mb-3 uppercase tracking-wider">
            治理状态生命周期
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {LIFECYCLE_STEPS.map((step, idx) => {
              const isActive = currentRun.state === step.key
              const isRejected = currentRun.state === "human_rejected" && step.key === "human_approved"
              const isPassed =
                !isRejected &&
                (LIFECYCLE_STEPS.findIndex((s) => s.key === currentRun.state) > idx ||
                  currentRun.state === "human_approved" ||
                  currentRun.state === "human_rejected")

              return (
                <div key={step.key} className="flex items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium ${
                      isActive
                        ? "bg-primary text-primary-foreground font-semibold"
                        : isRejected
                          ? "bg-destructive/20 text-destructive line-through"
                          : isPassed
                            ? "bg-secondary text-secondary-foreground"
                            : "bg-muted text-muted-foreground opacity-50"
                    }`}
                  >
                    {isActive && <RefreshCw className="size-2.5 animate-spin" />}
                    {step.label}
                  </span>
                  {idx < LIFECYCLE_STEPS.length - 1 && (
                    <ArrowRight className="size-3 text-muted-foreground/40" />
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* 结构化呈现报告 Presentation View */}
      {presentation && (
        <div className="rounded-lg border bg-card p-6 shadow-sm space-y-6">
          <div className="border-b pb-4 flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-foreground">
                意图办理白话汇报
              </h3>
              <p className="text-xs text-muted-foreground mt-0.5">
                依照系统协议透明投影，所有结论均可对应至不可变 Git/运行时凭证
              </p>
            </div>
            <span className="rounded-full bg-primary/10 text-primary px-3 py-1 text-xs font-mono font-medium">
              {presentation.executionReport.statusZh}
            </span>
          </div>

          {/* 需求与理解 */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="rounded-md border p-3 space-y-1.5 bg-background/50">
              <span className="font-semibold text-foreground block">人类原始诉求：</span>
              <p className="text-muted-foreground leading-relaxed">
                {presentation.humanRequest.naturalLanguageInput}
              </p>
            </div>
            <div className="rounded-md border p-3 space-y-1.5 bg-background/50">
              <span className="font-semibold text-foreground block">朝廷规整理解：</span>
              <p className="text-muted-foreground leading-relaxed">
                {presentation.dcosUnderstanding.summaryZh}
              </p>
              <div className="pt-1 text-[11px] text-muted-foreground/80">
                <span>副作用评估: {presentation.dcosUnderstanding.sideEffectAssessmentZh}</span>
              </div>
            </div>
          </div>

          {/* 执行与审查报告 */}
          <div className="space-y-4">
            <h4 className="text-xs font-semibold text-foreground flex items-center gap-2">
              <FileCode className="size-4 text-primary" />
              执行与审查凭证
            </h4>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              {/* 执行报告 */}
              <div className="rounded-md border p-3 space-y-2 bg-background/50">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-foreground">执行代理会话</span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {presentation.executionReport.executorSessionId ?? "未启动"}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">变更文件列表：</span>
                  {presentation.executionReport.changedFiles.length > 0 ? (
                    <ul className="list-disc list-inside mt-1 font-mono text-[11px] text-foreground">
                      {presentation.executionReport.changedFiles.map((f) => (
                        <li key={f}>{f}</li>
                      ))}
                    </ul>
                  ) : (
                    <span className="text-muted-foreground ml-1">无文件变更</span>
                  )}
                </div>
                {presentation.executionReport.diffStat && (
                  <div className="text-[11px] font-mono text-muted-foreground">
                    DiffStat: {presentation.executionReport.diffStat}
                  </div>
                )}
                {presentation.executionReport.hasDiff && (
                  <div>
                    <button
                      type="button"
                      onClick={() => setDiffExpanded(!diffExpanded)}
                      className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                    >
                      {diffExpanded ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
                      {diffExpanded ? "收起代码改动摘要" : "展开代码改动摘要"}
                    </button>
                    {diffExpanded && presentation.executionReport.unifiedDiffSummary && (
                      <pre className="mt-2 max-h-40 overflow-auto rounded bg-secondary p-2 text-[10px] font-mono text-secondary-foreground">
                        {presentation.executionReport.unifiedDiffSummary}
                      </pre>
                    )}
                  </div>
                )}
              </div>

              {/* 审查报告 */}
              <div className="rounded-md border p-3 space-y-2 bg-background/50">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-foreground">独立审查代理会话</span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {presentation.reviewReport.reviewerSessionId ?? "未启动"}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-muted-foreground">审查结论：</span>
                  <span
                    className={`font-semibold rounded px-2 py-0.5 text-[11px] ${
                      presentation.reviewReport.verdict === "PASS"
                        ? "bg-emerald-500/20 text-emerald-300"
                        : presentation.reviewReport.verdict === "FAIL"
                          ? "bg-destructive/20 text-destructive"
                          : "bg-secondary text-secondary-foreground"
                    }`}
                  >
                    {presentation.reviewReport.verdictZh}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  {presentation.reviewReport.advisoryNoticeZh}
                </p>
                {presentation.reviewReport.findings.length > 0 && (
                  <div className="space-y-1 pt-1">
                    <span className="text-muted-foreground">发现项：</span>
                    <ul className="list-disc list-inside font-mono text-[11px] text-destructive">
                      {presentation.reviewReport.findings.map((finding, i) => (
                        <li key={i}>
                          [{finding.status}] {finding.messageZh} ({finding.ruleId})
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 终审后果提示 */}
          <div className="rounded-md bg-secondary/40 p-3.5 text-xs space-y-1.5">
            <span className="font-semibold text-foreground block">操作后果说明：</span>
            <p className="text-muted-foreground">
              {presentation.governanceAssessment.consequencesOfApproveZh}
            </p>
            <p className="text-muted-foreground">
              {presentation.governanceAssessment.consequencesOfRejectZh}
            </p>
            <p className="text-amber-400/90 font-medium">
              {presentation.governanceAssessment.reviewerPassDoesNotSettleNoticeZh}
            </p>
          </div>

          {/* 人工终审决议操作区 */}
          {currentRun?.state === "human_decision_pending" && (
            <div className="rounded-lg border-2 border-primary/40 bg-primary/5 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-foreground flex items-center gap-2">
                  <Sparkles className="size-4 text-primary" />
                  终审操作确认（必须人工点击）
                </span>
                <span className="text-xs text-muted-foreground font-mono">
                  绑定提案 Digest: {presentation.rawEvidenceRefs.proposalDigest?.slice(0, 12)}...
                </span>
              </div>

              <input
                type="password"
                value={humanSignoffToken}
                onChange={(e) => setHumanSignoffToken(e.target.value)}
                placeholder="专用人类终审口令（DCOS_HUMAN_SIGNOFF_TOKEN，仅驻留内存不落盘）"
                className="w-full rounded-md border bg-background px-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
              />

              <input
                type="text"
                value={operatorNote}
                onChange={(e) => setOperatorNote(e.target.value)}
                placeholder="可选：输入终审备注或打回意见..."
                className="w-full rounded-md border bg-background px-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
              />

              <div className="flex items-center justify-end gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => handleDecision("reject")}
                  disabled={decisionSubmitting}
                  className="inline-flex items-center gap-1.5 rounded-md border border-destructive/60 bg-destructive/10 px-4 py-2 text-xs font-semibold text-destructive hover:bg-destructive/20 disabled:opacity-50"
                >
                  <Ban className="size-3.5" />
                  打回 (Reject)
                </button>

                <button
                  type="button"
                  onClick={() => handleDecision("approve")}
                  disabled={decisionSubmitting}
                  className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 shadow disabled:opacity-50"
                >
                  <CheckCircle2 className="size-3.5" />
                  通过 (Approve)
                </button>
              </div>
            </div>
          )}

          {/* 终审结案卡片 */}
          {isTerminal && presentation.humanDecisionOutcome && (
            <div
              className={`rounded-lg border p-4 text-xs space-y-1 ${
                presentation.humanDecisionOutcome.decision === "approve"
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                  : "border-destructive/40 bg-destructive/10 text-destructive"
              }`}
            >
              <div className="font-semibold flex items-center gap-2">
                {presentation.humanDecisionOutcome.decision === "approve" ? (
                  <CheckCircle2 className="size-4" />
                ) : (
                  <XCircle className="size-4" />
                )}
                人工终审已结案：{presentation.humanDecisionOutcome.decision === "approve" ? "通过 (Approved)" : "打回 (Rejected)"}
              </div>
              <div>
                操作员: {presentation.humanDecisionOutcome.actor} · 时间: {presentation.humanDecisionOutcome.decidedAt}
              </div>
              {presentation.humanDecisionOutcome.note && (
                <div>终审附言: {presentation.humanDecisionOutcome.note}</div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
