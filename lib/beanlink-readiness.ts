/**
 * BeanLink Readiness
 *
 * 评估 BeanLink 项目是否具备真实运行条件。
 * 检查：任务/制度/复盘/Agent Runtime/Prompt Generator
 */

export type ReadinessLevel = "ready" | "almost" | "not-ready"

export type ProjectReadiness = {
  projectId: string
  score: number
  level: ReadinessLevel
  blockers: string[]
  details: {
    taskCount: number
    ruleCount: number
    reviewCount: number
    agentCount: number
    promptGeneratorCount: number
    hasRuntime: boolean
  }
  recommendations: string[]
}

function scoreToLevel(score: number): ReadinessLevel {
  if (score >= 75) return "ready"
  if (score >= 50) return "almost"
  return "not-ready"
}

export function calculateProjectReadiness(context: {
  projectId: string
  taskCount: number
  ruleCount: number
  reviewCount: number
  linkedAgents: string[]
  agentRuntime: { officialId: string; enabled: boolean }[]
  hasPromptGenerator: boolean
}): ProjectReadiness {
  const blockers: string[] = []
  const recommendations: string[] = []
  let score = 0

  // 任务数量（满分 25）
  const taskScore = context.taskCount >= 5 ? 25 : context.taskCount >= 3 ? 15 : context.taskCount > 0 ? 5 : 0
  score += taskScore
  if (taskScore < 15) {
    blockers.push(`任务数量不足（当前 ${context.taskCount}，建议 ≥5）`)
    recommendations.push(`为 BeanLink 创建至少 ${5 - context.taskCount} 个新任务`)
  }

  // 制度沉淀（满分 25）
  const ruleScore = context.ruleCount >= 3 ? 25 : context.ruleCount >= 1 ? 15 : 0
  score += ruleScore
  if (ruleScore < 15) {
    blockers.push(`制度沉淀不足（当前 ${context.ruleCount}，建议 ≥3）`)
    recommendations.push("将复盘经验转化为 rules.json 制度记录")
  }

  // 复盘记录（满分 20）
  const reviewScore = context.reviewCount >= 2 ? 20 : context.reviewCount >= 1 ? 12 : 0
  score += reviewScore
  if (reviewScore < 12) {
    recommendations.push("为已完成任务创建复盘记录")
  }

  // Agent 接入（满分 20）
  const enabledAgents = context.agentRuntime.filter((r) => r.enabled && context.linkedAgents.includes(r.officialId))
  const agentScore = enabledAgents.length >= 3 ? 20 : enabledAgents.length >= 1 ? 12 : 0
  score += agentScore
  if (agentScore < 12) {
    blockers.push(`已启用的 Agent 不足（当前 ${enabledAgents.length}，建议 ≥3）`)
    recommendations.push("在 Agent Runtime 中启用更多 Agent 并关联到 BeanLink 项目")
  }

  // Prompt Generator（满分 10）
  const promptScore = context.hasPromptGenerator ? 10 : 0
  score += promptScore
  if (!context.hasPromptGenerator) {
    recommendations.push("为 Agent 配置 Prompt Generator 以满足任务派发需要")
  }

  return {
    projectId: context.projectId,
    score,
    level: scoreToLevel(score),
    blockers,
    details: {
      taskCount: context.taskCount,
      ruleCount: context.ruleCount,
      reviewCount: context.reviewCount,
      agentCount: enabledAgents.length,
      promptGeneratorCount: context.hasPromptGenerator ? 1 : 0,
      hasRuntime: enabledAgents.length > 0,
    },
    recommendations,
  }
}
