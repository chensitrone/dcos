"use client"

import { useEffect, useMemo, useState, useTransition } from "react"
import { AlertTriangle, CheckCircle2, Play, ShieldAlert, XCircle } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Select } from "@/components/ui/select"
import { CLAUDE_FINAL_REVIEW_KEYWORDS as FINAL_REVIEW_KEYWORDS } from "@/lib/agent-runner"
import { getLocalAgentRunResults, getLocalExecutionResults, saveLocalAgentRunResults, saveLocalExecutionResults } from "@/lib/local-store"
import { createExecutionResultId, nowLabel, parseLegacyReviewResult } from "@/lib/result-feedback"
import { isReviewerRuntime } from "@/lib/review/reviewer-runtime"
import type { AgentConnectorStatus, AgentExecutionReviewDecision, AgentRunMode, AgentRunRequest, AgentRunResult, AgentRuntime, PromptPack } from "@/lib/types"

type AgentRunPanelProps = {
  promptPack: PromptPack | null
  runtime: AgentRuntime | undefined
  connectorStatus: AgentConnectorStatus | undefined
  recallTarget?: {
    taskId?: string
    ownerId?: string
    projectId?: string
    project?: string
  }
  diffIncluded?: boolean
  diffTruncated?: boolean
  changedFileCount?: number
  diffStat?: string
}

type RecallPreviewState = {
  prompt: string
  warnings: string[]
  metaWarnings: string[]
}

const modeLabels: Record<AgentRunMode, string> = {
  "dry-run": "dry-run",
  "manual-copy": "manual-copy",
  "local-command": "local-command",
  "direct-api": "direct-api",
}

function statusVariant(status: AgentRunResult["status"]) {
  if (status === "success") return "secondary"
  return "outline"
}

function availabilityBadge(connectorStatus: AgentConnectorStatus | undefined) {
  if (!connectorStatus) return { label: "未检测", className: "border-border bg-background text-muted-foreground", icon: AlertTriangle }
  if (connectorStatus.availability === "available") return { label: "连接可用", className: "border-emerald-200 bg-emerald-50 text-emerald-700", icon: CheckCircle2 }
  if (connectorStatus.availability === "unavailable") return { label: "连接失败", className: "border-red-200 bg-red-50 text-red-700", icon: XCircle }
  if (connectorStatus.availability === "manual") return { label: "人工处理", className: "border-border bg-background text-muted-foreground", icon: AlertTriangle }
  return { label: "未配置", className: "border-amber-200 bg-amber-50 text-amber-800", icon: AlertTriangle }
}

function detectReviewDecision(result: AgentRunResult | null): AgentExecutionReviewDecision | null {
  if (!result || result.officialId !== "censorate") return null
  const text = `${result.output}\n${result.error ?? ""}`.toLowerCase()
  if (/\brejected\b|不通过|拒绝|驳回|必须修复|不能通过/.test(text)) return "rejected"
  if (/\bneeds[-\s]?revision\b|需要修订|需要修改|待修订|需修改|需修复/.test(text)) return "needs-revision"
  if (/\bapproved\b|通过|可通过|同意/.test(text)) return "approved"
  return null
}

const decisionMeta: Record<AgentExecutionReviewDecision, { label: string; Icon: typeof CheckCircle2; badgeClass: string; blockClass: string }> = {
  approved: {
    label: "终审通过",
    Icon: CheckCircle2,
    badgeClass: "border-emerald-200 bg-emerald-50 text-emerald-700",
    blockClass: "border-emerald-200 bg-emerald-50 text-emerald-800",
  },
  rejected: {
    label: "终审驳回",
    Icon: XCircle,
    badgeClass: "border-red-200 bg-red-50 text-red-700",
    blockClass: "border-red-200 bg-red-50 text-red-900",
  },
  "needs-revision": {
    label: "需要修订",
    Icon: AlertTriangle,
    badgeClass: "border-amber-200 bg-amber-50 text-amber-800",
    blockClass: "border-amber-200 bg-amber-50 text-amber-900",
  },
}

export function AgentRunPanel({ promptPack, runtime, connectorStatus, recallTarget, diffIncluded, diffTruncated, changedFileCount, diffStat }: AgentRunPanelProps) {
  const effectiveMode = connectorStatus?.mode ?? "dry-run"
  const [mode, setMode] = useState<AgentRunMode>(effectiveMode)
  const [confirmedHighCost, setConfirmedHighCost] = useState(false)
  const [lastResult, setLastResult] = useState<AgentRunResult | null>(null)
  const [recallPreview, setRecallPreview] = useState<RecallPreviewState | null>(null)
  const [recallOpen, setRecallOpen] = useState(false)
  const [recallLoading, setRecallLoading] = useState(false)
  const [recallError, setRecallError] = useState("")
  const [recallCopyMessage, setRecallCopyMessage] = useState("")
  const [isPending, startTransition] = useTransition()

  const isReviewer = isReviewerRuntime(runtime)
  const isHighCost = runtime?.costLevel === "high"
  const reviewDecision = detectReviewDecision(lastResult)
  const reviewDecisionMeta = reviewDecision ? decisionMeta[reviewDecision] : null
  const ReviewDecisionIcon = reviewDecisionMeta ? reviewDecisionMeta.Icon : null
  const connection = availabilityBadge(connectorStatus)
  const [writeMessage, setWriteMessage] = useState("")

  function writeToResultFeedback() {
    if (!lastResult || !isReviewer) return
    const fullOutput = `${lastResult.output}${lastResult.error ? `\n\n${lastResult.error}` : ""}`
    const parsed = parseLegacyReviewResult(fullOutput)
    const result = {
      id: createExecutionResultId(lastResult.taskId, lastResult.officialId),
      taskId: lastResult.taskId,
      officialId: lastResult.officialId,
      runtimeName: lastResult.runtimeName,
      model: runtime?.model ?? "legacy-reviewer",
      resultType: "review" as const,
      summary: parsed.summary,
      details: parsed.details,
      reviewDecision: parsed.reviewDecision ?? "needs-revision" as AgentExecutionReviewDecision,
      risks: parsed.risks,
      suggestions: parsed.suggestions,
      parseWarning: parsed.parseWarning,
      confirmationStatus: "pending" as const,
      createdAt: nowLabel(),
    }
    const existing = getLocalExecutionResults()
    saveLocalExecutionResults([result, ...existing].slice(0, 50))
    setWriteMessage("已写入 Result Feedback，等待中书令采纳。")
  }
  const ConnectionIcon = connection.icon

  const availableModes = useMemo(() => {
    const modes: AgentRunMode[] = ["dry-run", "manual-copy"]
    if (effectiveMode === "local-command") modes.push("local-command")
    if (effectiveMode === "direct-api") modes.push("direct-api")
    return Array.from(new Set(modes))
  }, [effectiveMode])

  useEffect(() => {
    setMode(effectiveMode)
  }, [effectiveMode])

  function persistResult(result: AgentRunResult) {
    const existing = getLocalAgentRunResults()
    saveLocalAgentRunResults([result, ...existing].slice(0, 50))
    setLastResult(result)
  }

  async function loadRecallPreview() {
    const metaWarnings: string[] = []
    const agentId = recallTarget?.ownerId || runtime?.officialId || promptPack?.officialId || "works"
    const taskId = recallTarget?.taskId || promptPack?.taskId
    const projectId = recallTarget?.projectId || recallTarget?.project

    if (!recallTarget?.ownerId && !runtime?.officialId && !promptPack?.officialId) {
      metaWarnings.push('无法推断当前任务 ownerId，已默认使用 "works"。')
    }

    const params = new URLSearchParams({ agentId })
    if (taskId) params.set("taskId", taskId)
    if (projectId) params.set("projectId", projectId)

    setRecallOpen(true)
    setRecallLoading(true)
    setRecallError("")
    setRecallCopyMessage("")

    try {
      const response = await fetch(`/api/recall-preview?${params.toString()}`, { method: "GET" })
      const data: { ok?: boolean; prompt?: string; warnings?: string[]; error?: string } = await response.json()

      if (!response.ok || !data.ok) {
        throw new Error(data.error || "Recall preview failed.")
      }

      setRecallPreview({
        prompt: data.prompt ?? "",
        warnings: Array.isArray(data.warnings) ? data.warnings : [],
        metaWarnings,
      })
    } catch (error) {
      setRecallPreview(null)
      setRecallError(error instanceof Error ? error.message : String(error))
    } finally {
      setRecallLoading(false)
    }
  }

  function copyRecallPrompt() {
    if (!recallPreview?.prompt) return
    void navigator.clipboard?.writeText(recallPreview.prompt)
    setRecallCopyMessage("已复制")
  }

  function runAgent() {
    if (!promptPack || !runtime) return
    const request: AgentRunRequest = {
      taskId: promptPack.taskId,
      officialId: runtime.officialId,
      runtimeName: runtime.runtimeName,
      prompt: promptPack.prompt,
      mode,
    }

    startTransition(async () => {
      try {
        const response = await fetch("/api/agent-run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ request, confirmedHighCost }),
        })
        const result = await response.json()
        if (response.ok) {
          persistResult(result)
        } else {
          persistResult({
            id: `RUN-${request.taskId}-${request.officialId}-${Date.now()}`,
            taskId: request.taskId,
            officialId: request.officialId,
            runtimeName: request.runtimeName,
            mode: request.mode,
            status: "failed",
            output: "Agent Runner 未执行。",
            error: result.error || "Agent Run API failed.",
            createdAt: new Date().toISOString(),
          })
        }
      } catch (error) {
        persistResult({
          id: `RUN-${request.taskId}-${request.officialId}-${Date.now()}`,
          taskId: request.taskId,
          officialId: request.officialId,
          runtimeName: request.runtimeName,
          mode: request.mode,
          status: "failed",
          output: "Agent Runner 未执行。",
          error: error instanceof Error ? error.message : String(error),
          createdAt: new Date().toISOString(),
        })
      }
    })
  }

  return (
    <Card className="min-w-0 border-primary/20 bg-background">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle>Agent Run Panel</CardTitle>
            <CardDescription>默认 dry-run。只有连接可用、用户手动选择 local-command，并通过服务端校验后，才会调用本地 Agent CLI。</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{connectorStatus?.statusLabel ?? "未配置"}</Badge>
            <Badge className={connection.className}>
              <ConnectionIcon aria-hidden="true" className="size-3" />
              {connection.label}
            </Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="grid gap-4">
        <div className="grid min-w-0 gap-3 rounded-md border bg-muted/30 p-3 md:grid-cols-4 md:p-4">
          <div>
            <div className="text-xs text-muted-foreground">推荐 Agent</div>
            <div className="mt-1 font-medium">{runtime?.runtimeName ?? "未绑定"}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">模型</div>
            <div className="mt-1 font-medium">{runtime?.model ?? "未绑定"}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">成本等级</div>
            <div className="mt-1"><Badge variant={isHighCost ? "outline" : "secondary"}>{runtime?.costLevel ?? "unknown"}</Badge></div>
          </div>
          <label className="grid gap-1 text-sm font-medium">
            当前运行模式
            <Select
              value={mode}
              onChange={(event) => setMode(event.target.value as AgentRunMode)}
              options={availableModes.map((item) => ({ label: modeLabels[item], value: item }))}
            />
          </label>
        </div>

        {connectorStatus?.availabilityDetail ? (
          <div className="rounded-md border bg-background px-3 py-2 text-sm text-muted-foreground">
            连接检测：{connectorStatus.availabilityDetail}
          </div>
        ) : null}

        {connectorStatus?.warning ? (
          <div className="flex min-w-0 gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>{connectorStatus.warning}</span>
          </div>
        ) : null}

        {isReviewer && isHighCost ? (
          <label className="flex items-start gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
            <input
              className="mt-1"
              type="checkbox"
              checked={confirmedHighCost}
              onChange={(event) => setConfirmedHighCost(event.target.checked)}
            />
            <span>
              <span className="font-medium">确认调用高成本御史台终审。</span>
              当前 reviewer 只用于 {FINAL_REVIEW_KEYWORDS.slice(0, 8).join("、")} 等高风险任务。
              运行命令与只读工具边界由服务端 reviewer 配置固定。
            </span>
          </label>
        ) : null}

        {isReviewer ? (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{diffIncluded ? "已包含 Git diff" : "尚未读取 Git diff"}</Badge>
              {typeof changedFileCount === "number" ? <Badge variant="secondary">变更文件 {changedFileCount}</Badge> : null}
              {diffTruncated ? <Badge variant="outline">已截断</Badge> : null}
            </div>
            <p className="mt-2 text-xs leading-6">
              御史台终审以 Git diff 为主数据源；reviewer 产品可替换，但只读和结构化 verdict 边界不变。
            </p>
            {diffStat ? <pre className="mt-2 max-h-24 max-w-full overflow-x-auto whitespace-pre-wrap break-words text-xs leading-5">{diffStat}</pre> : null}
          </div>
        ) : null}

        <div className="flex flex-col gap-2 md:flex-row md:flex-wrap">
          <Button className="min-h-11 w-full md:min-h-0 md:w-auto" type="button" variant="outline" onClick={loadRecallPreview} disabled={recallLoading}>
            {recallLoading ? "Recall 加载中" : "Recall 预览"}
          </Button>
          <Button
            className="min-h-11 w-full md:min-h-0 md:w-auto"
            type="button"
            variant="outline"
            onClick={() => {
              if (promptPack?.prompt) void navigator.clipboard?.writeText(promptPack.prompt)
            }}
            disabled={!promptPack}
          >
            复制 Prompt
          </Button>
          <Button className="min-h-11 w-full md:min-h-0 md:w-auto" type="button" onClick={runAgent} disabled={!promptPack || !runtime || isPending}>
            {isReviewer ? <ShieldAlert aria-hidden="true" className="size-4" /> : <Play aria-hidden="true" className="size-4" />}
            {isPending ? "运行中" : isReviewer && mode !== "dry-run" ? "调用御史台终审" : "直接运行"}
          </Button>
          {isReviewer && lastResult ? (
            <Button className="min-h-11 w-full md:min-h-0 md:w-auto" type="button" variant="outline" onClick={writeToResultFeedback}>
              写入 Result Feedback
            </Button>
          ) : null}
          {writeMessage ? <span className="self-center text-sm text-muted-foreground">{writeMessage}</span> : null}
        </div>

        {recallOpen ? (
          <div className="min-w-0 rounded-md border bg-background p-3 md:p-4">
            <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center md:justify-between">
              <div>
                <div className="text-sm font-semibold">Recall 预览</div>
                <p className="mt-1 text-xs text-muted-foreground">只读预览，不会启动 Agent，也不会写入任务或议事厅数据。</p>
              </div>
              <div className="flex flex-col gap-2 md:flex-row md:flex-wrap">
                <Button className="h-11 w-full md:h-9 md:w-auto" type="button" size="sm" variant="outline" onClick={copyRecallPrompt} disabled={!recallPreview?.prompt}>
                  复制 prompt
                </Button>
                <Button className="h-11 w-full md:h-9 md:w-auto" type="button" size="sm" variant="ghost" onClick={() => setRecallOpen(false)}>
                  收起
                </Button>
              </div>
            </div>

            {recallLoading ? <div className="mt-3 text-sm text-muted-foreground">正在读取 recall preview...</div> : null}
            {recallError ? (
              <div className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
                {recallError}
              </div>
            ) : null}

            {recallPreview ? (
              <div className="mt-4 grid gap-3">
                {[...recallPreview.metaWarnings, ...recallPreview.warnings].length ? (
                  <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                    <div className="flex items-center gap-2 font-medium">
                      <AlertTriangle aria-hidden="true" className="size-4" />
                      Warnings
                    </div>
                    <ul className="mt-2 list-disc space-y-1 pl-5">
                      {[...recallPreview.metaWarnings, ...recallPreview.warnings].map((warning) => (
                        <li key={warning}>{warning}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                <pre className="max-h-96 max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 text-xs leading-6 text-muted-foreground">
                  {recallPreview.prompt || "Recall preview 未返回 prompt。"}
                </pre>
                {recallCopyMessage ? <div className="text-xs text-muted-foreground">{recallCopyMessage}</div> : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="min-w-0 rounded-md border bg-muted/30 p-3 md:p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{mode}</Badge>
            <Badge variant="outline">{connectorStatus?.commandConfigured ? "命令已配置" : "未配置直连命令"}</Badge>
            {lastResult ? <Badge variant={statusVariant(lastResult.status)}>{lastResult.status}</Badge> : null}
            {reviewDecisionMeta && ReviewDecisionIcon ? (
              <Badge className={`flex items-center gap-1 ${reviewDecisionMeta.badgeClass}`}>
                <ReviewDecisionIcon aria-hidden="true" className="size-3" />
                审查结论：{reviewDecisionMeta.label}
              </Badge>
            ) : null}
          </div>
          <pre className="mt-3 max-h-56 max-w-full overflow-x-auto whitespace-pre-wrap break-words text-xs leading-6 text-muted-foreground">
            {lastResult ? `${lastResult.output}${lastResult.error ? `\n\nError: ${lastResult.error}` : ""}` : "尚未运行。dry-run 会生成运行记录，但不会调用真实 Agent。"}
          </pre>
          {reviewDecisionMeta && ReviewDecisionIcon ? (
            <div className={`mt-3 flex items-start gap-2 rounded-md border px-3 py-2 text-sm font-medium ${reviewDecisionMeta.blockClass}`}>
              <ReviewDecisionIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <span>御史台终审结论：{reviewDecisionMeta.label}</span>
            </div>
          ) : null}
          <p className="mt-3 text-xs text-muted-foreground">
            提交后的运行结果会写入 digital-court:agent-run-results，可在 Dashboard 和 Result Feedback 中读取。
          </p>
        </div>
      </CardContent>
    </Card>
  )
}
