import type { AgentExecutionResult, AgentExecutionReviewDecision, AgentRuntime, LocalTaskReview, Task, TaskStatus } from "@/lib/types"

export function createExecutionResultId(taskId: string, officialId: string) {
  return `EXEC-${taskId}-${officialId}-${Date.now()}`
}

export function nowLabel() {
  const date = new Date()
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function resultTypeFromRuntime(runtime: AgentRuntime): AgentExecutionResult["resultType"] {
  if (runtime.executionType === "coordination") return "planning"
  return runtime.executionType
}

export function growthDeltaFromExecution(result: AgentExecutionResult) {
  if (result.resultType === "implementation") return 10
  if (result.resultType === "analysis") return 6
  if (result.resultType === "planning") return 6
  if (result.resultType === "review") {
    if (result.reviewDecision === "approved") return 5
    if (result.reviewDecision === "needs-revision") return 2
    if (result.reviewDecision === "rejected") return 1
  }
  return 0
}

function extractSection(output: string, names: string[]) {
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
  const pattern = new RegExp(`(?:^|\\n)\\s*(?:#{1,6}\\s*)?(?:${escaped})\\s*[:：]?\\s*\\n?([\\s\\S]*?)(?=\\n\\s*(?:#{1,6}\\s*)?(?:结论|Conclusion|主要依据|风险|Risks?|建议|Suggestions?|必须修复|通过条件|$))`, "i")
  const match = output.match(pattern)
  return match?.[1]?.trim() ?? ""
}

function extractList(section: string) {
  return section
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*•\d.、]+/, "").trim())
    .filter((line) => line.length > 0)
    .slice(0, 8)
}

function detectReviewDecision(output: string): AgentExecutionReviewDecision | undefined {
  const text = output.toLowerCase()
  const hasRejected = /\brejected\b|不通过|拒绝|驳回|必须修复|不能通过/.test(text)
  const hasNeedsRevision = /\bneeds[-\s]?revision\b|需要修订|需要修改|待修订|需修改|需修复|needs revision/.test(text)
  const hasApproved = /\bapproved\b|通过|可通过|同意/.test(text)

  if (hasRejected) return "rejected"
  if (hasNeedsRevision) return "needs-revision"
  if (hasApproved) return "approved"
  return undefined
}

export function parseLegacyReviewResult(output: string) {
  const details = output.trim()
  const reviewDecision = detectReviewDecision(details)
  const conclusionSection = extractSection(details, ["结论", "Conclusion"])
  const risksSection = extractSection(details, ["风险列表", "风险", "Risks", "Risk"])
  const suggestionsSection = extractSection(details, ["建议修复项", "建议", "Suggestions", "必须修复项", "通过条件"])
  const risks = extractList(risksSection)
  const suggestions = extractList(suggestionsSection)
  const summarySource = conclusionSection || details.split(/\r?\n/).find((line) => line.trim().length > 0) || "御史台终审结果待人工核读。"

  return {
    reviewDecision,
    summary: summarySource.slice(0, 180),
    risks,
    suggestions,
    details,
    parseWarning: reviewDecision ? undefined : "解析失败，请人工核读原文。",
  }
}

/** @deprecated Legacy Markdown/localStorage compatibility only. New review-run output uses parseReviewVerdict(). */
export function parseClaudeReviewResult(output: string) {
  return parseLegacyReviewResult(output)
}

export function nextTaskStatusFromExecution(result: AgentExecutionResult): TaskStatus | null {
  if (result.resultType === "implementation") return "待审核"
  if (result.resultType === "review" && result.reviewDecision === "approved") return "已完成"
  if (result.resultType === "review" && result.reviewDecision === "rejected") return "已驳回"
  return null
}

export function appendExecutionToTask(task: Task, result: AgentExecutionResult): Task {
  const nextStatus = nextTaskStatusFromExecution(result) ?? task.status
  const executionLog = Array.isArray(task.executionLog) ? task.executionLog : []

  return {
    ...task,
    status: nextStatus,
    executionLog: [...executionLog, `${result.createdAt} ${result.runtimeName} 回填结果：${result.summary}`],
    reviewResult: result.reviewDecision ? `reviewDecision: ${result.reviewDecision}` : task.reviewResult || result.summary,
  }
}

export function applyAcceptedReviewDecision(
  task: Task,
  decision: AgentExecutionReviewDecision,
  revisionAction: "keep-review" | "return-execution" = "keep-review",
): Task {
  const executionLog = Array.isArray(task.executionLog) ? task.executionLog : []
  const nextStatus =
    decision === "approved"
      ? ("已完成" as TaskStatus)
      : decision === "rejected"
        ? ("已驳回" as TaskStatus)
        : revisionAction === "return-execution"
          ? ("执行中" as TaskStatus)
          : task.status

  return {
    ...task,
    status: nextStatus,
    executionLog: [...executionLog, `${nowLabel()} 中书令采纳御史台终审结论：${decision}`],
    reviewResult: `reviewDecision: ${decision}`,
  }
}

export function createReviewFromRejectedExecution(result: AgentExecutionResult, task: Task): LocalTaskReview | null {
  if (result.resultType !== "review" || result.reviewDecision !== "rejected") {
    return null
  }

  return {
    id: `LOCAL-REVIEW-${Date.now()}`,
    taskId: result.taskId,
    projectId: task.projectId,
    title: `${task.title} 执行结果复盘`,
    reason: result.risks?.join("；") || result.summary || "御史台驳回，需要补充复盘原因。",
    improvement: result.suggestions?.join("；") || "根据审核意见补充修复要求和通过条件。",
    relatedAgents: [task.ownerId, task.reviewerId, result.officialId].filter(Boolean),
    createdAt: result.createdAt,
    canConvertToRule: true,
    sourceExecutionResultId: result.id,
    sourceReviewDecision: result.reviewDecision,
    sourceReviewRisks: result.risks ?? [],
    draftStatus: "draft",
  }
}

export function calculateExecutionHealth(results: AgentExecutionResult[]) {
  const reviewResults = results.filter((result) => result.resultType === "review")
  const approved = reviewResults.filter((result) => result.reviewDecision === "approved").length
  const rejected = reviewResults.filter((result) => result.reviewDecision === "rejected").length
  const needsRevision = reviewResults.filter((result) => result.reviewDecision === "needs-revision").length

  return {
    total: results.length,
    approved,
    rejected,
    needsRevision,
    passRate: reviewResults.length === 0 ? 0 : Math.round((approved / reviewResults.length) * 100),
    rejectRate: reviewResults.length === 0 ? 0 : Math.round((rejected / reviewResults.length) * 100),
  }
}
