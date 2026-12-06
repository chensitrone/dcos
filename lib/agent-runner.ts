import type { AgentConnectorStatus, AgentRunRequest, AgentRunResult, AgentRuntime, Task } from "@/lib/types"

export const CLAUDE_FINAL_REVIEW_KEYWORDS = [
  "认证",
  "权限",
  "数据库",
  "支付",
  "消息系统",
  "架构重构",
  "上线前终审",
  "审查",
  "终审",
  "安全",
  "auth",
  "permission",
  "database",
  "payment",
  "message",
  "architecture",
  "release review",
]

const blockedCommandPatterns = [
  /\brm\b/i,
  /\bdel\b/i,
  /\brmdir\b/i,
  /\bremove-item\b/i,
  /\bgit\s+push\b/i,
  /\bgit\s+commit\b/i,
  /\bgit\s+reset\b/i,
]

export function createAgentRunResultId(taskId: string, officialId: string) {
  return `RUN-${taskId}-${officialId}-${Date.now()}`
}

export function nowRunLabel() {
  const date = new Date()
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function isHighRiskTask(task: Pick<Task, "title" | "description" | "riskLevel" | "priority"> | undefined, prompt = "") {
  const text = `${task?.title ?? ""} ${task?.description ?? ""} ${prompt}`.toLowerCase()
  const risk = String(task?.riskLevel ?? "")
  const priority = String(task?.priority ?? "")

  return (
    risk.includes("高")
    || priority.includes("紧急")
    || CLAUDE_FINAL_REVIEW_KEYWORDS.some((keyword) => text.includes(keyword.toLowerCase()))
  )
}

export function explainClaudeReviewScope(task: Pick<Task, "title" | "description" | "riskLevel" | "priority"> | undefined, prompt = "") {
  const text = `${task?.title ?? ""} ${task?.description ?? ""} ${prompt}`.toLowerCase()
  const matchedKeywords = CLAUDE_FINAL_REVIEW_KEYWORDS.filter((keyword) => text.includes(keyword.toLowerCase()))
  const risk = String(task?.riskLevel ?? "")
  const priority = String(task?.priority ?? "")

  if (risk.includes("高")) return "任务风险等级为高，允许进入御史台终审。"
  if (priority.includes("紧急")) return "任务优先级为紧急，允许进入御史台终审。"
  if (matchedKeywords.length > 0) return `命中御史台终审关键词：${matchedKeywords.join(" / ")}。`
  return "该任务未达到御史台直连终审范围：需要高风险、紧急、上线前终审，或命中认证、权限、数据库、支付、消息系统、架构重构等关键词。"
}

export function isClaudeRuntime(runtimeName: string) {
  return runtimeName === "Claude Code"
}

export function isHumanRuntime(runtimeName: string) {
  return runtimeName === "Human"
}

export function createDryRunResult(request: AgentRunRequest, reason: string): AgentRunResult {
  return {
    id: createAgentRunResultId(request.taskId, request.officialId),
    taskId: request.taskId,
    officialId: request.officialId,
    runtimeName: request.runtimeName,
    mode: "dry-run",
    status: "dry-run",
    output: `Dry-run：未调用真实 Agent。${reason}`,
    createdAt: nowRunLabel(),
  }
}

export function createManualCopyResult(request: AgentRunRequest): AgentRunResult {
  return {
    id: createAgentRunResultId(request.taskId, request.officialId),
    taskId: request.taskId,
    officialId: request.officialId,
    runtimeName: request.runtimeName,
    mode: "manual-copy",
    status: "success",
    output: "Manual-copy：Prompt 已准备好，请人工复制到对应 Agent 工作台执行。",
    createdAt: nowRunLabel(),
  }
}

export function validateAgentRunRequest(input: {
  request: AgentRunRequest
  runtime: AgentRuntime | undefined
  connector: AgentConnectorStatus | undefined
  task?: Task
  confirmedHighCost?: boolean
}) {
  const { request, runtime, connector, task, confirmedHighCost } = input

  if (!runtime || !connector) return "该官员尚未绑定 Agent Runtime。"
  if (!runtime.enabled) return "该 Agent Runtime 当前未启用。"
  if (isHumanRuntime(request.runtimeName)) return "中书令是 Human 协调角色，永远不自动执行。"
  if (request.mode === "dry-run") return null
  if (request.mode === "direct-api") return "direct-api 仅预留接口，本阶段不执行真实 API。"

  if (isClaudeRuntime(request.runtimeName)) {
    if (request.officialId !== "censorate") return "Claude Code 只能由御史台调用。"
    if (request.mode !== "local-command") return "Claude Code 直连只允许 local-command 模式。"
    if (!isHighRiskTask(task, request.prompt)) return explainClaudeReviewScope(task, request.prompt)
    if (!confirmedHighCost) return "requires-confirmation"
  }

  if (request.mode === "local-command" && !connector.commandConfigured) {
    return isClaudeRuntime(request.runtimeName)
      ? "未配置 CLAUDE_CODE_COMMAND，且未找到可用 Claude Code CLI。"
      : "未配置直连命令。请设置对应 *_COMMAND 环境变量。"
  }

  if (request.mode === "local-command" && connector.availability === "unavailable") {
    return connector.availabilityDetail ?? "本地 Agent CLI 不可用。"
  }

  return null
}

export function isBlockedCommand(command: string) {
  return blockedCommandPatterns.some((pattern) => pattern.test(command))
}

export function buildSafeAgentPrompt(prompt: string) {
  return [
    "Digital Court OS direct-run safety envelope:",
    "- Do not print secrets, API keys, tokens, or private credentials.",
    "- Do not delete files.",
    "- Do not run git commit, git push, git reset, or destructive git checkout.",
    "- Do not call external APIs unless the prompt explicitly requests it and the runtime is configured for that phase.",
    "- Keep output suitable for Result Feedback: summary, details, changed files if any, risks, suggestions.",
    "",
    prompt,
  ].join("\n")
}

export function summarizeRunForExecutionFeedback(result: AgentRunResult) {
  return result.output.length > 500 ? `${result.output.slice(0, 500)}...` : result.output
}
