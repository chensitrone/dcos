import {
  calculateAgentNetworkStats,
  calculateAllAgentGrowthStates,
  calculateGrowthExplanation,
  calculateOrganizationEvolution,
  calculateOrganizationMemory,
  calculateRuleImpact,
} from "@/lib/growth"
import type {
  AgentProfile,
  FutureProjection,
  LocalMeritRecord,
  LocalRuleRecord,
  LocalTaskReview,
  Official,
  OrganizationAdvice,
  OrganizationGoal,
  RuleRecord,
  Task,
  TaskReview,
} from "@/lib/types"

type AdvisorContext = {
  officials: Official[]
  profiles: AgentProfile[]
  tasks: Task[]
  reviews: TaskReview[]
  rules: RuleRecord[]
  localTasks?: Task[]
  localMeritRecords?: LocalMeritRecord[]
  localReviews?: LocalTaskReview[]
  localRules?: LocalRuleRecord[]
}

const levelWeight: Record<OrganizationAdvice["level"], number> = {
  critical: 3,
  warning: 2,
  info: 1,
}

function officialName(context: AdvisorContext, officialId: string) {
  return context.officials.find((official) => official.id === officialId)?.name ?? officialId
}

function allTasks(context: AdvisorContext) {
  return [...context.tasks, ...(context.localTasks ?? [])]
}

function isCompleted(task: Task) {
  return task.status === "已完成" || task.status === "已归档"
}

function makeAdvice(advice: OrganizationAdvice): OrganizationAdvice {
  return advice
}

export function calculateOrganizationAdvice(context: AdvisorContext): OrganizationAdvice[] {
  const advice: OrganizationAdvice[] = []
  const memory = calculateOrganizationMemory(context)
  const evolution = calculateOrganizationEvolution(context)
  const growthStates = calculateAllAgentGrowthStates(context)
  const network = calculateAgentNetworkStats(context)
  const impacts = calculateRuleImpact(context)
  const tasks = allTasks(context)

  const topRisk = memory.riskHotspots[0]
  if (topRisk && topRisk.count >= 2) {
    advice.push(
      makeAdvice({
        id: `ADVICE-RISK-${topRisk.keyword}`,
        level: topRisk.count >= 4 ? "critical" : "warning",
        category: "risk",
        title: `风险热点：${topRisk.keyword}`,
        description: `${topRisk.keyword} 已在复盘、制度或失败原因中多次出现。`,
        recommendation: "建议：先建立专项治理任务，并让中书令拆分边界，再由最匹配的执行/审核组合处理。",
        evidence: topRisk.evidence.length > 0 ? topRisk.evidence : [`出现次数：${topRisk.count}`],
      }),
    )
  }

  const highRiskBacklog = tasks.filter((task) => (task.riskLevel === "高" || task.priority === "紧急") && !isCompleted(task)).slice(0, 3)
  if (highRiskBacklog.length > 0) {
    advice.push(
      makeAdvice({
        id: "ADVICE-RISK-BACKLOG",
        level: "warning",
        category: "risk",
        title: "高风险任务需要优先治理",
        description: `当前仍有 ${highRiskBacklog.length} 个高风险或紧急任务未完成。`,
        recommendation: "建议：将高风险任务先交御史台确认验收口径，再进入执行。",
        evidence: highRiskBacklog.map((task) => `${task.id}：${task.title}`),
      }),
    )
  }

  growthStates.forEach((state) => {
    const explanation = calculateGrowthExplanation(state.officialId, context)
    const name = officialName(context, state.officialId)
    const negativeItems = explanation.items.filter((item) => item.delta < 0)
    const positiveItems = explanation.items.filter((item) => item.delta > 0 && item.source !== "base")

    if (negativeItems.length >= 2 || explanation.netGrowth < 0) {
      advice.push(
        makeAdvice({
          id: `ADVICE-GROWTH-RECOVER-${state.officialId}`,
          level: "warning",
          category: "growth",
          title: `${name} 需要成长修复`,
          description: `${name} 出现负向成长来源，需要降低失败复发概率。`,
          recommendation: "建议：安排低风险任务恢复稳定性，并为下一次复杂任务增加审核协作。",
          evidence: negativeItems.slice(0, 3).map((item) => `${item.label} ${item.delta}：${item.reason}`),
        }),
      )
    } else if (positiveItems.length >= 4 && state.growthTrend === "up") {
      advice.push(
        makeAdvice({
          id: `ADVICE-GROWTH-ADVANCE-${state.officialId}`,
          level: "info",
          category: "growth",
          title: `${name} 可以承担更复杂任务`,
          description: `${name} 近期成长来源稳定，具备扩大职责的信号。`,
          recommendation: "建议：在边界清晰的前提下，给该 Agent 增加一项更复杂任务。",
          evidence: positiveItems.slice(0, 3).map((item) => `${item.label} +${item.delta}：${item.reason}`),
        }),
      )
    }

    if (state.officialId === "secretariat" && state.dispatcherMetrics && state.dispatcherMetrics.taskMatchAccuracy < 70) {
      advice.push(
        makeAdvice({
          id: "ADVICE-SECRETARIAT-MATCH",
          level: "warning",
          category: "organization",
          title: "中书令任务匹配准确率需要提升",
          description: "中书令纳入评价体系，调度结果会影响组织阶段。",
          recommendation: "建议：将高风险任务先拆为方案、执行、审核三段，再派发给对应 Agent。",
          evidence: [
            `任务匹配准确率：${state.dispatcherMetrics.taskMatchAccuracy}%`,
            `调度成功率：${state.dispatcherMetrics.dispatchSuccessRate}%`,
            `协作满意度：${state.dispatcherMetrics.collaborationSatisfaction}%`,
          ],
        }),
      )
    }
  })

  const strongPair = network.find((pair) => pair.totalCollaborations >= 1 && pair.successRate >= 70)
  if (strongPair) {
    advice.push(
      makeAdvice({
        id: `ADVICE-COLLAB-${strongPair.agentAId}-${strongPair.agentBId}`,
        level: "info",
        category: "collaboration",
        title: `优先协作组合：${strongPair.agentAName} + ${strongPair.agentBName}`,
        description: `该组合已有 ${strongPair.totalCollaborations} 次合作，成功率 ${strongPair.successRate}%。`,
        recommendation: "建议：相似任务优先复用该组合，并保留清晰的负责人/审核人边界。",
        evidence: strongPair.recentTasks.length > 0 ? strongPair.recentTasks : [`成功合作 ${strongPair.successCount} 次`],
      }),
    )
  }

  const weakPair = network.find((pair) => pair.totalCollaborations >= 2 && pair.successRate < 50)
  if (weakPair) {
    advice.push(
      makeAdvice({
        id: `ADVICE-COLLAB-WEAK-${weakPair.agentAId}-${weakPair.agentBId}`,
        level: "warning",
        category: "collaboration",
        title: `协作组合需要观察：${weakPair.agentAName} + ${weakPair.agentBName}`,
        description: `该组合成功率 ${weakPair.successRate}%，低于建议阈值。`,
        recommendation: "建议：减少直接协作，或增加中书令拆解与御史台前置审核。",
        evidence: weakPair.recentTasks.length > 0 ? weakPair.recentTasks : [`合作 ${weakPair.totalCollaborations} 次`],
      }),
    )
  }

  impacts.slice(0, 4).forEach((impact) => {
    const lift = impact.afterPassRate - impact.beforePassRate
    if (lift >= 10) {
      advice.push(
        makeAdvice({
          id: `ADVICE-RULE-${impact.ruleId}`,
          level: "info",
          category: "rule",
          title: `制度可强化：${impact.title}`,
          description: `该制度的派生通过率从 ${impact.beforePassRate}% 提升到 ${impact.afterPassRate}%。`,
          recommendation: "建议：扩大适用范围，并在任务派发前作为检查项提示。",
          evidence: impact.evidence,
        }),
      )
    } else {
      advice.push(
        makeAdvice({
          id: `ADVICE-RULE-WATCH-${impact.ruleId}`,
          level: "warning",
          category: "rule",
          title: `制度需要继续观察：${impact.title}`,
          description: "该制度目前证据提升有限，需要更多任务验证。",
          recommendation: "建议：保留制度，但缩小适用范围并收集后续复盘证据。",
          evidence: impact.evidence,
        }),
      )
    }
  })

  if (evolution.stage.nextStage) {
    advice.push(
      makeAdvice({
        id: "ADVICE-ORG-NEXT-STAGE",
        level: "info",
        category: "organization",
        title: `组织可向「${evolution.stage.nextStage}」推进`,
        description: `当前处于「${evolution.stage.stage}」，阶段分 ${evolution.stage.score}。`,
        recommendation: "建议：优先补足下一阶段所需条件，而不是继续堆叠低价值任务。",
        evidence: evolution.stage.requirements,
      }),
    )
  }

  return advice.sort((a, b) => levelWeight[b.level] - levelWeight[a.level] || a.category.localeCompare(b.category)).slice(0, 10)
}

export function calculateOrganizationGoals(context: AdvisorContext): OrganizationGoal[] {
  const memory = calculateOrganizationMemory(context)
  const evolution = calculateOrganizationEvolution(context)
  const topRisk = memory.riskHotspots[0]

  return [
    {
      id: "GOAL-SHORT-RISK",
      horizon: "short",
      title: topRisk ? `降低「${topRisk.keyword}」风险` : "降低当前最高风险热点",
      description: topRisk ? `该风险出现 ${topRisk.count} 次，应先形成专项治理闭环。` : "继续观察复盘和高风险任务，确定优先治理对象。",
      successMetric: topRisk ? `${topRisk.keyword} 相关失败/复盘减少到 1 次以内` : "产生至少 1 条明确风险证据",
      priority: 1,
    },
    {
      id: "GOAL-MID-RULE",
      horizon: "mid",
      title: "补强组织制度资产",
      description: "把高频经验继续沉淀为可复用制度，减少重复失败。",
      successMetric: `制度数量达到 ${Math.max(10, memory.newRulesCount + 3)} 条`,
      priority: 2,
    },
    {
      id: "GOAL-LONG-STAGE",
      horizon: "long",
      title: evolution.stage.nextStage ? `进入${evolution.stage.nextStage}` : "保持繁荣期",
      description: "让健康度、制度、成长事件和协作网络共同提升。",
      successMetric: evolution.stage.nextStage ? evolution.stage.requirements.join("；") : "健康度保持 90+，高风险失败不增加",
      priority: 3,
    },
  ]
}

export function calculateFutureProjection(context: AdvisorContext): FutureProjection {
  const evolution = calculateOrganizationEvolution(context)
  const trend = evolution.healthTrend
  const first = trend[0]?.score ?? evolution.stage.score
  const last = trend[trend.length - 1]?.score ?? first
  const trendDelta = last - first
  const projectedStage =
    trendDelta >= 8 && evolution.stage.nextStage
      ? evolution.stage.nextStage
      : trendDelta < -5
        ? "阶段停滞或回落"
        : evolution.stage.stage
  const confidence = Math.max(45, Math.min(88, 60 + Math.abs(trendDelta) * 3 + evolution.milestones.filter((item) => item.achieved).length * 4))
  const reason =
    trendDelta >= 0
      ? `本地派生健康度从 ${first} 上升到 ${last}，制度和协作事件仍在积累。`
      : `本地派生健康度从 ${first} 下降到 ${last}，风险或失败事件需要优先处理。`

  return {
    currentStage: evolution.stage.stage,
    projectedStage,
    confidence,
    reason,
    requiredActions: evolution.stage.requirements,
  }
}

export function calculatePersonalAdvice(officialId: string, context: AdvisorContext): OrganizationAdvice[] {
  return calculateOrganizationAdvice(context)
    .filter((advice) => advice.evidence.some((item) => item.includes(officialName(context, officialId)) || item.includes(officialId)) || advice.id.includes(officialId))
    .slice(0, 4)
}
