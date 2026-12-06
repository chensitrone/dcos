import {
  calculateAgentNetworkStats,
  calculateAllAgentGrowthStates,
  calculateOrganizationEvolution,
  calculateOrganizationHealth,
  calculateRuleImpact,
} from "@/lib/growth"
import type {
  AgentDynamics,
  AgentProfile,
  EmergenceSignal,
  FutureTrajectory,
  LocalMeritRecord,
  LocalRuleRecord,
  LocalTaskReview,
  Official,
  OrganizationMomentum,
  OrganizationTension,
  RelationshipEvolution,
  RuleRecord,
  RuleStability,
  Task,
  TaskReview,
} from "@/lib/types"

type DynamicsContext = {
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

function allTasks(context: DynamicsContext) {
  return [...context.tasks, ...(context.localTasks ?? [])]
}

function allRules(context: DynamicsContext) {
  return [...context.rules, ...(context.localRules ?? [])]
}

function isCompleted(task: Task) {
  const status = String(task.status)
  return status.includes("完成") || status.includes("归档")
}

function isRejected(task: Task) {
  const status = String(task.status)
  return status.includes("驳回")
}

function isHighRisk(task: Task) {
  const risk = String(task.riskLevel)
  const priority = String(task.priority)
  return risk.includes("高") || priority.includes("紧急")
}

function officialName(context: DynamicsContext, officialId: string) {
  return context.officials.find((official) => official.id === officialId)?.name ?? officialId
}

function levelFromScore(score: number): OrganizationTension["level"] {
  if (score >= 75) return "high"
  if (score >= 45) return "medium"
  return "low"
}

function clamp(value: number, min = 0, max = 100) {
  return Math.max(min, Math.min(max, value))
}

function safeArray<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : []
}

export function calculateOrganizationMomentum(context: DynamicsContext): OrganizationMomentum {
  const health = calculateOrganizationHealth(context)
  const evolution = calculateOrganizationEvolution(context)
  const growthEvents = calculateAllAgentGrowthStates(context).reduce((total, state) => total + state.growthEvents.length, 0)
  const rules = allRules(context).length
  const network = calculateAgentNetworkStats(context)
  const completed = allTasks(context).filter(isCompleted).length
  const totalTasks = Math.max(1, allTasks(context).length)
  const healthStart = evolution.healthTrend[0]?.score ?? health.score
  const healthEnd = evolution.healthTrend[evolution.healthTrend.length - 1]?.score ?? health.score
  const healthDelta = healthEnd - healthStart

  const score = clamp(
    Math.round(
      health.score * 0.35 +
        (completed / totalTasks) * 25 +
        Math.min(15, growthEvents * 2) +
        Math.min(10, rules) +
        Math.min(10, network.filter((pair) => pair.successCount > 0).length * 2) -
        health.riskPenalty * 0.4,
    ),
  )
  const direction: OrganizationMomentum["direction"] = healthDelta > 3 || growthEvents >= 6 ? "up" : health.riskPenalty > 18 ? "down" : "stable"

  return {
    score,
    direction,
    explanation:
      direction === "up"
        ? "本地规则推导：任务完成、成长事件和协作关系正在共同推高组织动能。"
        : direction === "down"
          ? "本地规则推导：风险压力正在抵消任务与制度带来的动能。"
          : "本地规则推导：组织保持稳定运行，动能主要来自既有制度和协作关系。",
  }
}

export function calculateOrganizationTensions(context: DynamicsContext): OrganizationTension[] {
  const tasks = allTasks(context)
  const rules = allRules(context)
  const growthStates = calculateAllAgentGrowthStates(context)
  const highRiskTasks = tasks.filter(isHighRisk)
  const rejectedTasks = tasks.filter(isRejected)
  const reviewerLoad = new Map<string, number>()
  const ownerLoad = new Map<string, number>()

  tasks.forEach((task) => {
    reviewerLoad.set(task.reviewerId, (reviewerLoad.get(task.reviewerId) ?? 0) + 1)
    ownerLoad.set(task.ownerId, (ownerLoad.get(task.ownerId) ?? 0) + 1)
  })

  const topReviewer = [...reviewerLoad.entries()].sort((a, b) => b[1] - a[1])[0]
  const topOwner = [...ownerLoad.entries()].sort((a, b) => b[1] - a[1])[0]
  const growthEventCount = growthStates.reduce((total, state) => total + state.growthEvents.length, 0)
  const tensions: OrganizationTension[] = []

  if (growthEventCount > rules.length * 2) {
    tensions.push({
      id: "TENSION-GROWTH-RULE-GAP",
      category: "growth",
      level: levelFromScore(growthEventCount * 8 - rules.length * 4),
      title: "成长速度正在超过制度沉淀",
      description: "Agent 经历正在快速增加，但制度数量还没有同步覆盖这些经验。",
      recommendation: "建议从最近复盘中选择高频经验，优先沉淀为轻量规则。",
      evidence: [`成长事件 ${growthEventCount} 个`, `制度记录 ${rules.length} 条`],
    })
  }

  if (highRiskTasks.length + rejectedTasks.length > 2) {
    tensions.push({
      id: "TENSION-RISK-ACCUMULATION",
      category: "risk",
      level: levelFromScore((highRiskTasks.length + rejectedTasks.length) * 18),
      title: "风险任务正在形成治理压力",
      description: "高风险任务或驳回任务增多，说明组织需要更清晰的前置审查和验收边界。",
      recommendation: "建议把高风险任务先交由御史台或唐僧定义审查口径，再进入执行。",
      evidence: [`高风险任务 ${highRiskTasks.length} 个`, `驳回任务 ${rejectedTasks.length} 个`],
    })
  }

  if (topReviewer && topReviewer[1] >= Math.max(3, tasks.length * 0.35)) {
    tensions.push({
      id: "TENSION-REVIEW-CENTRALIZED",
      category: "collaboration",
      level: "medium",
      title: "审核压力集中在单一角色",
      description: `${officialName(context, topReviewer[0])} 承担了过多审核节点，可能影响组织流速。`,
      recommendation: "建议把低风险审核分散给稳定协作搭档，只保留高风险任务强审查。",
      evidence: [`${officialName(context, topReviewer[0])} 审核 ${topReviewer[1]} 个任务`, `任务总数 ${tasks.length}`],
    })
  }

  if (topOwner && topOwner[1] >= Math.max(4, tasks.length * 0.4)) {
    tensions.push({
      id: "TENSION-WORKLOAD-CONCENTRATED",
      category: "workload",
      level: "medium",
      title: "执行负载开始集中",
      description: `${officialName(context, topOwner[0])} 承担了较多执行任务，组织可能出现局部过载。`,
      recommendation: "建议把相似任务拆分给协作搭档，保留核心任务给当前负责人。",
      evidence: [`${officialName(context, topOwner[0])} 负责 ${topOwner[1]} 个任务`, `任务总数 ${tasks.length}`],
    })
  }

  if (rules.length < 4) {
    tensions.push({
      id: "TENSION-RULE-STAGNATION",
      category: "rule",
      level: "medium",
      title: "制度沉淀仍然偏薄",
      description: "组织已经有任务、复盘和关系记录，但可复用制度还不够厚。",
      recommendation: "建议优先把失败复盘和高影响任务转为制度检查项。",
      evidence: [`制度记录 ${rules.length} 条`, `复盘记录 ${context.reviews.length + (context.localReviews?.length ?? 0)} 条`],
    })
  }

  return tensions.length > 0
    ? tensions
    : [
        {
          id: "TENSION-STABLE",
          category: "collaboration",
          level: "low",
          title: "暂无明显失衡",
          description: "本地规则推导显示，任务、制度和协作关系暂时保持平衡。",
          recommendation: "建议继续观察高风险任务、制度影响和协作分布。",
          evidence: ["没有触发高风险张力规则", "组织动能保持稳定"],
        },
      ]
}

export function calculateEmergenceSignals(context: DynamicsContext): EmergenceSignal[] {
  const network = calculateAgentNetworkStats(context)
  const growthStates = calculateAllAgentGrowthStates(context)
  const rules = allRules(context)
  const signals: EmergenceSignal[] = []
  const topPair = network.sort((a, b) => b.successCount - a.successCount || b.totalCollaborations - a.totalCollaborations)[0]
  const growthEventCount = growthStates.reduce((total, state) => total + state.growthEvents.length, 0)
  const agentsWithTraits = growthStates.filter((state) => state.traits.length > 0)

  if (topPair && topPair.totalCollaborations > 0) {
    signals.push({
      id: "EMERGENCE-RELATIONSHIP-CORE",
      category: "relationship",
      title: `${topPair.agentAName} × ${topPair.agentBName} 正在形成核心组合`,
      description: "本地规则推导：持续协作正在让这组关系成为后续任务可参考的搭档模式。",
      confidence: clamp(55 + topPair.successCount * 12 + topPair.totalCollaborations * 5),
      evidence: [`合作 ${topPair.totalCollaborations} 次`, `成功 ${topPair.successCount} 次`, ...topPair.recentTasks.slice(0, 2)],
    })
  }

  if (rules.length >= 5) {
    signals.push({
      id: "EMERGENCE-RULE-CULTURE",
      category: "rule",
      title: "制度文化正在形成",
      description: "复盘经验已经不只是记录，而是开始变成组织执行前会参考的规则。",
      confidence: clamp(50 + rules.length * 6),
      evidence: [`制度记录 ${rules.length} 条`, ...rules.slice(0, 2).map((rule) => rule.title)],
    })
  }

  if (growthEventCount >= 6 || agentsWithTraits.length >= 3) {
    signals.push({
      id: "EMERGENCE-GROWTH-PATTERN",
      category: "growth",
      title: "Agent 成长模式正在显现",
      description: "多个 Agent 的经历开始进入标签、品级和个人故事，组织能力结构正在变得可读。",
      confidence: clamp(52 + growthEventCount * 4 + agentsWithTraits.length * 5),
      evidence: [`成长事件 ${growthEventCount} 个`, `形成标签的 Agent ${agentsWithTraits.length} 个`],
    })
  }

  return signals.length > 0
    ? signals
    : [
        {
          id: "EMERGENCE-EARLY",
          category: "organization",
          title: "新模式仍在形成",
          description: "本地规则推导：当前样本还不足以确认强涌现模式，但任务、复盘和制度已经开始提供信号。",
          confidence: 45,
          evidence: ["等待更多任务流转", "等待更多复盘和制度记录"],
        },
      ]
}

export function calculateRuleStability(context: DynamicsContext): RuleStability[] {
  const impacts = calculateRuleImpact(context)
  return allRules(context).map((rule) => {
    const impact = impacts.find((item) => item.ruleId === rule.id)
    const improvement = impact ? impact.afterPassRate - impact.beforePassRate : 0
    const appliesTo = safeArray(rule.appliesTo)
    const state: RuleStability["state"] =
      String(rule.status).includes("废弃") || appliesTo.length === 0
        ? "inactive"
        : improvement >= 12
          ? "growing"
          : impact
            ? "stable"
            : "declining"

    return {
      ruleId: rule.id,
      title: rule.title || "未命名制度",
      state,
      description:
        state === "growing"
          ? "制度实施后通过路径明显改善，正在成长为关键治理资产。"
          : state === "stable"
            ? "制度有持续影响，当前表现稳定。"
            : state === "declining"
              ? "制度影响证据偏少，需要重新验证是否仍然有效。"
              : "制度已经失效或缺少适用对象。",
      evidence: impact ? [`通过率 ${impact.beforePassRate}% → ${impact.afterPassRate}%`, `避免失败 ${impact.avoidedFailures} 次`, ...impact.evidence.slice(0, 2)] : [`来源复盘 ${rule.sourceReviewId}`, `适用对象 ${appliesTo.join(" / ") || "待确认"}`],
    }
  })
}

export function calculateRelationshipEvolution(context: DynamicsContext): RelationshipEvolution[] {
  const network = calculateAgentNetworkStats(context)
  return network.slice(0, 4).map((pair) => {
    const currentStage =
      pair.successCount >= 3
        ? "核心组合"
        : pair.successCount >= 1
          ? "稳定搭档"
          : pair.totalCollaborations > 0
            ? "协作形成中"
            : "等待更多协作"

    return {
      id: `REL-EVO-${pair.agentAId}-${pair.agentBId}`,
      title: `${pair.agentAName} × ${pair.agentBName}`,
      currentStage,
      futureTrend:
        currentStage === "核心组合"
          ? "未来适合承担高影响任务的执行与审核闭环。"
          : currentStage === "稳定搭档"
            ? "未来可能继续成长为核心组合。"
            : "需要更多低风险任务验证协作质量。",
      confidence: clamp(50 + pair.successCount * 12 + pair.totalCollaborations * 5),
      evidence: [`合作 ${pair.totalCollaborations} 次`, `成功 ${pair.successCount} 次`, ...pair.recentTasks.slice(0, 2)],
    }
  })
}

export function calculateFutureTrajectory(context: DynamicsContext): FutureTrajectory {
  const momentum = calculateOrganizationMomentum(context)
  const tensions = calculateOrganizationTensions(context)
  const emergence = calculateEmergenceSignals(context)
  const evolution = calculateOrganizationEvolution(context)
  const highTension = tensions.find((item) => item.level === "high")
  const topSignal = emergence[0]

  if (highTension) {
    return {
      currentState: evolution.stage.stage,
      projectedState: "治理校准阶段",
      confidence: 76,
      reasons: [`高张力：${highTension.title}`, ...highTension.evidence.slice(0, 2)],
      actions: [highTension.recommendation, "把高风险任务先转成复盘和制度检查项。"],
    }
  }

  if (momentum.direction === "up") {
    return {
      currentState: evolution.stage.stage,
      projectedState: "稳定成长阶段",
      confidence: 82,
      reasons: [momentum.explanation, topSignal ? `涌现信号：${topSignal.title}` : "组织动能持续上升"],
      actions: ["继续把成长事件沉淀为制度。", "优先复用已形成的稳定搭档关系。"],
    }
  }

  return {
    currentState: evolution.stage.stage,
    projectedState: "稳定运营阶段",
    confidence: 68,
    reasons: [momentum.explanation, "没有触发明显高张力规则"],
    actions: ["保持任务闭环和复盘节奏。", "持续观察制度稳定性和关系演化。"],
  }
}

export function calculateAgentDynamics(officialId: string, context: DynamicsContext): AgentDynamics {
  const growth = calculateAllAgentGrowthStates(context).find((state) => state.officialId === officialId)
  const tasks = allTasks(context).filter((task) => task.ownerId === officialId || task.reviewerId === officialId)
  const highRiskTasks = tasks.filter(isHighRisk)
  const rejectedTasks = tasks.filter(isRejected)
  const dynamicsContext = {
    ...context,
    tasks,
    localTasks: [],
  }
  const momentum = calculateOrganizationMomentum(dynamicsContext)
  const tensions: OrganizationTension[] = []

  if (highRiskTasks.length > 0 || rejectedTasks.length > 0) {
    tensions.push({
      id: `AGENT-TENSION-RISK-${officialId}`,
      category: "risk",
      level: highRiskTasks.length + rejectedTasks.length >= 2 ? "high" : "medium",
      title: `${officialName(context, officialId)} 的风险压力正在上升`,
      description: "该 Agent 相关任务中出现高风险或驳回记录，需要更清晰的边界和审核搭档。",
      recommendation: "建议为类似任务绑定审查角色，并把失败原因写入复盘。",
      evidence: [`高风险任务 ${highRiskTasks.length} 个`, `驳回任务 ${rejectedTasks.length} 个`],
    })
  }

  const emergenceSignals: EmergenceSignal[] = []
  if (growth && growth.traits.length > 0) {
    emergenceSignals.push({
      id: `AGENT-EMERGENCE-TRAIT-${officialId}`,
      category: "growth",
      title: `${officialName(context, officialId)} 的能力标签正在成型`,
      description: "本地规则推导：任务经历和复盘影响正在形成可读的人格标签。",
      confidence: clamp(55 + growth.traits.length * 10),
      evidence: growth.traits.slice(0, 3).map((trait) => `${trait.name}：${trait.reason}`),
    })
  }
  if (growth && growth.partnerships.length > 0) {
    const partner = growth.partnerships[0]
    emergenceSignals.push({
      id: `AGENT-EMERGENCE-PARTNER-${officialId}`,
      category: "relationship",
      title: `${officialName(context, officialId)} 与 ${partner.name} 的协作正在稳定`,
      description: "本地规则推导：持续合作正在形成可复用的派工关系。",
      confidence: clamp(55 + partner.collaborationScore * 0.4),
      evidence: [`合作指数 ${partner.collaborationScore}`, ...partner.recentTaskTitles.slice(0, 2)],
    })
  }

  return {
    officialId,
    momentum,
    tensions,
    emergenceSignals:
      emergenceSignals.length > 0
        ? emergenceSignals
        : [
            {
              id: `AGENT-EMERGENCE-EARLY-${officialId}`,
              category: "growth",
              title: `${officialName(context, officialId)} 的动态仍在形成`,
              description: "当前还需要更多任务、复盘和协作记录来确认趋势。",
              confidence: 42,
              evidence: ["等待更多本地行为数据", "当前以静态画像和既有任务为主"],
            },
          ],
    summary:
      tensions.length > 0
        ? `${officialName(context, officialId)} 当前存在需要关注的动态张力。`
        : `${officialName(context, officialId)} 当前动态稳定，主要趋势来自成长和协作记录。`,
  }
}
