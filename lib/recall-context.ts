import { promises as fs } from "node:fs"
import path from "node:path"

import agentProfiles from "@/data/agent_profiles.json"
import decisionLog from "@/data/decision_log.json"
import rules from "@/data/rules.json"
import taskReviews from "@/data/task_reviews.json"
import tasks from "@/data/tasks.json"

export type RecallContext = {
  agentId: string
  taskId?: string
  projectId?: string
  currentTask?: unknown
  courtBoardMemory: unknown[]
  recentDecisions: unknown[]
  activeRules: unknown[]
  recentLessons: unknown[]
  agentProfile?: unknown
  warnings: string[]
}

type RecallParams = {
  agentId: string
  taskId?: string
  projectId?: string
}

type RecordLike = Record<string, unknown>

const MAX_ITEMS = 5
const COURT_BOARD_API_PATH = "/api/court-board"

function asRecord(value: unknown): RecordLike | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordLike) : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function normalizeText(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

function projectMatches(record: RecordLike, projectId?: string) {
  if (!projectId) return true
  const project = normalizeText(record.project).toLowerCase()
  const recordProjectId = normalizeText(record.projectId).toLowerCase()
  const target = projectId.toLowerCase()
  return project === target || recordProjectId === target
}

function taskMatches(record: RecordLike, taskId?: string) {
  if (!taskId) return true
  return normalizeText(record.taskId) === taskId || normalizeText(record.linkedTaskId) === taskId || normalizeText(record.id) === taskId
}

function byRecentDate(a: unknown, b: unknown) {
  const left = asRecord(a)
  const right = asRecord(b)
  const leftDate = normalizeText(left?.updatedAt ?? left?.reviewedAt ?? left?.createdAt ?? left?.time)
  const rightDate = normalizeText(right?.updatedAt ?? right?.reviewedAt ?? right?.createdAt ?? right?.time)
  return rightDate.localeCompare(leftDate)
}

function pickFields(record: RecordLike, fields: string[]) {
  return Object.fromEntries(fields.filter((field) => record[field] !== undefined).map((field) => [field, record[field]]))
}

function summarizeCourtBoardItem(item: unknown) {
  const record = asRecord(item)
  if (!record) return item
  return pickFields(record, [
    "id",
    "threadId",
    "type",
    "status",
    "project",
    "projectId",
    "title",
    "body",
    "linkedTaskId",
    "nextAction",
    "updatedAt",
    "comments",
  ])
}

function summarizeDecision(decision: unknown) {
  const record = asRecord(decision)
  if (!record) return decision
  return pickFields(record, ["id", "time", "projectId", "decision", "reason", "affectedProjects", "affectedAgents", "impact"])
}

function summarizeRule(rule: unknown) {
  const record = asRecord(rule)
  if (!record) return rule
  return pickFields(record, ["id", "title", "reason", "appliesTo", "severity", "status", "sourceReviewId"])
}

function summarizeLesson(review: unknown) {
  const record = asRecord(review)
  if (!record) return review
  return pickFields(record, [
    "id",
    "taskId",
    "projectId",
    "ownerId",
    "reviewerId",
    "result",
    "summary",
    "failureReasons",
    "lessons",
    "nextWarnings",
    "reason",
    "improvement",
    "reviewedAt",
  ])
}

function findCurrentTask(taskId?: string) {
  if (!taskId) return undefined
  return asArray(tasks).find((task) => {
    const record = asRecord(task)
    return record ? normalizeText(record.id) === taskId : false
  })
}

function findAgentProfile(agentId: string) {
  const profile = asArray(agentProfiles).find((item) => {
    const record = asRecord(item)
    return record ? normalizeText(record.officialId) === agentId || normalizeText(record.agentId) === agentId : false
  })
  const record = asRecord(profile)
  if (!record) return undefined
  return pickFields(record, ["officialId", "agentId", "bestFor", "notFor", "capabilities", "recentEvaluation"])
}

function getConfiguredBaseUrl() {
  return (
    process.env.DCOS_BASE_URL ??
    process.env.NEXT_PUBLIC_DCOS_BASE_URL ??
    process.env.NEXT_PUBLIC_APP_URL ??
    process.env.VERCEL_URL
  )
}

function toAbsoluteCourtBoardUrl(projectId?: string) {
  const baseUrl = getConfiguredBaseUrl()
  if (!baseUrl) return undefined

  const normalizedBaseUrl = baseUrl.startsWith("http://") || baseUrl.startsWith("https://") ? baseUrl : `https://${baseUrl}`
  const url = new URL(COURT_BOARD_API_PATH, normalizedBaseUrl)
  if (projectId) url.searchParams.set("project", projectId)
  return url
}

async function readCourtBoardJson() {
  const filePath = path.join(process.cwd(), "data", "court_board.json")
  const raw = await fs.readFile(filePath, "utf8")
  return JSON.parse(raw) as unknown[]
}

async function loadCourtBoardMemoryWithWarnings(params: {
  projectId?: string
  taskId?: string
}): Promise<{ items: unknown[]; warnings: string[] }> {
  const warnings: string[] = []
  const url = toAbsoluteCourtBoardUrl(params.projectId)
  let items: unknown[] | undefined

  if (url && typeof fetch === "function") {
    try {
      const response = await fetch(url, { method: "GET", cache: "no-store" })
      if (!response.ok) {
        warnings.push(`/api/court-board GET failed with ${response.status}; fallback read data/court_board.json as readonly.`)
      } else {
        const payload = (await response.json()) as unknown
        const record = asRecord(payload)
        items = asArray(record?.items)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown fetch error"
      warnings.push(`/api/court-board GET unavailable (${message}); fallback read data/court_board.json as readonly.`)
    }
  } else {
    warnings.push("No configured DCOS base URL for /api/court-board GET; fallback read data/court_board.json as readonly.")
  }

  if (!items) {
    items = await readCourtBoardJson()
  }

  const filteredItems = items
    .filter((item) => {
      const record = asRecord(item)
      return record ? projectMatches(record, params.projectId) && taskMatches(record, params.taskId) : false
    })
    .sort(byRecentDate)
    .slice(0, MAX_ITEMS)
    .map(summarizeCourtBoardItem)

  return { items: filteredItems, warnings }
}

export async function getCourtBoardMemory(params: { projectId?: string; taskId?: string }): Promise<unknown[]> {
  const result = await loadCourtBoardMemoryWithWarnings(params)
  return result.items
}

export function getRecentDecisions(projectId?: string): unknown[] {
  return asArray(decisionLog)
    .filter((decision) => {
      const record = asRecord(decision)
      if (!record || !projectId) return Boolean(record)

      const affectedProjects = asArray(record.affectedProjects).map((project) => normalizeText(project).toLowerCase())
      return projectMatches(record, projectId) || affectedProjects.includes(projectId.toLowerCase())
    })
    .sort(byRecentDate)
    .slice(0, MAX_ITEMS)
    .map(summarizeDecision)
}

export function getActiveRules(agentId?: string, projectId?: string): unknown[] {
  const targetAgent = agentId?.toLowerCase()
  const targetProject = projectId?.toLowerCase()

  return asArray(rules)
    .filter((rule) => {
      const record = asRecord(rule)
      if (!record || normalizeText(record.status).toLowerCase() !== "active") return false

      const searchableText = [
        normalizeText(record.id),
        normalizeText(record.title),
        normalizeText(record.reason),
        ...asArray(record.appliesTo).map(normalizeText),
      ]
        .join(" ")
        .toLowerCase()

      const agentMatched = targetAgent ? searchableText.includes(targetAgent) : true
      const projectMatched = targetProject ? searchableText.includes(targetProject) : true
      return agentMatched || projectMatched || (!targetAgent && !targetProject)
    })
    .slice(0, MAX_ITEMS)
    .map(summarizeRule)
}

function getRecentLessons(params: { agentId: string; taskId?: string; projectId?: string }) {
  return asArray(taskReviews)
    .filter((review) => {
      const record = asRecord(review)
      if (!record) return false

      const agentMatched =
        normalizeText(record.ownerId) === params.agentId ||
        normalizeText(record.reviewerId) === params.agentId ||
        asArray(record.agentImpact).some((impact) => {
          const impactRecord = asRecord(impact)
          return impactRecord ? normalizeText(impactRecord.officialId) === params.agentId : false
        })

      return (agentMatched || !params.agentId) && projectMatches(record, params.projectId) && taskMatches(record, params.taskId)
    })
    .sort(byRecentDate)
    .slice(0, MAX_ITEMS)
    .map(summarizeLesson)
}

export async function loadRecallContext(params: RecallParams): Promise<RecallContext> {
  const warnings: string[] = []
  const courtBoardMemory = await loadCourtBoardMemoryWithWarnings({
    projectId: params.projectId,
    taskId: params.taskId,
  })
  warnings.push(...courtBoardMemory.warnings)

  if (params.projectId) {
    warnings.push("v0 uses loose projectId/project matching only; no project field governance or migration is performed.")
  }

  warnings.push("rules.json has no project field; v0 uses coarse active/appliesTo/agentId/keyword filtering.")

  return {
    agentId: params.agentId,
    taskId: params.taskId,
    projectId: params.projectId,
    currentTask: findCurrentTask(params.taskId),
    courtBoardMemory: courtBoardMemory.items,
    recentDecisions: getRecentDecisions(params.projectId),
    activeRules: getActiveRules(params.agentId, params.projectId),
    recentLessons: getRecentLessons(params),
    agentProfile: findAgentProfile(params.agentId),
    warnings,
  }
}

const PROMPT_MAX_LENGTH = 3000
const LIST_PREVIEW_LIMIT = 3

export function truncateText(value: unknown, maxLength = 160): string {
  const text = normalizeText(value).replace(/\s+/g, " ").trim()
  if (!text) return ""
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

function formatArrayText(value: unknown, maxLength = 140): string {
  const items = asArray(value).map((item) => truncateText(item, maxLength)).filter(Boolean)
  return truncateText(items.join("、"), maxLength)
}

function firstText(record: RecordLike, fields: string[], maxLength = 160): string {
  for (const field of fields) {
    const value = record[field]
    const text = Array.isArray(value) ? formatArrayText(value, maxLength) : truncateText(value, maxLength)
    if (text) return text
  }
  return ""
}

function compactParts(parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => Boolean(part)).join(" | ")
}

function formatList<T>(items: T[], formatter: (item: T, index: number) => string, ordered = false): string {
  if (items.length === 0) return "- 暂无"

  const visibleItems = items.slice(0, LIST_PREVIEW_LIMIT)
  const lines = visibleItems.map((item, index) => `${ordered ? `${index + 1}.` : "-"} ${formatter(item, index)}`)
  const hiddenCount = items.length - visibleItems.length
  if (hiddenCount > 0) {
    lines.push(`${ordered ? `${visibleItems.length + 1}.` : "-"} 另 ${hiddenCount} 条未展开（formatter v0 控制总长度）`)
  }
  return lines.join("\n")
}

export function formatTaskSummary(task: unknown, fallback: { taskId?: string; projectId?: string }): string {
  const record = asRecord(task)
  if (!record) {
    return `- 工单：${fallback.taskId ?? "未指定"} | 项目：${fallback.projectId ?? "未指定"} | 状态：暂无`
  }

  const id = firstText(record, ["id", "taskId"]) || fallback.taskId || "未指定"
  const title = firstText(record, ["title", "name"], 120)
  const projectId = firstText(record, ["projectId", "project"], 80) || fallback.projectId
  const status = firstText(record, ["status"], 80)
  const risk = firstText(record, ["risk", "riskLevel", "priority"], 80)
  const owner = firstText(record, ["ownerId", "assigneeId", "assignedTo", "owner"], 80)
  const reviewer = firstText(record, ["reviewerId", "reviewer"], 80)
  const detail = firstText(record, ["reason", "summary", "body", "description"], 180)
  const firstLine = compactParts([
    `工单：${id}`,
    projectId ? `项目：${projectId}` : undefined,
    title ? `标题：${title}` : undefined,
    status ? `状态：${status}` : undefined,
    risk ? `风险：${risk}` : undefined,
    owner ? `负责人：${owner}` : undefined,
    reviewer ? `审查人：${reviewer}` : undefined,
  ])

  return detail ? `- ${firstLine}\n- 摘要：${detail}` : `- ${firstLine}`
}

export function formatCourtBoardMemory(item: unknown, index: number): string {
  const record = asRecord(item)
  if (!record) return truncateText(item, 180) || "暂无"

  const comments = asArray(record.comments)
  const latestComment = asRecord(comments[comments.length - 1])
  const type = firstText(record, ["type"], 40)
  const label = type === "review" || latestComment?.verdict ? "审核" : type === "report" ? "汇报" : type || "记忆"
  const id = firstText(record, ["id", "threadId", "linkedTaskId"], 80)
  const title = firstText(record, ["title"], 90)
  const status = firstText(record, ["status"], 50)
  const projectId = firstText(record, ["projectId", "project"], 80)
  const verdict = firstText(record, ["verdict"], 50) || firstText(latestComment ?? {}, ["verdict"], 50)
  const body = firstText(latestComment ?? record, ["summary", "body", "reason"], 150)
  const timestamp = firstText(latestComment ?? record, ["timestamp", "updatedAt", "time", "createdAt"], 80)

  return compactParts([
    `[${label}]`,
    id || `#${index + 1}`,
    projectId ? `项目：${projectId}` : undefined,
    title,
    status ? `状态：${status}` : undefined,
    verdict ? `裁决：${verdict}` : undefined,
    body,
    timestamp ? `时间：${timestamp}` : undefined,
  ])
}

export function formatDecision(decision: unknown): string {
  const record = asRecord(decision)
  if (!record) return truncateText(decision, 180) || "暂无"

  const id = firstText(record, ["id"], 80)
  const projectId = firstText(record, ["projectId"], 80)
  const verdict = firstText(record, ["verdict", "decision"], 100)
  const reason = firstText(record, ["reason", "summary", "body"], 150)
  const impact = firstText(record, ["impact"], 100)
  const timestamp = firstText(record, ["timestamp", "time", "createdAt", "updatedAt"], 80)

  return compactParts([id, projectId ? `项目：${projectId}` : undefined, verdict ? `裁决：${verdict}` : undefined, reason, impact, timestamp ? `时间：${timestamp}` : undefined])
}

export function formatRule(rule: unknown): string {
  const record = asRecord(rule)
  if (!record) return truncateText(rule, 180) || "暂无"

  const id = firstText(record, ["id"], 80)
  const severity = firstText(record, ["severity"], 40)
  const title = firstText(record, ["title"], 100)
  const reason = firstText(record, ["reason", "summary", "body"], 150)
  const status = firstText(record, ["status"], 50)
  const appliesTo = firstText(record, ["appliesTo"], 100)
  const sourceReviewId = firstText(record, ["sourceReviewId"], 80)

  return compactParts([`${id || "RULE-UNKNOWN"}｜${severity || "未分级"}`, title, reason, appliesTo ? `适用：${appliesTo}` : undefined, status ? `状态：${status}` : undefined, sourceReviewId ? `来源：${sourceReviewId}` : undefined])
}

export function formatLesson(lesson: unknown): string {
  const record = asRecord(lesson)
  if (!record) return truncateText(lesson, 180) || "暂无"

  const id = firstText(record, ["id"], 80)
  const taskId = firstText(record, ["taskId"], 80)
  const projectId = firstText(record, ["projectId"], 80)
  const result = firstText(record, ["result", "verdict"], 60)
  const summary = firstText(record, ["summary", "reason", "body"], 140)
  const lessons = firstText(record, ["lessons", "failureReasons", "nextWarnings", "improvement"], 140)
  const timestamp = firstText(record, ["timestamp", "reviewedAt", "createdAt", "updatedAt"], 80)

  return compactParts([id, taskId ? `任务：${taskId}` : undefined, projectId ? `项目：${projectId}` : undefined, result ? `结果：${result}` : undefined, summary, lessons ? `提醒：${lessons}` : undefined, timestamp ? `时间：${timestamp}` : undefined])
}

export function formatAgentProfile(profile: unknown, agentId: string): string {
  const record = asRecord(profile)
  if (!record) return `- Agent：${agentId} | 适合：暂无 | 不适合：暂无`

  const id = firstText(record, ["agentId", "officialId"], 80) || agentId
  const bestFor = firstText(record, ["bestFor", "capabilities"], 150)
  const notFor = firstText(record, ["notFor"], 150)
  const recentEvaluation = firstText(record, ["recentEvaluation"], 120)

  return `- ${compactParts([`Agent：${id}`, `适合：${bestFor || "暂无"}`, `不适合：${notFor || "暂无"}`, recentEvaluation ? `近评：${recentEvaluation}` : undefined])}`
}

function trimPromptToLimit(prompt: string): string {
  if (prompt.length <= PROMPT_MAX_LENGTH) return prompt
  return `${prompt.slice(0, PROMPT_MAX_LENGTH - 24).trimEnd()}\n- 已截断以控制 3000 字`
}

export function formatAutoInjectPrompt(context: RecallContext): string {
  const prompt = [
    "## DCOS 开工前上下文",
    "### 1. 当前任务",
    formatTaskSummary(context.currentTask, { taskId: context.taskId, projectId: context.projectId }),
    "### 2. 相关项目记忆",
    formatList(context.courtBoardMemory, formatCourtBoardMemory, true),
    "### 3. 最近御史裁决 / 汇报",
    formatList(context.recentDecisions, formatDecision),
    "### 4. 必守规则",
    formatList(context.activeRules, formatRule),
    "### 5. 最近 lessons / 风险提醒",
    formatList(context.recentLessons, formatLesson),
    "### 6. Agent 自我边界",
    formatAgentProfile(context.agentProfile, context.agentId),
    "### 7. 读取提醒",
    formatList(context.warnings, (warning) => truncateText(warning, 180)),
    "### 8. 开工要求",
    "- 只做当前任务 / 不开CYCLE / 不自动reflect / 不自动升格rules / 不越权修改SOUL/CLAUDE/AGENTS / 先处理打回原因",
  ].join("\n")

  return trimPromptToLimit(prompt)
}
