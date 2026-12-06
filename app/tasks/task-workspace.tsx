"use client"

import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import { Send, Star } from "lucide-react"
import { DataTable } from "@/components/data-table"
import { StatusBadge } from "@/components/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { fetchCourtBoardItems, fetchProjectDiff, migrateLegacyCourtBoardItems, upsertCourtBoardItem } from "@/lib/court-board-api"
import {
  getLocalMeritRecords,
  getLocalExecutionResults,
  getLocalReviews,
  getLocalTasks,
  getTaskRatings,
  saveLocalMeritRecords,
  saveLocalReviews,
  saveLocalTasks,
  saveTaskRating,
} from "@/lib/local-store"
import { generatePromptPack } from "@/lib/prompt-generator"
import { isPublishDryRunEligible } from "@/lib/publish/records"
import { isReviewerRuntime } from "@/lib/review/reviewer-runtime"
import { recommendTaskRoute } from "@/lib/task-routing"
import { explainTaskSurfaceStatus, linkedCourtBoardItems, resolveTaskSurfaceProvenance } from "@/lib/task-authority-surface"
import type { AgentConnectorStatus, AgentExecutionResult, AgentRuntime, CourtBoardItem, FinalReviewDiffInput, LocalMeritRecord, LocalTaskReview, Official, Project, RiskLevel, RuleRecord, Task, TaskPriority, TaskReview, TaskStatus } from "@/lib/types"
import { AgentRunPanel } from "./agent-run-panel"
import { PublishDryRunPanel } from "./publish-dry-run-panel"

type TaskWorkspaceProps = {
  initialTasks: Task[]
  projects: Project[]
  officials: Official[]
  runtimes: AgentRuntime[]
  connectorStatuses: AgentConnectorStatus[]
  rules: RuleRecord[]
  reviews: TaskReview[]
  initialCourtBoardItems: CourtBoardItem[]
  focusTaskId?: string
}

type RejectDraft = {
  taskId: string
  reason: string
  improvement: string
}

function nowLabel() {
  const date = new Date()
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function dateOnlyAfter(days: number) {
  const date = new Date()
  date.setDate(date.getDate() + days)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function createLocalId(prefix: string) {
  return `${prefix}-${Date.now()}`
}

function getExecutionLog(task: Task) {
  return Array.isArray(task.executionLog) ? task.executionLog : []
}

function inferRiskLevel(priority: TaskPriority, text: string): RiskLevel {
  if (priority === "紧急" || ["风险", "权限", "安全", "认证"].some((keyword) => text.includes(keyword))) {
    return "高"
  }

  return priority === "高" ? "中" : "低"
}

function nextStatusAction(status: TaskStatus) {
  switch (status) {
    case "待执行":
      return { label: "开始执行", nextStatus: "执行中" as TaskStatus, log: "任务开始执行" }
    case "执行中":
      return { label: "提交审核", nextStatus: "待审核" as TaskStatus, log: "提交御史台审核" }
    case "已完成":
      return { label: "归档", nextStatus: "已归档" as TaskStatus, log: "任务归档" }
    case "已驳回":
      return { label: "归档", nextStatus: "已归档" as TaskStatus, log: "驳回任务归档" }
    default:
      return null
  }
}

export function TaskWorkspace({ initialTasks, projects, officials, runtimes, connectorStatuses, rules, reviews, initialCourtBoardItems, focusTaskId }: TaskWorkspaceProps) {
  const [localTasks, setLocalTasks] = useState<Task[]>([])
  const [loaded, setLoaded] = useState(false)
  const [title, setTitle] = useState("修复页面 Bug 并检查风险")
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "")
  const [description, setDescription] = useState("移动端页面存在状态展示问题，需要先修复代码并交给御史台审查。")
  const [priority, setPriority] = useState<TaskPriority>("高")
  const [rejectDraft, setRejectDraft] = useState<RejectDraft | null>(null)
  const [taskRatings, setTaskRatings] = useState<Record<string, number>>({})
  const [finalReviewDiff, setFinalReviewDiff] = useState<FinalReviewDiffInput | null>(null)
  const [finalReviewDiffLoading, setFinalReviewDiffLoading] = useState(false)
  const [finalReviewDiffError, setFinalReviewDiffError] = useState<string | null>(null)
  const [executionResults, setExecutionResults] = useState<AgentExecutionResult[]>([])
  const [boardMessage, setBoardMessage] = useState<string | null>(null)
  const [courtBoardItems, setCourtBoardItems] = useState<CourtBoardItem[]>(initialCourtBoardItems)

  useEffect(() => {
    setLocalTasks(getLocalTasks())
    setExecutionResults(getLocalExecutionResults())
    setLoaded(true)
  }, [initialCourtBoardItems])

  useEffect(() => {
    let cancelled = false

    async function loadCourtBoardItems() {
      try {
        const migratedItems = await migrateLegacyCourtBoardItems()
        const latestItems = migratedItems ?? (await fetchCourtBoardItems())
        if (!cancelled) setCourtBoardItems(latestItems)
      } catch {
        if (!cancelled) setCourtBoardItems(initialCourtBoardItems)
      }
    }

    void loadCourtBoardItems()

    return () => {
      cancelled = true
    }
  }, [initialCourtBoardItems])
  
  useEffect(() => {
    const ratings = getTaskRatings()
    const map: Record<string, number> = {}
    ratings.forEach((r) => { map[r.taskId] = r.score })
    setTaskRatings(map)
  }, [])

  useEffect(() => {
    if (loaded) {
      saveLocalTasks(localTasks)
    }
  }, [loaded, localTasks])

  const recommendation = useMemo(() => recommendTaskRoute(title, description), [title, description])
  const tasks = useMemo(() => {
    const map = new Map(initialTasks.map((task) => [task.id, task]))
    localTasks.forEach((task) => map.set(task.id, task))
    return Array.from(map.values())
  }, [initialTasks, localTasks])
  const localTaskIds = useMemo(() => new Set(localTasks.map((task) => task.id)), [localTasks])
  const focusedTask = focusTaskId ? tasks.find((task) => task.id === focusTaskId) : undefined
  const displayTasks = useMemo(
    () => focusTaskId
      ? tasks.toSorted((left, right) => Number(right.id === focusTaskId) - Number(left.id === focusTaskId))
      : tasks,
    [focusTaskId, tasks],
  )
  const getProjectName = (lookupProjectId: string) => projects.find((project) => project.id === lookupProjectId)?.name ?? lookupProjectId
  const getOfficialName = useCallback(
    (officialId: string) => {
      const official = officials.find((candidate) => candidate.id === officialId)
      return official ? (official.titleEn ? `${official.titleEn} · ${official.name}` : official.name) : officialId
    },
    [officials],
  )
  const getTaskBoardItems = (taskId: string) => linkedCourtBoardItems(taskId, courtBoardItems)
  const getFinalReviewStatus = (lookupTaskId: string) => {
    const reviewResult = executionResults.find((result) => result.taskId === lookupTaskId && result.resultType === "review")
    if (!reviewResult) return { label: "待终审", className: "border-border bg-background" }
    if ((reviewResult.confirmationStatus ?? "pending") === "pending") return { label: "已有结论待确认", className: "border-amber-200 bg-amber-50 text-amber-800" }
    return { label: "已回填", className: "border-emerald-200 bg-emerald-50 text-emerald-700" }
  }
  const recommendedRuntime = runtimes.find((item) => item.officialId === recommendation.ownerId)
  const recommendedConnector = connectorStatuses.find((item) => item.officialId === recommendation.ownerId)
  const isFinalReviewPrompt = isReviewerRuntime(recommendedRuntime)
  const hasFinalReviewDiff = !finalReviewDiffError && Boolean(finalReviewDiff?.unifiedDiff?.trim())

  useEffect(() => {
    if (!isFinalReviewPrompt || !projectId) {
      setFinalReviewDiff(null)
      setFinalReviewDiffError(null)
      setFinalReviewDiffLoading(false)
      return
    }

    let cancelled = false
    setFinalReviewDiff(null)
    setFinalReviewDiffError(null)
    setFinalReviewDiffLoading(true)
    fetchProjectDiff(projectId)
      .then((data) => {
        if (!cancelled) setFinalReviewDiff(data)
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const message = error instanceof Error ? error.message : "任务页无法读取项目 diff。"
          setFinalReviewDiffError(message)
          setFinalReviewDiff({
            projectId,
            changedFiles: [],
            diffStat: "Git diff 读取失败。",
            truncated: false,
            warnings: [message],
          })
        }
      })
      .finally(() => {
        if (!cancelled) setFinalReviewDiffLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [isFinalReviewPrompt, projectId])

  const promptPack = useMemo(() => {
    const runtime = recommendedRuntime
    const project = projects.find((item) => item.id === projectId) ?? projects[0]
    if (!runtime || !project) return null

    return generatePromptPack({
      task: {
        id: "DRAFT-TASK",
        projectId,
        title,
        description,
        priority,
        ownerId: recommendation.ownerId,
        reviewerId: recommendation.reviewerId,
        status: "待分配",
        createdAt: dateOnlyAfter(0),
        dueAt: dateOnlyAfter(priority === "紧急" ? 2 : 7),
        executionLog: [],
        reviewResult: "尚未提交审核",
        riskLevel: inferRiskLevel(priority, `${title} ${description}`),
      },
      project,
      runtime,
      rules,
      reviews,
      routingResult: recommendation,
      ownerName: getOfficialName(recommendation.ownerId),
      reviewerName: getOfficialName(recommendation.reviewerId),
      finalReviewDiff: isFinalReviewPrompt ? finalReviewDiff ?? undefined : undefined,
      workSummary: "任务中心生成的御史台终审 Prompt。请以 Git diff 为主数据源进行只读审查。",
      growthContext: ["这是本地生成 Prompt Pack，不会自动调用 Agent。", "请复制后交给对应工作台执行。"],
    })
  }, [description, finalReviewDiff, isFinalReviewPrompt, projectId, projects, priority, recommendation, reviews, rules, recommendedRuntime, title, getOfficialName])

  function updateLocalTask(taskId: string, updater: (task: Task) => Task) {
    setLocalTasks((current) => current.map((task) => (task.id === taskId ? updater(task) : task)))
  }

  function appendLog(task: Task, log: string): Task {
    return {
      ...task,
      executionLog: [...getExecutionLog(task), `${nowLabel()} ${log}`],
    }
  }

  function handleDispatch() {
    const text = `${title} ${description}`
    const newTask: Task = {
      id: createLocalId("LOCAL-TASK"),
      projectId,
      title,
      description,
      priority,
      ownerId: recommendation.ownerId,
      reviewerId: recommendation.reviewerId,
      status: "待执行",
      createdAt: dateOnlyAfter(0),
      dueAt: dateOnlyAfter(priority === "紧急" ? 2 : 7),
      executionLog: [`${nowLabel()} 确认派发，进入待执行`],
      reviewResult: "尚未提交审核",
      riskLevel: inferRiskLevel(priority, text),
    }

    setLocalTasks((current) => [...current, newTask])
  }

  function generateMeritRecords(task: Task) {
    const existing = getLocalMeritRecords()
    if (existing.some((record) => record.taskId === task.id)) {
      return
    }

    const ownerContribution = 10 + (task.priority === "紧急" ? 5 : 0)
    const reviewerContribution = 4 + (task.riskLevel === "高" ? 3 : 0)
    const createdAt = nowLabel()
    const records: LocalMeritRecord[] = [
      {
        id: createLocalId("LOCAL-MERIT-OWNER"),
        taskId: task.id,
        taskTitle: task.title,
        projectId: task.projectId,
        officialId: task.ownerId,
        role: "负责人",
        contribution: ownerContribution,
        reason: task.priority === "紧急" ? "审核通过，负责人获得基础贡献；紧急任务额外加成。" : "审核通过，负责人获得基础贡献。",
        createdAt,
      },
      {
        id: createLocalId("LOCAL-MERIT-REVIEWER"),
        taskId: task.id,
        taskTitle: task.title,
        projectId: task.projectId,
        officialId: task.reviewerId,
        role: "审核人",
        contribution: reviewerContribution,
        reason: task.riskLevel === "高" ? "审核通过，审核人获得基础贡献；高风险任务额外加成。" : "审核通过，审核人获得基础贡献。",
        createdAt,
      },
    ]

    saveLocalMeritRecords([...existing, ...records])
  }

  function transitionTask(task: Task, nextStatus: TaskStatus, log: string) {
    if (task.status === "待审核" && nextStatus === "已完成") {
      generateMeritRecords({ ...task, status: nextStatus, reviewResult: "审核通过" })
    }

    updateLocalTask(task.id, (current) => {
      const updated = appendLog(
        {
          ...current,
          status: nextStatus,
          reviewResult: nextStatus === "已完成" ? "审核通过" : current.reviewResult,
        },
        log,
      )

      return updated
    })
  }

  function submitReject(task: Task) {
    if (!rejectDraft || rejectDraft.taskId !== task.id || !rejectDraft.reason.trim() || !rejectDraft.improvement.trim()) {
      return
    }

    const createdAt = nowLabel()
    const review: LocalTaskReview = {
      id: createLocalId("LOCAL-REVIEW"),
      taskId: task.id,
      projectId: task.projectId,
      title: `${task.title} 复盘`,
      reason: rejectDraft.reason.trim(),
      improvement: rejectDraft.improvement.trim(),
      relatedAgents: [task.ownerId, task.reviewerId],
      createdAt,
      canConvertToRule: true,
    }

    saveLocalReviews([...getLocalReviews(), review])
    updateLocalTask(task.id, (current) =>
      appendLog(
        {
          ...current,
          status: "已驳回",
          reviewResult: rejectDraft.reason.trim(),
        },
        "审核驳回",
      ),
    )
    setRejectDraft(null)
  }

  async function saveCourtBoardItem(item: CourtBoardItem) {
    try {
      const existed = courtBoardItems.some((boardItem) => boardItem.id === item.id)
      const nextItems = await upsertCourtBoardItem(item)
      setCourtBoardItems(nextItems)
      setBoardMessage(existed ? "已更新议事厅工单" : "已生成议事厅工单")
    } catch (error) {
      setBoardMessage(error instanceof Error ? error.message : "议事厅工单写入失败")
    }
    setTimeout(() => setBoardMessage(null), 2400)
  }

  function createBoardItemFromTask(task: Task, kind: "review" | "approval") {
    const createdAt = new Date().toISOString()
    const targetOfficialId = kind === "review" ? task.reviewerId : "secretariat"
    const boardItem: CourtBoardItem = {
      id: `BOARD-${task.id}-${kind.toUpperCase()}`,
      threadId: `THREAD-${task.id}`,
      fromOfficialId: "secretariat",
      toOfficialId: targetOfficialId,
      type: kind === "review" ? "review" : "escalation",
      projectId: task.projectId,
      status: "open",
      title: kind === "review" ? `审查任务：${task.title}` : `朱批任务：${task.title}`,
      body:
        kind === "review"
          ? `请审查任务 ${task.id} 的执行结果。重点核对风险、边界、验收证据和是否需要打回。`
          : `请中书令确认任务 ${task.id} 是否可以进入下一步；如涉及成本、对外发布或核心逻辑，请先朱批。`,
      linkedTaskId: task.id,
      nextAction: kind === "review" ? "御史台完成审查后回写结果或打回理由。" : "中书令给出通过、暂停、打回或继续派发的批示。",
      createdAt,
      updatedAt: createdAt,
    }

    void saveCourtBoardItem(boardItem)
  }

  return (
    <>
      {boardMessage ? (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {boardMessage}，可到“议事厅”查看。
        </div>
      ) : null}
      <Card className="min-w-0 border-amber-200 bg-amber-50/40">
        <CardHeader>
          <CardTitle>状态来源说明</CardTitle>
          <CardDescription>任务中心同时保留历史种子与浏览器本地兼容流程；它们的“状态”都不是 Court Board 权威治理状态。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm md:grid-cols-3">
          <div className="rounded-md border bg-background p-3">
            <Badge variant="outline">本地原型 / localStorage</Badge>
            <p className="mt-2 leading-6 text-muted-foreground">可在浏览器里流转；即使显示“已完成”，也不等于 Court Board done。</p>
          </div>
          <div className="rounded-md border bg-background p-3">
            <Badge variant="outline">历史种子 / data/tasks.json</Badge>
            <p className="mt-2 leading-6 text-muted-foreground">用于 legacy/演示兼容展示；历史状态不自动晋升为当前治理事实。</p>
          </div>
          <div className="rounded-md border bg-background p-3">
            <Badge variant="secondary">权威 Court Board</Badge>
            <p className="mt-2 leading-6 text-muted-foreground">只有右侧独立列中的 Court Board 记录代表当前治理状态；终态仍受服务端 finalization 约束。</p>
          </div>
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>任务派发</CardTitle>
          <CardDescription>基于本地规则推荐负责人和审核人，点击确认后写入 localStorage。</CardDescription>
        </CardHeader>
        <CardContent className="grid min-w-0 gap-4 md:grid-cols-[1.2fr_0.8fr] md:gap-5">
          <div className="grid gap-4">
            <label className="grid gap-2 text-sm font-medium">
              任务标题
              <Input value={title} onChange={(event) => setTitle(event.target.value)} />
            </label>
            <label className="grid gap-2 text-sm font-medium">
              所属项目
              <Select
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                options={projects.map((project) => ({ label: project.name, value: project.id }))}
              />
            </label>
            <label className="grid gap-2 text-sm font-medium">
              任务描述
              <Textarea value={description} onChange={(event) => setDescription(event.target.value)} />
            </label>
            <label className="grid gap-2 text-sm font-medium">
              优先级
              <Select
                value={priority}
                onChange={(event) => setPriority(event.target.value as TaskPriority)}
                options={["低", "中", "高", "紧急"].map((value) => ({ label: value, value }))}
              />
            </label>
          </div>

          <div className="rounded-lg border bg-background p-4">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Send aria-hidden="true" className="size-4" />
              推荐结果
            </div>
            <dl className="mt-4 grid gap-3 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-muted-foreground">负责人</dt>
                <dd className="font-medium">{getOfficialName(recommendation.ownerId)}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-muted-foreground">审核人</dt>
                <dd className="font-medium">{getOfficialName(recommendation.reviewerId)}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-muted-foreground">运行时</dt>
                <dd className="text-right font-medium">{recommendation.runtimeReason ?? "未绑定 Agent Runtime"}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-muted-foreground">翰林院研究</dt>
                <dd className="font-medium">{recommendation.needsResearch ? "需要" : "不需要"}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-muted-foreground">御史台强审查</dt>
                <dd className="font-medium">{recommendation.needsStrictReview ? "需要" : "常规审核"}</dd>
              </div>
            </dl>
            <Button className="mt-5 w-full" onClick={handleDispatch} disabled={!loaded || !title.trim() || !projectId}>
              {loaded ? "确认派发" : "加载本地任务中"}
            </Button>
          </div>
        </CardContent>

        <CardContent className="grid gap-3 border-t pt-4 md:grid-cols-3 md:gap-4 md:pt-5">
          <div className="rounded-lg border bg-background p-4">
            <div className="text-sm font-semibold">负责人推荐理由</div>
            <ul className="mt-3 grid gap-2 text-sm leading-6 text-muted-foreground">
              {recommendation.ownerReasons.map((reason) => (
                <li key={reason}>• {reason}</li>
              ))}
            </ul>
          </div>
          <div className="rounded-lg border bg-background p-4">
            <div className="text-sm font-semibold">审核人推荐理由</div>
            <ul className="mt-3 grid gap-2 text-sm leading-6 text-muted-foreground">
              {recommendation.reviewerReasons.map((reason) => (
                <li key={reason}>• {reason}</li>
              ))}
            </ul>
          </div>
          <div className="rounded-lg border bg-background p-4">
            <div className="text-sm font-semibold">任务适配依据</div>
            <div className="mt-3 flex flex-wrap gap-2">
              {(recommendation.matchedKeywords.length > 0 ? recommendation.matchedKeywords : ["未命中特定关键词"]).map((keyword) => (
                <Badge key={keyword} variant="secondary">
                  {keyword}
                </Badge>
              ))}
            </div>
            <div className="mt-4 grid gap-2 text-sm leading-6 text-muted-foreground">
              {recommendation.matchedRules.map((rule) => (
                <div key={rule} className="rounded-md bg-muted px-3 py-2">
                  {rule}
                </div>
              ))}
              {recommendation.runtimeProvider ? (
                <div className="rounded-md border bg-background px-3 py-2">
                  Agent Runtime：{recommendation.runtimeReason}
                </div>
              ) : null}
            </div>
          </div>
        </CardContent>

        <CardContent className="border-t pt-5">
          <div className="grid min-w-0 gap-3">
            <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-center md:justify-between">
              <div>
                <div className="text-sm font-semibold">Prompt Pack</div>
                <p className="mt-1 text-xs text-muted-foreground">本地生成，可复制到对应 Agent 工作台；不会自动调用模型。</p>
              </div>
              <Button
                size="sm"
                className="min-h-11 w-full md:min-h-0 md:w-auto"
                variant="outline"
                type="button"
                onClick={() => {
                  if (promptPack?.prompt) void navigator.clipboard?.writeText(promptPack.prompt)
                }}
                disabled={!promptPack}
              >
                复制 Prompt
              </Button>
            </div>
            {isFinalReviewPrompt ? (
              <div className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-950">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">御史台终审</Badge>
                  <Badge variant="secondary">{finalReviewDiffLoading ? "读取 Git diff 中" : finalReviewDiffError ? "Git diff 读取失败" : hasFinalReviewDiff ? "已包含 Git diff" : "暂无可用 Git diff"}</Badge>
                  {finalReviewDiff?.truncated ? <Badge variant="outline">已截断</Badge> : null}
                  <Badge variant="outline">变更文件 {finalReviewDiff?.changedFiles.length ?? 0}</Badge>
                </div>
                <pre className="mt-3 max-h-32 max-w-full overflow-x-auto whitespace-pre-wrap break-words text-xs leading-6">
                  {finalReviewDiff?.diffStat ?? "正在读取注册项目的 Git diff。"}
                </pre>
                {finalReviewDiff?.warnings?.length ? (
                  <div className="mt-3 grid gap-1 text-xs">
                    {finalReviewDiff.warnings.slice(0, 3).map((warning) => (
                      <div key={warning}>- {warning}</div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className="min-w-0 rounded-md border bg-muted/40 p-3 md:p-4">
              <div className="flex flex-wrap gap-2">
                {promptPack ? (
                  <>
                    <Badge variant="secondary">{promptPack.runtimeName}</Badge>
                    <Badge variant="outline">{promptPack.model}</Badge>
                    <Badge variant="outline">{promptPack.executionType}</Badge>
                  </>
                ) : (
                  <Badge variant="outline">未匹配 Runtime</Badge>
                )}
              </div>
              <pre className="mt-4 max-h-96 max-w-full overflow-x-auto whitespace-pre-wrap break-words text-xs leading-6 text-muted-foreground">
                {promptPack?.prompt ?? "当前推荐负责人尚未绑定 Agent Runtime，无法生成 Prompt Pack。"}
              </pre>
            </div>
            <AgentRunPanel
              promptPack={promptPack}
              runtime={recommendedRuntime}
              connectorStatus={recommendedConnector}
              recallTarget={{ taskId: promptPack?.taskId, ownerId: recommendation.ownerId, projectId }}
              diffIncluded={isFinalReviewPrompt ? hasFinalReviewDiff : undefined}
              diffTruncated={promptPack?.finalReviewDiffTruncated}
              changedFileCount={promptPack?.finalReviewChangedFileCount}
              diffStat={promptPack?.finalReviewDiffStat}
            />
          </div>
        </CardContent>
      </Card>

      {focusTaskId ? (
        <Card className="border-primary/30 bg-primary/5" id="task-focus">
          <CardHeader>
            <CardTitle>深链任务聚焦</CardTitle>
            <CardDescription>只按显式 taskId 聚焦任务中心记录；不会把本地/历史状态提升为 Court Board authority。</CardDescription>
          </CardHeader>
          <CardContent className="text-sm">
            {focusedTask ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs">{focusedTask.id}</span>
                <span className="font-medium">{focusedTask.title}</span>
                <Badge variant="outline">{resolveTaskSurfaceProvenance(focusedTask.id, localTaskIds.has(focusedTask.id)).label}</Badge>
              </div>
            ) : <span className="text-muted-foreground">当前服务端种子/已加载本地任务中没有该 taskId；不会创建替代记录。</span>}
          </CardContent>
        </Card>
      ) : null}

      <DataTable
        rows={displayTasks}
        getRowKey={(task) => task.id}
        columns={[
          {
            header: "编号",
            className: "min-w-44",
            cell: (task) => (
              <div className="flex flex-col gap-1">
                <span className="font-medium">{task.id}</span>
                {task.id.startsWith("LOCAL-TASK") ? <Badge variant="outline">本地新增</Badge> : null}
              </div>
            ),
          },
          {
            header: "来源",
            className: "min-w-56",
            cell: (task) => {
              const provenance = resolveTaskSurfaceProvenance(task.id, localTaskIds.has(task.id))
              return (
                <div className="grid gap-1">
                  <Badge variant="outline">{provenance.label}</Badge>
                  <span className="text-xs leading-5 text-muted-foreground">{provenance.detail}</span>
                </div>
              )
            },
          },
          { header: "所属项目", className: "min-w-40", cell: (task) => getProjectName(task.projectId) },
          { header: "任务名称", className: "min-w-64", cell: (task) => task.title },
          { header: "优先级", className: "min-w-24", cell: (task) => <StatusBadge value={task.priority} /> },
          { header: "负责人", className: "min-w-28", cell: (task) => getOfficialName(task.ownerId) },
          { header: "审核人", className: "min-w-28", cell: (task) => getOfficialName(task.reviewerId) },
          {
            header: "任务视图状态",
            className: "min-w-64",
            cell: (task) => {
              const provenance = resolveTaskSurfaceProvenance(task.id, localTaskIds.has(task.id))
              const status = explainTaskSurfaceStatus(task.status, provenance)
              return (
                <div className="grid gap-1">
                  <StatusBadge value={task.status} />
                  <span className="text-xs font-medium">{status.label}</span>
                  <span className="text-xs leading-5 text-muted-foreground">{status.authorityNote}</span>
                </div>
              )
            },
          },
          {
            header: "权威 Court Board",
            className: "min-w-56",
            cell: (task) => {
              const boardItems = getTaskBoardItems(task.id)
              const reviewItem = boardItems.find((item) => item.type === "review")
              const approvalItem = boardItems.find((item) => item.type === "escalation")

              if (!boardItems.length) {
                return (
                  <div className="grid gap-1">
                    <Badge variant="outline">无 Court Board 记录</Badge>
                    <span className="text-xs leading-5 text-muted-foreground">上列本地/历史状态不能视为 Board 治理事实。</span>
                  </div>
                )
              }

              return (
                <div className="grid gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    <Badge variant="secondary">权威记录 {boardItems.length} 条</Badge>
                    {boardItems.map((item) => (
                      <Badge key={item.id} variant="outline">{item.type}：{item.status}</Badge>
                    ))}
                  </div>
                  <Link className="text-xs font-medium underline underline-offset-4" href="/court-board">查看议事厅权威记录</Link>
                  {reviewItem ? <span className="text-xs text-muted-foreground">审查记录：{reviewItem.id}</span> : null}
                  {approvalItem ? <span className="text-xs text-muted-foreground">朱批记录：{approvalItem.id}</span> : null}
                </div>
              )
            },
          },
          {
            header: "终审回填",
            className: "min-w-36",
            cell: (task) => {
              const status = getFinalReviewStatus(task.id)
              return <Badge className={status.className}>{status.label}</Badge>
            },
          },
          { header: "风险", className: "min-w-24", cell: (task) => <StatusBadge value={task.riskLevel} /> },
          {
            header: "操作",
            className: "min-w-72",
            cell: (task) => {
              const action = nextStatusAction(task.status)
              const isLocal = task.id.startsWith("LOCAL-TASK")
              const rating = taskRatings[task.id]

              return (
                <div className="grid gap-2">
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" className="h-11 w-full md:h-9 md:w-auto" variant="outline" onClick={() => createBoardItemFromTask(task, "review")}>
                      写入议事厅审查工单
                    </Button>
                    <Button size="sm" className="h-11 w-full md:h-9 md:w-auto" variant="outline" onClick={() => createBoardItemFromTask(task, "approval")}>
                      写入议事厅朱批工单
                    </Button>
                    {action && isLocal ? (
                      <Button size="sm" className="h-11 w-full md:h-9 md:w-auto" variant="outline" onClick={() => transitionTask(task, action.nextStatus, action.log)}>
                        本地：{action.label}
                      </Button>
                    ) : null}
                    {task.status === "待审核" && isLocal ? (
                      <Button size="sm" className="h-11 w-full md:h-9 md:w-auto" variant="outline" onClick={() => transitionTask(task, "已完成", "审核通过")}>
                        本地模拟通过
                      </Button>
                    ) : null}
                    {task.status === "待审核" && isLocal ? (
                      <Button size="sm" className="h-11 w-full md:h-9 md:w-auto" variant="outline" onClick={() => setRejectDraft({ taskId: task.id, reason: "", improvement: "" })}>
                        本地模拟驳回
                      </Button>
                    ) : null}
                  </div>
                  {rejectDraft?.taskId === task.id ? (
                    <div className="grid gap-2 rounded-md border bg-background p-3">
                      <Input
                        placeholder="驳回原因"
                        value={rejectDraft.reason}
                        onChange={(event) => setRejectDraft({ ...rejectDraft, reason: event.target.value })}
                      />
                      <Textarea
                        placeholder="改进建议"
                        value={rejectDraft.improvement}
                        onChange={(event) => setRejectDraft({ ...rejectDraft, improvement: event.target.value })}
                      />
                      <div className="flex flex-col gap-2 md:flex-row">
                        <Button size="sm" className="h-11 w-full md:h-9 md:w-auto" onClick={() => submitReject(task)}>
                          提交驳回复盘
                        </Button>
                        <Button size="sm" className="h-11 w-full md:h-9 md:w-auto" variant="ghost" onClick={() => setRejectDraft(null)}>
                          取消
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  {/* ── Human Calibration: 1-5 star rating ── */}
                  {isLocal && task.status === "已完成" && (
                    <div className="flex items-center gap-1">
                      <span className="text-xs text-muted-foreground mr-1">评分:</span>
                      {[1, 2, 3, 4, 5].map((star) => (
                        <button
                          key={star}
                          type="button"
                          className="transition-colors hover:scale-110"
                          onClick={() => {
                            const newRating = { taskId: task.id, score: star, ratedAt: nowLabel() }
                            saveTaskRating(newRating)
                            setTaskRatings((prev) => ({ ...prev, [task.id]: star }))
                          }}
                        >
                          <Star
                            className={`size-4 ${star <= (rating ?? 0) ? "fill-amber-400 text-amber-400" : "text-muted-foreground/30"}`}
                          />
                        </button>
                      ))}
                      {rating && <span className="ml-1 text-xs text-amber-500 font-medium">{rating}/5</span>}
                    </div>
                  )}
                  {isPublishDryRunEligible(task.status) ? (
                    <PublishDryRunPanel task={task} />
                  ) : null}
                </div>
              )
            },
          },
          { header: "执行记录", className: "min-w-96", cell: (task) => getExecutionLog(task).join("；") || "暂无执行记录" },
          { header: "审核结果", className: "min-w-56", cell: (task) => task.reviewResult || "尚未提交审核" },
        ]}
      />
    </>
  )
}
