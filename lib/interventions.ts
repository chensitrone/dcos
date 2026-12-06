import {
  calculateAgentDynamics,
  calculateEmergenceSignals,
  calculateFutureTrajectory,
  calculateOrganizationTensions,
  calculateRelationshipEvolution,
  calculateRuleStability,
} from "@/lib/dynamics"
import { calculateAllAgentGrowthStates } from "@/lib/growth"
import type {
  AgentProfile,
  Intervention,
  LocalMeritRecord,
  LocalRuleRecord,
  LocalTaskReview,
  Official,
  OrganizationFocus,
  RuleRecord,
  Task,
  TaskReview,
} from "@/lib/types"

type InterventionContext = {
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

function officialName(context: InterventionContext, officialId: string) {
  return context.officials.find((official) => official.id === officialId)?.name ?? officialId
}

function levelFromTension(level: "low" | "medium" | "high"): Intervention["level"] {
  return level === "high" ? "critical" : level === "medium" ? "warning" : "info"
}

export function calculateRiskResponses(context: InterventionContext): Intervention[] {
  return calculateOrganizationTensions(context)
    .filter((tension) => tension.category === "risk")
    .map((tension) => ({
      id: `RISK-RESPONSE-${tension.id}`,
      level: levelFromTension(tension.level),
      category: "risk",
      title: `风险响应：${tension.title}`,
      reason: tension.description,
      recommendation: tension.recommendation,
      expectedImpact: "让高风险任务先形成审查口径，再进入执行，减少重复返工。",
      evidence: tension.evidence,
    }))
}

export function calculateGrowthPlans(context: InterventionContext): Intervention[] {
  const growthStates = calculateAllAgentGrowthStates(context)
  return growthStates
    .slice()
    .sort((a, b) => b.growthScore - a.growthScore)
    .slice(0, 3)
    .map((state, index) => {
      const name = officialName(context, state.officialId)
      const hasRecentGrowth = state.growthEvents.length > 0
      return {
        id: `GROWTH-PLAN-${state.officialId}`,
        level: index === 0 ? "warning" : "info",
        category: "growth",
        title: `${name} 的下一步成长行动`,
        reason: hasRecentGrowth ? `${name} 已经有可追踪成长事件，适合继续承接更清晰的进阶任务。` : `${name} 当前主要依赖静态画像，需要更多行为样本校准成长路径。`,
        recommendation: hasRecentGrowth ? "安排一个边界清晰、但复杂度略高的任务，并绑定复盘记录。" : "先安排低风险任务，观察完成、复盘和协作变化。",
        expectedImpact: "把个人成长从分数变化转成可复用的任务经验和组织记忆。",
        evidence: [`成长值 ${state.growthScore}`, `当前品级 ${state.rank.currentRank}`, `成长事件 ${state.growthEvents.length} 个`],
      } satisfies Intervention
    })
}

export function calculateRelationshipPlans(context: InterventionContext): Intervention[] {
  return calculateRelationshipEvolution(context).slice(0, 3).map((item) => ({
    id: `RELATIONSHIP-PLAN-${item.id}`,
    level: item.currentStage === "核心组合" ? "warning" : "info",
    category: "collaboration",
    title: `${item.title} 的协作行动`,
    reason: item.futureTrend,
    recommendation: item.currentStage === "核心组合" ? "继续让这组搭档承担同类高影响任务，并保留复盘证据。" : "安排一个低风险协作任务，继续验证搭档稳定性。",
    expectedImpact: "让协作关系从偶发配合变成可复用的组织能力。",
    evidence: item.evidence,
  }))
}

export function calculateRuleRecommendations(context: InterventionContext): Intervention[] {
  return calculateRuleStability(context).slice(0, 4).map((rule) => {
    const isGrowing = rule.state === "growing"
    const isWeak = rule.state === "declining" || rule.state === "inactive"
    return {
      id: `RULE-RECOMMENDATION-${rule.ruleId}`,
      level: isWeak ? "warning" : "info",
      category: "rule",
      title: `${rule.title} 的制度行动`,
      reason: rule.description,
      recommendation: isGrowing ? "建议升级为核心制度，并在相关任务派发前作为检查项。" : isWeak ? "建议重新验证制度是否仍有效，必要时归档或改写。" : "建议继续观察制度影响，并保留复盘证据。",
      expectedImpact: isGrowing ? "把有效经验固化为组织默认流程。" : "减少无效制度占用注意力，让制度资产保持清晰。",
      evidence: rule.evidence,
    } satisfies Intervention
  })
}

export function calculateInterventions(context: InterventionContext): Intervention[] {
  const tensions = calculateOrganizationTensions(context).slice(0, 3).map((tension) => ({
    id: `INTERVENTION-${tension.id}`,
    level: levelFromTension(tension.level),
    category: tension.category === "workload" ? "organization" : tension.category,
    title: `行动建议：${tension.title}`,
    reason: tension.description,
    recommendation: tension.recommendation,
    expectedImpact: "把被观察到的张力转成一次可验证的组织调整。",
    evidence: tension.evidence,
  })) satisfies Intervention[]

  const risk = calculateRiskResponses(context)
  const relationship = calculateRelationshipPlans(context).slice(0, 1)
  const rule = calculateRuleRecommendations(context).slice(0, 1)

  return [...risk, ...tensions, ...relationship, ...rule].slice(0, 6)
}

export function calculateOrganizationFocus(context: InterventionContext): OrganizationFocus[] {
  const trajectory = calculateFutureTrajectory(context)
  const tensions = calculateOrganizationTensions(context)
  const emergence = calculateEmergenceSignals(context)
  const topTension = tensions[0]
  const topSignal = emergence[0]

  return [
    {
      horizon: "short",
      title: topTension ? `处理：${topTension.title}` : "保持任务闭环",
      reason: topTension ? topTension.description : "当前没有明显失衡，短期重点是保持完成、复盘和归档节奏。",
    },
    {
      horizon: "mid",
      title: topSignal ? `放大：${topSignal.title}` : "沉淀更多制度证据",
      reason: topSignal ? topSignal.description : "中期重点是把复盘经验转成稳定规则。",
    },
    {
      horizon: "long",
      title: `走向：${trajectory.projectedState}`,
      reason: `本地规则推导：${trajectory.reasons.slice(0, 2).join(" / ")}`,
    },
  ]
}

export function calculateNextAgentAction(officialId: string, context: InterventionContext): Intervention {
  const dynamics = calculateAgentDynamics(officialId, context)
  const name = officialName(context, officialId)
  const topTension = dynamics.tensions[0]
  const topSignal = dynamics.emergenceSignals[0]

  if (topTension) {
    return {
      id: `NEXT-ACTION-${officialId}-TENSION`,
      level: levelFromTension(topTension.level),
      category: topTension.category === "workload" ? "organization" : topTension.category,
      title: `${name} 的下一步行动`,
      reason: topTension.description,
      recommendation: topTension.recommendation,
      expectedImpact: "降低个人任务张力，让成长路径更稳定。",
      evidence: topTension.evidence,
    }
  }

  return {
    id: `NEXT-ACTION-${officialId}-EMERGENCE`,
    level: "info",
    category: topSignal?.category === "organization" ? "organization" : topSignal?.category === "relationship" ? "collaboration" : topSignal?.category ?? "growth",
    title: `${name} 的下一步行动`,
    reason: topSignal?.description ?? "当前动态稳定，适合用一个低风险任务继续积累行为证据。",
    recommendation: topSignal?.category === "relationship" ? "继续安排协作任务，并保留复盘证据。" : "安排边界清晰的成长任务，并在完成后记录贡献和复盘。",
    expectedImpact: "把当前稳定趋势转成可复用的组织资产。",
    evidence: topSignal?.evidence ?? ["当前没有明显个人张力", "等待更多任务与复盘记录"],
  }
}
