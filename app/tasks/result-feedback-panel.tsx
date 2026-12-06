"use client"

import { useEffect, useMemo, useState } from "react"
import { ClipboardCheck } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { costLevelLabels } from "@/lib/agent-registry"
import { getLocalAgentRunResults, getLocalExecutionResults, getLocalReviews, getLocalTasks, saveLocalExecutionResults, saveLocalReviews, saveLocalTasks } from "@/lib/local-store"
import { explainTaskSurfaceStatus, resolveTaskSurfaceProvenance } from "@/lib/task-authority-surface"
import {
  appendExecutionToTask,
  applyAcceptedReviewDecision,
  createExecutionResultId,
  createReviewFromRejectedExecution,
  nowLabel,
  parseClaudeReviewResult,
  resultTypeFromRuntime,
} from "@/lib/result-feedback"
import type { AgentExecutionBuildStatus, AgentExecutionResult, AgentExecutionReviewDecision, AgentRunResult, AgentRuntime, Official, Project, Task } from "@/lib/types"

type ResultFeedbackPanelProps = {
  initialTasks: Task[]
  projects: Project[]
  officials: Official[]
  runtimes: AgentRuntime[]
}

type RevisionAction = "keep-review" | "return-execution"

function splitLines(value: string) {
  return value
    .split(/\r?\n|,/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function decisionBadgeClass(decision: AgentExecutionReviewDecision | undefined) {
  if (decision === "approved") return "border-emerald-200 bg-emerald-50 text-emerald-700"
  if (decision === "rejected") return "border-red-200 bg-red-50 text-red-700"
  return "border-amber-200 bg-amber-50 text-amber-800"
}

function normalizeDecision(decision: AgentExecutionReviewDecision | undefined): AgentExecutionReviewDecision {
  return decision ?? "needs-revision"
}

export function ResultFeedbackPanel({ initialTasks, projects, officials, runtimes }: ResultFeedbackPanelProps) {
  const [localTasks, setLocalTasks] = useState<Task[]>([])
  const [agentRunResults, setAgentRunResults] = useState<AgentRunResult[]>([])
  const [executionResults, setExecutionResults] = useState<AgentExecutionResult[]>([])
  const [selectedRunId, setSelectedRunId] = useState("")
  const [taskId, setTaskId] = useState(initialTasks[0]?.id ?? "")
  const [officialId, setOfficialId] = useState("works")
  const [summary, setSummary] = useState("Agent 已完成本次输出，等待 Digital Court 回填。")
  const [details, setDetails] = useState("")
  const [modifiedFiles, setModifiedFiles] = useState("")
  const [buildStatus, setBuildStatus] = useState<AgentExecutionBuildStatus>("not-applicable")
  const [typecheckStatus, setTypecheckStatus] = useState<AgentExecutionBuildStatus>("not-applicable")
  const [reviewDecision, setReviewDecision] = useState<AgentExecutionReviewDecision>("needs-revision")
  const [risks, setRisks] = useState("")
  const [suggestions, setSuggestions] = useState("")
  const [parseWarning, setParseWarning] = useState("")
  const [savedMessage, setSavedMessage] = useState("")
  const [overrideDecision, setOverrideDecision] = useState<AgentExecutionReviewDecision>("needs-revision")
  const [overrideReason, setOverrideReason] = useState("")
  const [revisionAction, setRevisionAction] = useState<RevisionAction>("keep-review")

  useEffect(() => {
    setLocalTasks(getLocalTasks())
    setAgentRunResults(getLocalAgentRunResults())
    setExecutionResults(getLocalExecutionResults())
  }, [])

  const allTasks = useMemo(() => {
    const map = new Map(initialTasks.map((task) => [task.id, task]))
    localTasks.forEach((task) => map.set(task.id, task))
    return Array.from(map.values())
  }, [initialTasks, localTasks])

  const task = allTasks.find((item) => item.id === taskId) ?? allTasks[0]
  const localTaskIds = useMemo(() => new Set(localTasks.map((item) => item.id)), [localTasks])
  const taskProvenance = task ? resolveTaskSurfaceProvenance(task.id, localTaskIds.has(task.id)) : null
  const taskStatusExplanation = task && taskProvenance ? explainTaskSurfaceStatus(task.status, taskProvenance) : null
  const runtime = runtimes.find((item) => item.officialId === officialId) ?? runtimes.find((item) => item.officialId === task?.ownerId)
  const resultType = runtime ? resultTypeFromRuntime(runtime) : "implementation"
  const pendingReviewResults = executionResults.filter((result) => result.resultType === "review" && (result.confirmationStatus ?? "pending") === "pending")
  const getOfficialName = (id: string) => {
    const official = officials.find((candidate) => candidate.id === id)
    return official ? (official.titleEn ? `${official.titleEn} · ${official.name}` : official.name) : id
  }
  const getProjectName = (id: string) => projects.find((project) => project.id === id)?.name ?? id
  const getTaskTitle = (id: string) => allTasks.find((item) => item.id === id)?.title ?? id

  useEffect(() => {
    if (task?.ownerId) setOfficialId(task.ownerId)
  }, [task?.ownerId])

  function applyParsedReview(output: string) {
    const parsed = parseClaudeReviewResult(output)
    const decision = normalizeDecision(parsed.reviewDecision)
    setReviewDecision(decision)
    setOverrideDecision(decision)
    setSummary(parsed.parseWarning ? `${decision}: ${parsed.parseWarning}` : parsed.summary)
    setDetails(parsed.details)
    setRisks(parsed.risks.join("\n"))
    setSuggestions(parsed.suggestions.join("\n"))
    setParseWarning(parsed.parseWarning ?? "")
  }

  function applyRunResult(runId: string) {
    setSelectedRunId(runId)
    const run = agentRunResults.find((item) => item.id === runId)
    if (!run) return

    setTaskId(run.taskId)
    setOfficialId(run.officialId)
    setDetails(run.output)
    setParseWarning("")
    if (run.error) setRisks(run.error)

    if (run.runtimeName === "Claude Code" || run.officialId === "censorate") {
      applyParsedReview(`${run.output}${run.error ? `\n\n${run.error}` : ""}`)
      return
    }

    setSummary(`${run.runtimeName} ${run.status === "success" ? "完成执行" : "返回执行记录"}：${run.mode}`)
  }

  function persistExecutionResults(results: AgentExecutionResult[]) {
    setExecutionResults(results)
    saveLocalExecutionResults(results)
  }

  function persistLocalTasks(tasks: Task[]) {
    setLocalTasks(tasks)
    saveLocalTasks(tasks)
  }

  function submitResult() {
    if (!task || !runtime || !summary.trim()) return

    const createdAt = nowLabel()
    const effectiveReviewDecision = resultType === "review" ? normalizeDecision(reviewDecision) : undefined
    const result: AgentExecutionResult = {
      id: createExecutionResultId(task.id, runtime.officialId),
      taskId: task.id,
      officialId: runtime.officialId,
      runtimeName: runtime.runtimeName,
      model: runtime.model,
      resultType,
      summary: summary.trim(),
      details: details.trim() || summary.trim(),
      modifiedFiles: splitLines(modifiedFiles),
      buildStatus,
      typecheckStatus,
      reviewDecision: effectiveReviewDecision,
      risks: splitLines(risks),
      suggestions: splitLines(suggestions),
      parseWarning: parseWarning || undefined,
      confirmationStatus: resultType === "review" ? "pending" : undefined,
      createdAt,
    }

    const nextResults = [result, ...getLocalExecutionResults()]
    persistExecutionResults(nextResults)

    if (resultType !== "review") {
      const nextTask = appendExecutionToTask(task, result)
      persistLocalTasks([nextTask, ...localTasks.filter((item) => item.id !== task.id)])
      setSavedMessage(`已保存 ${runtime.runtimeName} 执行结果，并按非终审结果更新任务。`)
      return
    }

    setSavedMessage("已保存御史台终审结论，等待中书令采纳；任务状态未改变。")
  }

  function acceptReviewResult(result: AgentExecutionResult, decision: AgentExecutionReviewDecision, overridden: boolean) {
    const targetTask = allTasks.find((item) => item.id === result.taskId)
    if (!targetTask) return

    const adoptedAt = nowLabel()
    const adoptedResult: AgentExecutionResult = {
      ...result,
      reviewDecision: decision,
      adoptedReviewDecision: decision,
      originalReviewDecision: result.reviewDecision,
      humanOverrideReason: overridden ? overrideReason.trim() || "中书令人工改判，未填写原因。" : undefined,
      confirmationStatus: overridden ? "overridden" : "accepted",
      adoptedAt,
    }
    const nextResults = executionResults.map((item) => (item.id === result.id ? adoptedResult : item))
    persistExecutionResults(nextResults)

    const updatedTask = applyAcceptedReviewDecision(targetTask, decision, revisionAction)
    persistLocalTasks([updatedTask, ...localTasks.filter((item) => item.id !== targetTask.id)])

    if (decision === "rejected") {
      const existingReviews = getLocalReviews()
      if (!existingReviews.some((review) => review.sourceExecutionResultId === result.id)) {
        const review = createReviewFromRejectedExecution(adoptedResult, updatedTask)
        if (review) saveLocalReviews([review, ...existingReviews])
      }
    }

    setSavedMessage(overridden ? `已按人工改判采纳：${decision}` : `已采纳御史台结论：${decision}`)
  }

  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ClipboardCheck aria-hidden="true" className="size-4" />
          Result Feedback Panel
        </CardTitle>
        <CardDescription>本地兼容层：Agent/御史结果可回填到浏览器 localStorage Task；这里的状态变化不会 finalize Court Board，也不产生权威 done。</CardDescription>
      </CardHeader>
      <CardContent className="grid min-w-0 gap-4 md:grid-cols-[0.85fr_1.15fr] md:gap-5">
        <div className="grid gap-4">
          <label className="grid gap-2 text-sm font-medium">
            从 Agent Run Logs 读取
            <Select
              value={selectedRunId}
              onChange={(event) => applyRunResult(event.target.value)}
              options={[
                { label: "不使用运行记录", value: "" },
                ...agentRunResults.slice(0, 12).map((run) => ({ label: `${run.createdAt} / ${run.runtimeName} / ${run.status}`, value: run.id })),
              ]}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            对应任务
            <Select value={task?.id ?? ""} onChange={(event) => setTaskId(event.target.value)} options={allTasks.map((item) => ({ label: `${resolveTaskSurfaceProvenance(item.id, localTaskIds.has(item.id)).label} / ${item.id} / ${item.title}`, value: item.id }))} />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            回填官员 / Runtime
            <Select
              value={officialId}
              onChange={(event) => setOfficialId(event.target.value)}
              options={runtimes.filter((item) => item.enabled).map((item) => ({ label: `${getOfficialName(item.officialId)} / ${item.runtimeName}`, value: item.officialId }))}
            />
          </label>
          <div className="rounded-md border bg-background p-4">
            <div className="flex flex-wrap gap-2">
              <Badge variant="secondary">{runtime?.runtimeName ?? "未绑定 Runtime"}</Badge>
              <Badge variant="outline">{runtime?.model ?? "未绑定模型"}</Badge>
              <Badge variant="outline">{runtime ? costLevelLabels[runtime.costLevel] : "成本未知"}</Badge>
              {resultType === "review" ? <Badge className={decisionBadgeClass(reviewDecision)}>{reviewDecision}</Badge> : null}
            </div>
            <div className="mt-3 grid gap-2">
              <p className="text-sm leading-6 text-muted-foreground">{task ? `${getProjectName(task.projectId)} / ${task.title}` : "请选择任务"}</p>
              {taskProvenance && taskStatusExplanation ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{taskProvenance.label}</Badge>
                  <Badge variant="secondary">{taskStatusExplanation.label}</Badge>
                  <span className="text-xs text-muted-foreground">{taskStatusExplanation.authorityNote}</span>
                </div>
              ) : null}
            </div>
          </div>
          <label className="grid gap-2 text-sm font-medium">
            结果摘要
            <Input value={summary} onChange={(event) => setSummary(event.target.value)} />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            详细结果 / Agent 原文
            <Textarea value={details} onChange={(event) => setDetails(event.target.value)} className="min-h-40" />
          </label>
        </div>

        <div className="grid gap-4">
          {resultType === "implementation" ? (
            <div className="grid min-w-0 gap-4 rounded-md border bg-background p-3 md:p-4">
              <label className="grid gap-2 text-sm font-medium">
                修改文件列表
                <Textarea value={modifiedFiles} onChange={(event) => setModifiedFiles(event.target.value)} placeholder="每行一个文件路径" />
              </label>
              <div className="grid gap-4 md:grid-cols-2">
                <label className="grid gap-2 text-sm font-medium">
                  Build 状态
                  <Select value={buildStatus} onChange={(event) => setBuildStatus(event.target.value as AgentExecutionBuildStatus)} options={["passed", "failed", "not-applicable"].map((value) => ({ label: value, value }))} />
                </label>
                <label className="grid gap-2 text-sm font-medium">
                  Typecheck 状态
                  <Select value={typecheckStatus} onChange={(event) => setTypecheckStatus(event.target.value as AgentExecutionBuildStatus)} options={["passed", "failed", "not-applicable"].map((value) => ({ label: value, value }))} />
                </label>
              </div>
            </div>
          ) : null}

          {resultType === "review" ? (
            <div className="grid gap-4 rounded-md border bg-background p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge className={decisionBadgeClass(reviewDecision)}>{reviewDecision}</Badge>
                {parseWarning ? <Badge className="border-amber-200 bg-amber-50 text-amber-800">{parseWarning}</Badge> : null}
              </div>
              <label className="grid gap-2 text-sm font-medium">
                审核结论
                <Select value={reviewDecision} onChange={(event) => setReviewDecision(event.target.value as AgentExecutionReviewDecision)} options={["approved", "rejected", "needs-revision"].map((value) => ({ label: value, value }))} />
              </label>
              <p className="text-xs leading-6 text-muted-foreground">提交后只保存为“已有结论待确认”，不会直接改变任务状态。</p>
            </div>
          ) : null}

          <div className="grid min-w-0 gap-4 rounded-md border bg-background p-3 md:p-4">
            <label className="grid gap-2 text-sm font-medium">
              风险列表
              <Textarea value={risks} onChange={(event) => setRisks(event.target.value)} placeholder="每行一个风险；rejected 采纳后会生成复盘草稿" />
            </label>
            <label className="grid gap-2 text-sm font-medium">
              建议 / 修复要求 / 通过条件
              <Textarea value={suggestions} onChange={(event) => setSuggestions(event.target.value)} />
            </label>
          </div>

          <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-center">
            <Button className="min-h-11 w-full md:min-h-0 md:w-auto" onClick={submitResult} disabled={!task || !runtime || !summary.trim()}>
              提交执行结果
            </Button>
            {savedMessage ? <span className="text-sm text-muted-foreground">{savedMessage}</span> : null}
          </div>
        </div>
      </CardContent>

      <CardContent className="grid gap-4 border-t pt-5">
        <div>
          <div className="text-sm font-semibold">本地兼容层：御史结论采纳</div>
          <p className="mt-1 text-xs text-muted-foreground">这里的采纳/改判只流转 localStorage Task；不会 finalize Court Board，权威终态仍走受控服务端 finalization。</p>
        </div>
        {pendingReviewResults.length === 0 ? (
          <div className="rounded-md border bg-background p-4 text-sm text-muted-foreground">暂无待确认的御史台终审结论。</div>
        ) : null}
        {pendingReviewResults.map((result) => {
          const decision = normalizeDecision(result.reviewDecision)
          const isRejected = decision === "rejected"
          const isNeedsRevision = decision === "needs-revision"
          return (
            <div key={result.id} className="grid min-w-0 gap-3 rounded-md border bg-background p-3 md:p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">{result.runtimeName}</Badge>
                <Badge className={decisionBadgeClass(decision)}>{decision}</Badge>
                <Badge variant="outline">已有结论待确认</Badge>
                {result.parseWarning ? <Badge className="border-amber-200 bg-amber-50 text-amber-800">{result.parseWarning}</Badge> : null}
                <span className="text-xs text-muted-foreground">{result.createdAt}</span>
              </div>
              <div className="font-medium">{getTaskTitle(result.taskId)}</div>
              <p className="text-sm leading-6 text-muted-foreground">{result.summary}</p>
              {result.risks?.length ? (
                <div className="grid gap-1 text-sm">
                  <div className="font-medium">风险</div>
                  {result.risks.map((risk) => (
                    <div key={risk}>- {risk}</div>
                  ))}
                </div>
              ) : null}
              {result.suggestions?.length ? (
                <div className="grid gap-1 text-sm">
                  <div className="font-medium">建议</div>
                  {result.suggestions.map((suggestion) => (
                    <div key={suggestion}>- {suggestion}</div>
                  ))}
                </div>
              ) : null}
              <details className="rounded-md border bg-muted/30 p-3 text-xs leading-6">
                <summary className="cursor-pointer font-medium">查看御史台原文</summary>
                <pre className="mt-3 max-h-64 max-w-full overflow-x-auto whitespace-pre-wrap break-words">{result.details}</pre>
              </details>

              {isNeedsRevision ? (
                <label className="grid gap-2 text-sm font-medium md:max-w-sm">
                  needs-revision 采纳后状态
                  <Select
                    value={revisionAction}
                    onChange={(event) => setRevisionAction(event.target.value as RevisionAction)}
                    options={[
                      { label: "保持待审核", value: "keep-review" },
                      { label: "退回执行中", value: "return-execution" },
                    ]}
                  />
                </label>
              ) : null}

              <div className="grid min-w-0 gap-3 rounded-md border p-3">
                <div className="text-sm font-medium">人工改判入口</div>
                <div className="grid gap-3 md:grid-cols-[220px_1fr]">
                  <Select value={overrideDecision} onChange={(event) => setOverrideDecision(event.target.value as AgentExecutionReviewDecision)} options={["approved", "rejected", "needs-revision"].map((value) => ({ label: value, value }))} />
                  <Input value={overrideReason} onChange={(event) => setOverrideReason(event.target.value)} placeholder="改判原因，会记录原结论与人工决定的差异" />
                </div>
              </div>

              <div className="flex flex-col gap-2 md:flex-row md:flex-wrap">
                <Button className="min-h-11 w-full md:min-h-0 md:w-auto" onClick={() => acceptReviewResult(result, decision, false)}>采纳到本地任务状态</Button>
                <Button className="min-h-11 w-full md:min-h-0 md:w-auto" variant="outline" onClick={() => acceptReviewResult(result, overrideDecision, true)}>
                  人工改判（仅本地）
                </Button>
                {isRejected ? <span className="text-xs leading-9 text-muted-foreground">采纳 rejected 会自动生成复盘草稿，可去复盘中心完善。</span> : null}
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}
