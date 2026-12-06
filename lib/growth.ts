import type {
  AgentCapabilityScores,
  AgentExecutionResult,
  AgentGrowthEvent,
  AgentGrowthState,
  AgentNetworkStats,
  AgentPartnership,
  AgentProfile,
  AgentTrait,
  DynamicCapabilityChange,
  GrowthExplanation,
  GrowthExplanationItem,
  LocalMeritRecord,
  LocalRuleRecord,
  LocalTaskReview,
  ChronicleEvent,
  Official,
  OrganizationHealth,
  OrganizationEvolution,
  OrganizationMilestone,
  OrganizationMemory,
  OrganizationStage,
  HealthHistoryPoint,
  RelationshipHistory,
  RuleRecord,
  RuleImpact,
  Task,
  TaskReview,
} from "@/lib/types"
import { growthDeltaFromExecution } from "@/lib/result-feedback"
import {
  GROWTH_TASK_COMPLETED,
  GROWTH_TASK_REVIEW_PASSED,
  GROWTH_TASK_REJECTED,
  GROWTH_TASK_REJECTED_HIGH_RISK,
  GROWTH_RULE_CONTRIBUTION,
  GROWTH_LOCAL_REVIEW_PENALTY,
  GROWTH_STREAK_FAIL_PENALTY,
  CONTRIBUTION_TO_GROWTH_RATIO,
  LOCAL_MERIT_TO_GROWTH_RATIO,
  STREAK_FAIL_REJECT_THRESHOLD,
  CAPABILITY_BASELINE,
  TRAIT_EXECUTION_EXPERT_THRESHOLD,
  TRAIT_RISK_GUARD_THRESHOLD,
  TRAIT_RESEARCHER_THRESHOLD,
  TRAIT_PIONEER_THRESHOLD,
  TRAIT_COORDINATOR_THRESHOLD,
  TRAIT_RULE_BUILDER_THRESHOLD,
  TRAIT_LOCAL_REJECT_THRESHOLD,
  HEALTH_LEVEL_EXCELLENT,
  HEALTH_LEVEL_STABLE,
  HEALTH_LEVEL_BASIC,
  HEALTH_WEIGHT_COMPLETION,
  HEALTH_WEIGHT_REVIEW,
  HEALTH_WEIGHT_RULE,
  HEALTH_WEIGHT_ACTIVE,
  HEALTH_RULE_SCORE_PER_RULE,
  HEALTH_RISK_PENALTY_PER_FAILURE,
  HEALTH_RISK_PENALTY_CAP,
  IMPACT_HIGH_THRESHOLD,
  IMPACT_MEDIUM_THRESHOLD,
  MILESTONE_TASK_COUNT,
  MILESTONE_RULE_COUNT,
  MILESTONE_HEALTH_SCORE,
  MILESTONE_RANK_SEVEN_SCORE,
  RULE_FALLBACK_DATE,
} from "@/lib/growth-constants"

type GrowthContext = {
  officials: Official[]
  profiles: AgentProfile[]
  tasks: Task[]
  reviews: TaskReview[]
  rules: RuleRecord[]
  localTasks?: Task[]
  localMeritRecords?: LocalMeritRecord[]
  localReviews?: LocalTaskReview[]
  localRules?: LocalRuleRecord[]
  executionResults?: AgentExecutionResult[]
}

const taskCompleteStatuses = new Set(["已完成", "已归档"])
const taskRejectedStatuses = new Set(["已驳回"])
const highRiskValues = new Set(["高", "紧急"])

type RankBand = {
  min: number
  rank: string
}

const rankBands: RankBand[] = [
  { min: 0, rank: "从九品" },
  { min: 100, rank: "正九品" },
  { min: 200, rank: "从八品" },
  { min: 400, rank: "正八品" },
  { min: 700, rank: "从七品" },
  { min: 1000, rank: "正七品" },
]

const capabilityLabels: Record<keyof AgentCapabilityScores, string> = {
  execution: "执行力",
  planning: "规划力",
  review: "审查力",
  research: "研究力",
  stability: "稳定性",
  creativity: "创造力",
  costControl: "成本控制",
  riskAwareness: "风险意识",
}

function clamp(value: number, min = 0, max = 100) {
  return Math.max(min, Math.min(max, value))
}

function uniqueBy<T>(items: T[], getKey: (item: T) => string) {
  const seen = new Set<string>()
  return items.filter((item) => {
    const key = getKey(item)
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
}

function includesAny(text: string, words: string[]) {
  return words.some((word) => text.includes(word))
}

function safeArray<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : []
}

function safeText(value: unknown, fallback = "") {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback
}

function reviewFailureReasons(review: Partial<TaskReview>) {
  return safeArray(review.failureReasons)
}

function reviewLessons(review: Partial<TaskReview>) {
  return safeArray(review.lessons)
}

function reviewAgentImpacts(review: Partial<TaskReview>) {
  return safeArray(review.agentImpact)
}

function localReviewAgents(review: Partial<LocalTaskReview>) {
  return safeArray(review.relatedAgents)
}

function ruleAppliesTo(rule: Partial<RuleRecord | LocalRuleRecord>) {
  return safeArray(rule.appliesTo)
}

function reviewDate(review: Partial<TaskReview>) {
  return safeText(review.reviewedAt, safeText((review as { createdAt?: string }).createdAt, "2026-06-05")).slice(0, 10)
}

function taskDate(task: Task) {
  return safeText(task.dueAt, safeText(task.createdAt, "2026-06-05"))
}

export function calculateRankProgress(score: number) {
  const current = [...rankBands].reverse().find((band) => score >= band.min) ?? rankBands[0]
  const next = rankBands.find((band) => band.min > score)

  return {
    currentRank: current.rank,
    nextRank: next?.rank ?? null,
    currentScore: score,
    nextThreshold: next?.min ?? null,
    remainingToNext: next ? Math.max(0, next.min - score) : 0,
  }
}

function isCompleted(task: Task) {
  return task.status === "已完成" || task.status === "已归档"
}

function isRejected(task: Task) {
  return task.status === "已驳回"
}

function isHighRisk(task: Task) {
  return task.riskLevel === "高" || task.priority === "紧急"
}

function buildEvent(id: string, date: string, title: string, detail: string, delta: number, source: AgentGrowthEvent["source"], changes: string[]) {
  return {
    id,
    date,
    title,
    detail,
    delta,
    source,
    capabilityChanges: changes,
  }
}

function addCapability(
  changes: Map<keyof AgentCapabilityScores, { delta: number; reasons: string[] }>,
  key: keyof AgentCapabilityScores,
  delta: number,
  reason: string,
) {
  const current = changes.get(key) ?? { delta: 0, reasons: [] }
  current.delta += delta
  current.reasons.push(reason)
  changes.set(key, current)
}

function calculateTraits(
  officialId: string,
  tasks: Task[],
  reviews: TaskReview[],
  localReviews: LocalTaskReview[],
  rules: Array<RuleRecord | LocalRuleRecord>,
  getOfficialName: (id: string) => string,
): AgentTrait[] {
  const traits: AgentTrait[] = []
  const ownedTasks = tasks.filter((task) => task.ownerId === officialId)
  const reviewedTasks = tasks.filter((task) => task.reviewerId === officialId)
  const completedOwned = ownedTasks.filter(isCompleted).length
  const passedReviews = reviewedTasks.filter(isCompleted).length
  const researchTasks = ownedTasks.filter((task) => includesAny(`${task.title} ${task.description}`, ["方案", "调研", "技术选型", "战略"])).length
  const creativeTasks = ownedTasks.filter((task) => includesAny(`${task.title} ${task.description}`, ["创意", "发散", "探索", "原型"])).length
  const collaborations = tasks.filter((task) => task.ownerId === officialId || task.reviewerId === officialId).length
  const ruleCount = rules.filter((rule) => ruleAppliesTo(rule).includes(getOfficialName(officialId)) || ruleAppliesTo(rule).includes(officialId)).length
  const localRejectCount = localReviews.filter((review) => localReviewAgents(review).includes(officialId)).length
  const reviewImpactTags = reviews
    .flatMap((review) => reviewAgentImpacts(review))
    .filter((impact) => impact.officialId === officialId)
    .flatMap((impact) => safeArray(impact.newTags))

  if (completedOwned >= TRAIT_EXECUTION_EXPERT_THRESHOLD) {
    traits.push({ name: "执行专家", earnedAt: "2026-06-05", reason: `累计完成 ${completedOwned} 个负责人任务` })
  }
  if (passedReviews >= TRAIT_RISK_GUARD_THRESHOLD || officialId === "censorate") {
    traits.push({ name: "风险守卫者", earnedAt: "2026-06-05", reason: `审核通过任务 ${passedReviews} 次，能稳定识别风险` })
  }
  if (researchTasks >= TRAIT_RESEARCHER_THRESHOLD || officialId === "academy" || officialId === "council") {
    traits.push({ name: "战略研究员", earnedAt: "2026-06-05", reason: "多次参与方案、调研或方向判断任务" })
  }
  if (creativeTasks >= TRAIT_PIONEER_THRESHOLD || officialId === "bajie") {
    traits.push({ name: "开拓者", earnedAt: "2026-06-05", reason: "在创意和原型任务中提供发散路径" })
  }
  if (collaborations >= TRAIT_COORDINATOR_THRESHOLD || officialId === "secretariat") {
    traits.push({ name: "协调者", earnedAt: "2026-06-05", reason: "多次处在负责人或审核人协作链路中" })
  }
  if (ruleCount >= TRAIT_RULE_BUILDER_THRESHOLD || officialId === "archive") {
    traits.push({ name: "制度建设者", earnedAt: "2026-06-05", reason: "参与复盘规则沉淀与组织记忆维护" })
  }
  if (localRejectCount >= TRAIT_LOCAL_REJECT_THRESHOLD) {
    traits.push({ name: "复盘修正中", earnedAt: "2026-06-05", reason: "本地驳回复盘触发了能力修正" })
  }

  reviewImpactTags.slice(0, 2).forEach((tag) => {
    traits.push({ name: tag, earnedAt: "2026-06-05", reason: "来自历史复盘的 Agent 影响标签" })
  })

  return uniqueBy(traits, (trait) => trait.name)
}

function calculatePartnerships(officialId: string, tasks: Task[], officials: Official[]): AgentPartnership[] {
  const officialName = (id: string) => officials.find((official) => official.id === id)?.name ?? id
  const pairs = new Map<string, { total: number; success: number; titles: string[] }>()

  tasks.forEach((task) => {
    if (task.ownerId !== officialId && task.reviewerId !== officialId) {
      return
    }

    const partnerId = task.ownerId === officialId ? task.reviewerId : task.ownerId
    if (!partnerId || partnerId === officialId) {
      return
    }

    const current = pairs.get(partnerId) ?? { total: 0, success: 0, titles: [] }
    current.total += 1
    if (isCompleted(task)) {
      current.success += 1
    }
    current.titles.unshift(task.title)
    pairs.set(partnerId, current)
  })

  return Array.from(pairs.entries())
    .map(([partnerId, item]) => {
      const successRate = item.total === 0 ? 0 : Math.round((item.success / item.total) * 100)
      return {
        officialId: partnerId,
        name: officialName(partnerId),
        successfulCollaborations: item.success,
        totalCollaborations: item.total,
        successRate,
        collaborationScore: Math.min(100, Math.round(successRate * 0.7 + item.total * 8)),
        recentTaskTitles: item.titles.slice(0, 3),
      }
    })
    .sort((a, b) => b.collaborationScore - a.collaborationScore)
    .slice(0, 3)
}

function calculateDispatcherMetrics(tasks: Task[]) {
  const dispatched = tasks.filter((task) => task.ownerId !== "secretariat")
  const completed = dispatched.filter(isCompleted).length
  const rejected = dispatched.filter(isRejected).length
  const reviewed = dispatched.filter((task) => task.status === "待审核" || isCompleted(task) || isRejected(task)).length
  const highRiskHandled = dispatched.filter((task) => isHighRisk(task) && task.reviewerId === "censorate").length
  const highRisk = dispatched.filter(isHighRisk).length
  const dispatchSuccessRate = dispatched.length === 0 ? 0 : Math.round((completed / dispatched.length) * 100)
  const taskMatchAccuracy = dispatched.length === 0 ? 0 : Math.round(((completed + highRiskHandled - rejected) / Math.max(1, dispatched.length + highRisk)) * 100)
  const reviewPassRate = reviewed === 0 ? 0 : Math.round((completed / reviewed) * 100)

  return {
    dispatchSuccessRate,
    taskMatchAccuracy: clamp(taskMatchAccuracy),
    reviewPassRate,
    collaborationSatisfaction: clamp(Math.round((dispatchSuccessRate + taskMatchAccuracy + reviewPassRate) / 3)),
  }
}

export function calculateAgentGrowthState(officialId: string, context: GrowthContext): AgentGrowthState {
  const allTasks = [...context.tasks, ...(context.localTasks ?? [])]
  const allRules = [...context.rules, ...(context.localRules ?? [])]
  const profile = context.profiles.find((item) => item.officialId === officialId)
  const baseCapabilities = profile?.capabilities ?? {
    execution: CAPABILITY_BASELINE,
    planning: CAPABILITY_BASELINE,
    review: CAPABILITY_BASELINE,
    research: CAPABILITY_BASELINE,
    stability: CAPABILITY_BASELINE,
    creativity: CAPABILITY_BASELINE,
    costControl: CAPABILITY_BASELINE,
    riskAwareness: CAPABILITY_BASELINE,
  }
  const getOfficialName = (id: string) => context.officials.find((item) => item.id === id)?.name ?? id
  const events: AgentGrowthEvent[] = []
  const capabilityChanges = new Map<keyof AgentCapabilityScores, { delta: number; reasons: string[] }>()

  const ownedTasks = allTasks.filter((task) => task.ownerId === officialId)
  const reviewedTasks = allTasks.filter((task) => task.reviewerId === officialId)

  ownedTasks.forEach((task) => {
    if (isCompleted(task)) {
      addCapability(capabilityChanges, "execution", 2, `完成任务：${task.title}`)
      events.push(buildEvent(`task-owner-${task.id}`, task.dueAt, "完成任务", `${task.title}，负责人获得成长值 +10`, GROWTH_TASK_COMPLETED, "task", ["执行力 +2"]))
    }
    if (isRejected(task)) {
      const delta = isHighRisk(task) ? GROWTH_TASK_REJECTED_HIGH_RISK : GROWTH_TASK_REJECTED
      addCapability(capabilityChanges, "riskAwareness", 3, `驳回后进入复盘：${task.title}`)
      addCapability(capabilityChanges, "stability", -2, `任务被驳回：${task.title}`)
      events.push(
        buildEvent(
          `task-reject-${task.id}`,
          task.dueAt,
          "任务驳回",
          `${task.title}，负责人${isHighRisk(task) ? "高风险失败" : "被驳回"} ${delta}`,
          delta,
          "review",
          ["风险意识 +3", "稳定性 -2"],
        ),
      )
    }
    if (includesAny(`${task.title} ${task.description}`, ["方案", "调研", "战略", "技术选型"])) {
      addCapability(capabilityChanges, "planning", 2, `参与复杂任务：${task.title}`)
      addCapability(capabilityChanges, "research", 2, `参与复杂任务：${task.title}`)
    }
  })

  reviewedTasks.forEach((task) => {
    if (isCompleted(task)) {
      addCapability(capabilityChanges, "review", 2, `审核通过：${task.title}`)
      addCapability(capabilityChanges, "stability", 1, `审核通过：${task.title}`)
      events.push(buildEvent(`task-review-${task.id}`, task.dueAt, "审核通过", `${task.title}，审核人获得成长值 +5`, GROWTH_TASK_REVIEW_PASSED, "task", ["审查力 +2", "稳定性 +1"]))
    }
  })

  ;(context.localMeritRecords ?? []).filter((record) => record.officialId === officialId).forEach((record) => {
    const delta = Math.round(record.contribution * LOCAL_MERIT_TO_GROWTH_RATIO)
    events.push(buildEvent(`merit-${record.id}`, record.createdAt, "功劳入账", `${record.taskTitle}，贡献值 ${record.contribution} 折算成长值 +${delta}`, delta, "merit", []))
  })

  ;(context.executionResults ?? []).filter((result) => result.officialId === officialId).forEach((result) => {
    const delta = growthDeltaFromExecution(result)
    if (result.resultType === "implementation") addCapability(capabilityChanges, "execution", 2, `执行结果回填：${result.summary}`)
    if (result.resultType === "analysis") addCapability(capabilityChanges, "research", 2, `分析结果回填：${result.summary}`)
    if (result.resultType === "planning") addCapability(capabilityChanges, "planning", 2, `规划结果回填：${result.summary}`)
    if (result.resultType === "review") addCapability(capabilityChanges, "review", 2, `审核结果回填：${result.summary}`)
    events.push(buildEvent(`execution-${result.id}`, result.createdAt, "Agent 执行结果回填", `${result.runtimeName} 回填：${result.summary}，成长 ${delta >= 0 ? "+" : ""}${delta}`, delta, "task", []))
  })

  ;(context.localReviews ?? []).filter((review) => localReviewAgents(review).includes(officialId)).forEach((review) => {
    addCapability(capabilityChanges, "riskAwareness", 3, `本地复盘：${review.title}`)
    events.push(buildEvent(`local-review-${review.id}`, review.createdAt, "本地复盘", `${review.title}，驳回复盘触发成长值 -8，并提升风险意识`, GROWTH_LOCAL_REVIEW_PENALTY, "review", ["风险意识 +3"]))
  })

  allRules.filter((rule) => ruleAppliesTo(rule).includes(getOfficialName(officialId)) || ruleAppliesTo(rule).includes(officialId)).forEach((rule) => {
    addCapability(capabilityChanges, "planning", 1, `制度沉淀：${rule.title}`)
    addCapability(capabilityChanges, "stability", 1, `制度沉淀：${rule.title}`)
    events.push(buildEvent(`rule-${rule.id}`, "2026-06-05", "制度沉淀", `${rule.title}，参与制度建设成长值 +6`, GROWTH_RULE_CONTRIBUTION, "rule", ["规划力 +1", "稳定性 +1"]))
  })

  if (officialId === "secretariat") {
    const dispatcherMetrics = calculateDispatcherMetrics(allTasks)
    const dispatchDelta = Math.round(dispatcherMetrics.dispatchSuccessRate / 10) - Math.max(0, 8 - Math.round(dispatcherMetrics.taskMatchAccuracy / 15))
    addCapability(capabilityChanges, "planning", dispatchDelta >= 0 ? 3 : -3, "中书令调度成功率与匹配准确率被纳入评价")
    events.push(
      buildEvent(
        "dispatch-secretariat",
        "2026-06-05",
        "调度评价",
        `调度成功率 ${dispatcherMetrics.dispatchSuccessRate}%、匹配准确率 ${dispatcherMetrics.taskMatchAccuracy}%`,
        dispatchDelta,
        "dispatch",
        [dispatchDelta >= 0 ? "规划力 +3" : "规划力 -3"],
      ),
    )
  }

  const rejectedOwned = ownedTasks.filter(isRejected).length
  if (rejectedOwned >= STREAK_FAIL_REJECT_THRESHOLD) {
    addCapability(capabilityChanges, "stability", -3, "连续失败额外扣减")
    events.push(buildEvent(`streak-fail-${officialId}`, "2026-06-05", "连续失败扣减", `累计驳回 ${rejectedOwned} 次，额外成长值 -10`, GROWTH_STREAK_FAIL_PENALTY, "review", ["稳定性 -3"]))
  }

  const dynamicScores: DynamicCapabilityChange[] = (Object.entries(baseCapabilities) as [keyof AgentCapabilityScores, number][]).map(([key, before]) => {
    const change = capabilityChanges.get(key) ?? { delta: 0, reasons: [] }
    return {
      key,
      label: capabilityLabels[key],
      before,
      after: clamp(before + change.delta),
      delta: change.delta,
      reasons: change.reasons.slice(0, 3),
    }
  })

  const sortedEvents = events.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 10)
  const eventDelta = events.reduce((total, event) => total + event.delta, 0)
  const growthTrend = eventDelta > 0 ? "up" : eventDelta < 0 ? "down" : "flat"
  const explainedGrowthScore = calculateGrowthExplanation(officialId, context).growthScore

  return {
    officialId,
    growthScore: explainedGrowthScore,
    growthTrend,
    rank: calculateRankProgress(explainedGrowthScore),
    dynamicScores,
    traits: calculateTraits(officialId, allTasks, context.reviews, context.localReviews ?? [], allRules, getOfficialName),
    partnerships: calculatePartnerships(officialId, allTasks, context.officials),
    growthEvents: sortedEvents,
    dispatcherMetrics: officialId === "secretariat" ? calculateDispatcherMetrics(allTasks) : undefined,
  }
}

export function calculateAllAgentGrowthStates(context: GrowthContext) {
  return context.officials.map((official) => calculateAgentGrowthState(official.id, context))
}

export function calculateOrganizationHealth(context: GrowthContext): OrganizationHealth {
  const allTasks = [...context.tasks, ...(context.localTasks ?? [])]
  const allReviews = [...context.reviews, ...(context.localReviews ?? []).map(() => ({ result: "打回重做", contributionDelta: -8 }) as TaskReview)]
  const allRules = [...context.rules, ...(context.localRules ?? [])]
  const completedCount = allTasks.filter(isCompleted).length
  const reviewPassedCount = allReviews.filter((review) => review.result === "成功" || review.result === "部分成功").length
  const reviewFailedCount = allReviews.filter((review) => review.result === "失败" || review.result === "打回重做").length
  const activeAgentCount = new Set(allTasks.flatMap((task) => [task.ownerId, task.reviewerId])).size
  const highRiskFailures = allTasks.filter((task) => isRejected(task) && isHighRisk(task)).length + reviewFailedCount
  const taskCompletionRate = allTasks.length === 0 ? 0 : Math.round((completedCount / allTasks.length) * 100)
  const reviewPassRate = allReviews.length === 0 ? 0 : Math.round((reviewPassedCount / allReviews.length) * 100)
  const ruleScore = Math.min(100, allRules.length * HEALTH_RULE_SCORE_PER_RULE)
  const activeScore = Math.min(100, Math.round((activeAgentCount / Math.max(1, context.officials.length)) * 100))
  const riskPenalty = Math.min(HEALTH_RISK_PENALTY_CAP, highRiskFailures * HEALTH_RISK_PENALTY_PER_FAILURE)
  const score = clamp(Math.round(taskCompletionRate * HEALTH_WEIGHT_COMPLETION + reviewPassRate * HEALTH_WEIGHT_REVIEW + ruleScore * HEALTH_WEIGHT_RULE + activeScore * HEALTH_WEIGHT_ACTIVE - riskPenalty), 0, 100)
  const level = score >= HEALTH_LEVEL_EXCELLENT ? "高效运转" : score >= HEALTH_LEVEL_STABLE ? "稳定发展" : score >= HEALTH_LEVEL_BASIC ? "基本稳定" : "需要整顿"

  return {
    score,
    level,
    taskCompletionRate,
    reviewPassRate,
    ruleCount: allRules.length,
    activeAgentCount,
    riskPenalty,
    explanation: [
      `任务完成率 ${taskCompletionRate}%`,
      `审核通过率 ${reviewPassRate}%`,
      `制度数量 ${allRules.length} 条`,
      `活跃 Agent ${activeAgentCount} 位`,
      `高风险失败扣分 ${riskPenalty}`,
    ],
  }
}

function getAllTasks(context: GrowthContext) {
  return [...context.tasks, ...(context.localTasks ?? [])]
}

function getAllRules(context: GrowthContext) {
  return [...context.rules, ...(context.localRules ?? [])]
}

function getOfficialLabel(context: GrowthContext, officialId: string) {
  return context.officials.find((official) => official.id === officialId)?.name ?? officialId
}

function isTaskDone(task: Task) {
  return taskCompleteStatuses.has(task.status)
}

function isTaskRejected(task: Task) {
  return taskRejectedStatuses.has(task.status)
}

function isTaskHighRisk(task: Task) {
  return highRiskValues.has(task.riskLevel) || highRiskValues.has(task.priority)
}

function hasCreatedAt(value: unknown): value is { createdAt: string } {
  return typeof value === "object" && value !== null && "createdAt" in value && typeof (value as { createdAt?: unknown }).createdAt === "string"
}

function addExplanation(items: GrowthExplanationItem[], item: GrowthExplanationItem) {
  items.push(item)
}

export function calculateGrowthExplanation(officialId: string, context: GrowthContext): GrowthExplanation {
  const official = context.officials.find((item) => item.id === officialId)
  const allTasks = getAllTasks(context)
  const allRules = getAllRules(context)
  const officialName = getOfficialLabel(context, officialId)
  const items: GrowthExplanationItem[] = []
  const baseScore = 100

  addExplanation(items, {
    source: "base",
    label: "基础成长值",
    delta: baseScore,
    reason: "每个 Agent 从同一基线开始，避免静态画像直接决定成长。",
    relatedIds: [officialId],
  })

  const contributionDelta = Math.round((official?.contribution ?? 0) * CONTRIBUTION_TO_GROWTH_RATIO)
  if (contributionDelta !== 0) {
    addExplanation(items, {
      source: "merit",
      label: "历史贡献折算",
      delta: contributionDelta,
      reason: `${officialName} 的 mock 贡献值按 20% 折算为成长基线。`,
      relatedIds: [officialId],
    })
  }

  allTasks.filter((task) => task.ownerId === officialId).forEach((task) => {
    if (isTaskDone(task)) {
      addExplanation(items, {
        source: "task",
        label: "负责人任务完成",
        delta: GROWTH_TASK_COMPLETED,
        reason: `作为负责人完成「${task.title}」。`,
        relatedIds: [task.id],
      })
    }

    if (isTaskRejected(task)) {
      addExplanation(items, {
        source: "penalty",
        label: isTaskHighRisk(task) ? "高风险失败" : "任务驳回",
        delta: isTaskHighRisk(task) ? GROWTH_TASK_REJECTED_HIGH_RISK : GROWTH_TASK_REJECTED,
        reason: `负责的「${task.title}」被驳回${isTaskHighRisk(task) ? "，且属于高风险或紧急任务。" : "。"}。`,
        relatedIds: [task.id],
      })
    }
  })

  allTasks.filter((task) => task.reviewerId === officialId && isTaskDone(task)).forEach((task) => {
    addExplanation(items, {
      source: "review",
      label: "审核通过任务",
      delta: GROWTH_TASK_REVIEW_PASSED,
      reason: `作为审核人通过「${task.title}」。`,
      relatedIds: [task.id],
    })
  })

  ;(context.localMeritRecords ?? []).filter((record) => record.officialId === officialId).forEach((record) => {
    const delta = Math.round(record.contribution * LOCAL_MERIT_TO_GROWTH_RATIO)
    addExplanation(items, {
      source: "merit",
      label: "本地功劳折算",
      delta,
      reason: `「${record.taskTitle}」贡献值 ${record.contribution}，按 50% 折算。`,
      relatedIds: [record.id, record.taskId],
    })
  })

  ;(context.localReviews ?? []).filter((review) => localReviewAgents(review).includes(officialId)).forEach((review) => {
    addExplanation(items, {
      source: "penalty",
      label: "本地驳回复盘",
      delta: GROWTH_LOCAL_REVIEW_PENALTY,
      reason: `「${review.title}」生成驳回复盘，原因：${review.reason}。`,
      relatedIds: [review.id, review.taskId],
    })
  })

  ;(context.executionResults ?? []).filter((result) => result.officialId === officialId).forEach((result) => {
    const delta = growthDeltaFromExecution(result)
    addExplanation(items, {
      source: "execution-feedback",
      label: "Execution Feedback",
      delta,
      reason: `${result.runtimeName} 回填「${result.summary}」，结果类型：${result.resultType}${result.reviewDecision ? `，审核结论：${result.reviewDecision}` : ""}。`,
      relatedIds: [result.id, result.taskId],
    })
  })

  allRules
    .filter((rule) => ruleAppliesTo(rule).includes(officialName) || ruleAppliesTo(rule).includes(officialId))
    .forEach((rule) => {
      addExplanation(items, {
        source: "rule",
        label: "制度沉淀参与",
        delta: GROWTH_RULE_CONTRIBUTION,
        reason: `制度「${rule.title}」适用于该 Agent，说明其经验进入组织记忆。`,
        relatedIds: [rule.id, rule.sourceReviewId],
      })
    })

  const partnerships = calculateAgentNetworkStats(context).filter((pair) => pair.agentAId === officialId || pair.agentBId === officialId)
  partnerships
    .filter((pair) => pair.successCount > 0)
    .slice(0, 2)
    .forEach((pair) => {
      const partnerName = pair.agentAId === officialId ? pair.agentBName : pair.agentAName
      addExplanation(items, {
        source: "collaboration",
        label: "协作成功",
        delta: Math.min(20, pair.successCount * 4),
        reason: `与${partnerName}成功合作 ${pair.successCount} 次，合作成功率 ${pair.successRate}%。`,
        relatedIds: pair.recentTasks,
      })
    })

  if (officialId === "secretariat") {
    const metrics = calculateDispatcherMetrics(allTasks)
    const delta = Math.round(metrics.dispatchSuccessRate / 10) - Math.max(0, 8 - Math.round(metrics.taskMatchAccuracy / 15))
    addExplanation(items, {
      source: "dispatch",
      label: delta >= 0 ? "正确派发任务" : "派发匹配不足",
      delta,
      reason: `调度成功率 ${metrics.dispatchSuccessRate}%，任务匹配准确率 ${metrics.taskMatchAccuracy}%。`,
      relatedIds: ["secretariat-dispatch"],
    })
  }

  const rejectedOwned = allTasks.filter((task) => task.ownerId === officialId && isTaskRejected(task)).length
  if (rejectedOwned >= STREAK_FAIL_REJECT_THRESHOLD) {
    addExplanation(items, {
      source: "penalty",
      label: "连续驳回扣减",
      delta: GROWTH_STREAK_FAIL_PENALTY,
      reason: `负责人任务累计驳回 ${rejectedOwned} 次，触发连续失败扣减。`,
      relatedIds: [officialId],
    })
  }

  const growthScore = Math.max(0, Math.round(items.reduce((total, item) => total + item.delta, 0)))

  return {
    officialId,
    growthScore,
    baseScore,
    netGrowth: growthScore - baseScore,
    items,
  }
}

export function calculateAgentNetworkStats(context: GrowthContext): AgentNetworkStats[] {
  const pairs = new Map<string, { agentAId: string; agentBId: string; total: number; success: number; titles: string[] }>()

  getAllTasks(context).forEach((task) => {
    if (!task.ownerId || !task.reviewerId || task.ownerId === task.reviewerId) {
      return
    }

    const [agentAId, agentBId] = [task.ownerId, task.reviewerId].sort()
    const key = `${agentAId}::${agentBId}`
    const current = pairs.get(key) ?? { agentAId, agentBId, total: 0, success: 0, titles: [] }
    current.total += 1
    if (isTaskDone(task)) {
      current.success += 1
    }
    current.titles.unshift(task.title)
    pairs.set(key, current)
  })

  return Array.from(pairs.values())
    .map((pair) => ({
      agentAId: pair.agentAId,
      agentBId: pair.agentBId,
      agentAName: getOfficialLabel(context, pair.agentAId),
      agentBName: getOfficialLabel(context, pair.agentBId),
      totalCollaborations: pair.total,
      successCount: pair.success,
      successRate: pair.total === 0 ? 0 : Math.round((pair.success / pair.total) * 100),
      recentTasks: pair.titles.slice(0, 3),
    }))
    .sort((a, b) => b.totalCollaborations - a.totalCollaborations || b.successRate - a.successRate)
}

function countEntries(values: string[]) {
  const counts = new Map<string, number>()
  values.filter(Boolean).forEach((value) => counts.set(value, (counts.get(value) ?? 0) + 1))
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1])
}

function extractRiskHotspots(context: GrowthContext) {
  const keywords = ["认证", "权限", "重构", "移动端", "页面", "风险", "验收", "边界", "调度", "成本"]
  const evidence = [
    ...context.reviews.flatMap((review) => [...reviewFailureReasons(review), safeText(review.summary), ...reviewLessons(review)]),
    ...(context.localReviews ?? []).flatMap((review) => [review.title, review.reason, review.improvement]),
    ...getAllRules(context).flatMap((rule) => [rule.title, rule.reason]),
  ].map((item) => safeText(item)).filter(Boolean)

  return keywords
    .map((keyword) => {
      const matched = evidence.filter((item) => item.includes(keyword))
      return {
        keyword,
        count: matched.length,
        evidence: matched.slice(0, 3),
      }
    })
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)
}

export function calculateRuleImpact(context: GrowthContext): RuleImpact[] {
  const allRules = getAllRules(context)

  return allRules.map((rule) => {
    const sourceReview = context.reviews.find((review) => review.id === rule.sourceReviewId)
    const relatedTasks = getAllTasks(context).filter((task) =>
      [task.title, task.description, task.reviewResult].map((text) => safeText(text)).some((text) => text.length > 0 && (safeText(rule.title).includes(text) || safeText(rule.reason).includes(text))),
    )
    const failureWeight = sourceReview ? Math.max(1, reviewFailureReasons(sourceReview).length) : 1
    const beforePassRate = Math.max(35, 78 - failureWeight * 8)
    const afterPassRate = Math.min(96, beforePassRate + 12 + Math.min(10, relatedTasks.filter(isTaskDone).length * 3))

    return {
      ruleId: rule.id,
      title: rule.title,
      beforePassRate,
      afterPassRate,
      avoidedFailures: Math.max(1, failureWeight + relatedTasks.filter(isTaskDone).length),
      evidence: [
        sourceReview ? `来源复盘：${safeText(sourceReview.summary, sourceReview.id)}` : `来源复盘：${safeText(rule.sourceReviewId, "未关联复盘")}`,
        `制度原因：${safeText(rule.reason, "未记录制度原因")}`,
        `适用对象：${ruleAppliesTo(rule).join(" / ") || "未指定"}`,
      ],
    }
  })
}

function buildGrowthChronicleEvents(context: GrowthContext, growthStates: AgentGrowthState[]) {
  return growthStates.flatMap((state) =>
    state.growthEvents.map((event) => ({
      id: `${state.officialId}-${event.id}`,
      time: event.date,
      title: `${getOfficialLabel(context, state.officialId)}：${event.title}`,
      detail: event.detail,
      source: "growth" as const,
    })),
  )
}

function buildRuleChronicleEvents(allRules: Array<RuleRecord | LocalRuleRecord>) {
  return allRules.map((rule) => ({
    id: `rule-${rule.id}`,
    time: hasCreatedAt(rule) ? rule.createdAt.slice(0, 10) : RULE_FALLBACK_DATE,
    title: `制度沉淀：${rule.title}`,
    detail: rule.reason,
    source: "rule" as const,
  }))
}

function buildReviewChronicleEvents(reviews: TaskReview[]) {
  return reviews.slice(0, 5).map((review) => ({
    id: `review-${review.id}`,
    time: review.reviewedAt,
    title: `复盘形成：${review.id}`,
    detail: review.summary,
    source: "review" as const,
  }))
}

function buildExecutionChronicleEvents(context: GrowthContext, allTasks: Task[]) {
  return (context.executionResults ?? []).slice(0, 8).map((result) => ({
    id: `execution-${result.id}`,
    time: result.createdAt,
    title: `Agent 输出回填：${getOfficialLabel(context, result.officialId)}`,
    detail: `${result.runtimeName} 完成「${allTasks.find((task) => task.id === result.taskId)?.title ?? result.taskId}」：${result.summary}`,
    source: "growth" as const,
  }))
}

export function calculateOrganizationMemory(context: GrowthContext): OrganizationMemory {
  const allTasks = getAllTasks(context)
  const allRules = getAllRules(context)
  const growthStates = calculateAllAgentGrowthStates(context)
  const network = calculateAgentNetworkStats(context)
  const activityCounts = countEntries(allTasks.flatMap((task) => [task.ownerId, task.reviewerId]))
  const mostActive = activityCounts[0]
  const failureReasons = countEntries([
    ...context.reviews.flatMap((review) => reviewFailureReasons(review)),
    ...(context.localReviews ?? []).map((review) => safeText(review.reason)),
  ])
  const ruleImpacts = calculateRuleImpact(context).sort((a, b) => b.afterPassRate - a.afterPassRate)
  const mostSuccessfulPair =
    network
      .filter((pair) => pair.totalCollaborations > 0)
      .sort((a, b) => b.successRate - a.successRate || b.totalCollaborations - a.totalCollaborations)[0] ?? null
  const growthEvents = buildGrowthChronicleEvents(context, growthStates)
  const ruleEvents = buildRuleChronicleEvents(allRules)
  const reviewEvents = buildReviewChronicleEvents(context.reviews)
  const executionEvents = buildExecutionChronicleEvents(context, allTasks)

  return {
    newRulesCount: allRules.length,
    newGrowthEventsCount: growthEvents.length,
    mostActiveAgent: mostActive
      ? {
          officialId: mostActive[0],
          name: getOfficialLabel(context, mostActive[0]),
          activityCount: mostActive[1],
        }
      : null,
    mostSuccessfulPair,
    mostCommonFailureReason: failureReasons[0] ? { reason: failureReasons[0][0], count: failureReasons[0][1] } : null,
    riskHotspots: extractRiskHotspots(context),
    effectiveRules: ruleImpacts.slice(0, 5),
    chronicle: [...executionEvents, ...growthEvents, ...ruleEvents, ...reviewEvents].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 12),
  }
}

function impactFromDelta(delta: number): ChronicleEvent["impact"] {
  return Math.abs(delta) >= IMPACT_HIGH_THRESHOLD ? "high" : Math.abs(delta) >= IMPACT_MEDIUM_THRESHOLD ? "medium" : "low"
}

function dateFromTask(task: Task) {
  return taskDate(task)
}

function calculateHealthTrend(context: GrowthContext): HealthHistoryPoint[] {
  const allTasks = getAllTasks(context)
  const allRules = getAllRules(context)
  const orderedDates = Array.from(
    new Set([
      "2026-06-01",
      ...allTasks.map((task) => task.createdAt).filter(Boolean),
      ...allTasks.map((task) => task.dueAt).filter(Boolean),
      ...context.reviews.map((review) => reviewDate(review)),
      ...(context.localReviews ?? []).map((review) => safeText(review.createdAt, "2026-06-05").slice(0, 10)),
      "2026-06-05",
    ]),
  )
    .sort()
    .slice(-7)

  return orderedDates.map((date) => {
    const completedBefore = allTasks.filter((task) => dateFromTask(task) <= date && isTaskDone(task)).length
    const failedBefore = allTasks.filter((task) => dateFromTask(task) <= date && isTaskRejected(task)).length
    const ruleCount = allRules.filter((rule) => (hasCreatedAt(rule) ? rule.createdAt.slice(0, 10) <= date : true)).length
    const activeAgents = new Set(allTasks.filter((task) => safeText(task.createdAt, "2026-06-05") <= date).flatMap((task) => [task.ownerId, task.reviewerId].filter(Boolean))).size
    const score = clamp(70 + completedBefore * 3 + ruleCount * 2 + activeAgents - failedBefore * 5, 0, 100)
    const reasons = [
      completedBefore > 0 ? `完成任务累计 ${completedBefore} 个` : "完成任务仍在积累",
      ruleCount > 0 ? `制度沉淀累计 ${ruleCount} 条` : "制度仍待沉淀",
      activeAgents > 0 ? `活跃 Agent ${activeAgents} 位` : "协作网络尚未展开",
      failedBefore > 0 ? `驳回/失败累计 ${failedBefore} 个，形成健康度扣减` : "暂无本地驳回扣减",
    ]

    return { date, score, reasons }
  })
}

function calculateRelationshipEvolution(context: GrowthContext): RelationshipHistory[] {
  const histories: RelationshipHistory[] = []
  const seen = new Set<string>()
  const sortedTasks = [...getAllTasks(context)].sort((a, b) => dateFromTask(a).localeCompare(dateFromTask(b)))
  const pairSuccessCounts = new Map<string, number>()

  sortedTasks.forEach((task) => {
    if (!task.ownerId || !task.reviewerId || task.ownerId === task.reviewerId) {
      return
    }

    const [agentAId, agentBId] = [task.ownerId, task.reviewerId].sort()
    const key = `${agentAId}::${agentBId}`
    const agentAName = getOfficialLabel(context, agentAId)
    const agentBName = getOfficialLabel(context, agentBId)

    if (!seen.has(key)) {
      seen.add(key)
      histories.push({
        agentAId,
        agentBId,
        agentAName,
        agentBName,
        date: task.createdAt,
        event: `首次合作：${task.title}`,
        delta: 3,
      })
    }

    if (isTaskDone(task)) {
      const nextSuccess = (pairSuccessCounts.get(key) ?? 0) + 1
      pairSuccessCounts.set(key, nextSuccess)
      histories.push({
        agentAId,
        agentBId,
        agentAName,
        agentBName,
        date: dateFromTask(task),
        event: `合作成功：${task.title}`,
        delta: nextSuccess >= 5 ? 10 : 4,
      })
    }

    if (isTaskRejected(task)) {
      histories.push({
        agentAId,
        agentBId,
        agentAName,
        agentBName,
        date: dateFromTask(task),
        event: `合作受挫：${task.title}`,
        delta: isTaskHighRisk(task) ? -6 : -3,
      })
    }
  })

  return histories.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 12)
}

function calculateOrganizationStage(context: GrowthContext, health: OrganizationHealth, networkCount: number, growthEventCount: number): OrganizationStage {
  const ruleCount = getAllRules(context).length
  const stageScore = clamp(Math.round(health.score * 0.45 + Math.min(100, ruleCount * 10) * 0.2 + Math.min(100, growthEventCount * 2) * 0.2 + Math.min(100, networkCount * 12) * 0.15), 0, 100)
  const bands = [
    { min: 0, label: "萌芽期" },
    { min: 21, label: "探索期" },
    { min: 41, label: "成长期" },
    { min: 61, label: "稳定期" },
    { min: 81, label: "繁荣期" },
  ]
  const current = [...bands].reverse().find((band) => stageScore >= band.min) ?? bands[0]
  const next = bands.find((band) => band.min > stageScore)
  const requirements: string[] = []

  if (next) {
    if (health.score < next.min) requirements.push(`组织健康度提升 ${next.min - health.score} 分`)
    if (ruleCount < 5) requirements.push(`继续沉淀 ${5 - ruleCount} 条制度`)
    if (networkCount < 4) requirements.push(`形成 ${4 - networkCount} 组稳定合作关系`)
    if (growthEventCount < 20) requirements.push(`积累 ${20 - growthEventCount} 条成长事件`)
  } else {
    requirements.push("保持高完成率、低风险失败和稳定制度更新")
  }

  return {
    stage: current.label,
    score: stageScore,
    nextStage: next?.label ?? null,
    remaining: next ? next.min - stageScore : 0,
    requirements,
  }
}

function calculateMilestones(context: GrowthContext, health: OrganizationHealth, network: AgentNetworkStats[], growthStates: AgentGrowthState[]): OrganizationMilestone[] {
  const allTasks = getAllTasks(context)
  const allRules = getAllRules(context)
  const completedCount = allTasks.filter(isTaskDone).length
  const bestPair = network.find((pair) => pair.successCount > 0)
  const highRankAgent = growthStates.find((state) => state.rank.currentRank === "正七品" || state.growthScore >= MILESTONE_RANK_SEVEN_SCORE)

  return [
    {
      id: "MILESTONE-TASK-50",
      date: "2026-06-05",
      title: "完成第 50 个任务",
      description: completedCount >= MILESTONE_TASK_COUNT ? `已完成 ${completedCount} 个任务。` : `当前完成 ${completedCount} 个，还差 ${MILESTONE_TASK_COUNT - completedCount} 个。`,
      achieved: completedCount >= MILESTONE_TASK_COUNT,
    },
    {
      id: "MILESTONE-RULE-10",
      date: "2026-06-05",
      title: "沉淀第 10 条制度",
      description: allRules.length >= MILESTONE_RULE_COUNT ? `已沉淀 ${allRules.length} 条制度。` : `当前制度 ${allRules.length} 条，还差 ${MILESTONE_RULE_COUNT - allRules.length} 条。`,
      achieved: allRules.length >= MILESTONE_RULE_COUNT,
    },
    {
      id: "MILESTONE-FIRST-PARTNER",
      date: "2026-06-05",
      title: "出现第 1 个最佳搭档",
      description: bestPair ? `${bestPair.agentAName} + ${bestPair.agentBName} 已形成成功合作。` : "还需要至少一组成功协作。",
      achieved: Boolean(bestPair),
    },
    {
      id: "MILESTONE-HEALTH-90",
      date: "2026-06-05",
      title: "组织健康度达到 90+",
      description: health.score >= MILESTONE_HEALTH_SCORE ? `当前健康度 ${health.score}。` : `当前健康度 ${health.score}，还差 ${MILESTONE_HEALTH_SCORE - health.score}。`,
      achieved: health.score >= MILESTONE_HEALTH_SCORE,
    },
    {
      id: "MILESTONE-RANK-SEVEN",
      date: "2026-06-05",
      title: "Agent 晋升正七品",
      description: highRankAgent ? `${getOfficialLabel(context, highRankAgent.officialId)} 已达到 ${highRankAgent.rank.currentRank}。` : "还没有 Agent 达到正七品自动品级。",
      achieved: Boolean(highRankAgent),
    },
  ]
}

function calculateChronicle(context: GrowthContext, health: OrganizationHealth, stage: OrganizationStage, network: AgentNetworkStats[], relationshipHistory: RelationshipHistory[], milestones: OrganizationMilestone[]): ChronicleEvent[] {
  const events: ChronicleEvent[] = []

  getAllRules(context).forEach((rule) => {
    events.push({
      id: `chronicle-rule-${rule.id}`,
      date: hasCreatedAt(rule) ? rule.createdAt.slice(0, 10) : "2026-06-05",
      title: `制度上线：${safeText(rule.title, "未命名制度")}`,
      description: safeText(rule.reason, "制度原因暂未记录"),
      impact: rule.severity === "高" ? "high" : rule.severity === "中" ? "medium" : "low",
      category: "rule",
      relatedAgents: ruleAppliesTo(rule),
      relatedTasks: [safeText(rule.sourceReviewId, rule.id)],
    })
  })

  context.reviews.forEach((review) => {
    const failureReasons = reviewFailureReasons(review)
    if (failureReasons.length > 0) {
      events.push({
        id: `chronicle-failure-${review.id}`,
        date: reviewDate(review),
        title: `${safeText(review.projectId, "未关联项目")} 出现复盘风险`,
        description: safeText(failureReasons[0], safeText(review.summary, "复盘记录了一个待治理风险")),
        impact: review.result === "打回重做" || review.result === "失败" ? "high" : "medium",
        category: "failure",
        relatedAgents: [review.ownerId, review.reviewerId].filter(Boolean),
        relatedTasks: [review.taskId].filter(Boolean),
      })
    }
  })

  ;(context.executionResults ?? []).slice(0, 8).forEach((result) => {
    const task = getAllTasks(context).find((item) => item.id === result.taskId)
    events.push({
      id: `chronicle-execution-${result.id}`,
      date: result.createdAt.slice(0, 10),
      title: `${getOfficialLabel(context, result.officialId)} 回填 Agent 执行结果`,
      description:
        result.resultType === "implementation"
          ? `${result.runtimeName} 完成：${task?.title ?? result.taskId}。修改 ${result.modifiedFiles?.length ?? 0} 个文件，Build：${result.buildStatus ?? "not-applicable"}。`
          : result.resultType === "review"
            ? `${result.runtimeName} 审核：${task?.title ?? result.taskId}。结论：${result.reviewDecision ?? "needs-revision"}。`
            : `${result.runtimeName} 输出：${result.summary}`,
      impact: result.reviewDecision === "rejected" ? "high" : "medium",
      category: result.reviewDecision === "rejected" ? "failure" : "growth",
      relatedAgents: [result.officialId],
      relatedTasks: [result.taskId],
    })
  })

  relationshipHistory.slice(0, 6).forEach((history, index) => {
    events.push({
      id: `chronicle-relationship-${history.agentAId}-${history.agentBId}-${history.date}-${history.delta}-${index}`,
      date: history.date,
      title: `${history.agentAName} ↔ ${history.agentBName}`,
      description: history.event,
      impact: impactFromDelta(history.delta),
      category: "partnership",
      relatedAgents: [history.agentAId, history.agentBId],
      relatedTasks: [],
    })
  })

  milestones.filter((milestone) => milestone.achieved).forEach((milestone) => {
    events.push({
      id: `chronicle-${milestone.id}`,
      date: milestone.date,
      title: milestone.title,
      description: milestone.description,
      impact: "high",
      category: "milestone",
      relatedAgents: [],
      relatedTasks: [],
    })
  })

  if (health.score >= HEALTH_LEVEL_STABLE) {
    events.push({
      id: "chronicle-health-stable",
      date: "2026-06-05",
      title: `组织进入${stage.stage}`,
      description: `组织健康度 ${health.score}，阶段分 ${stage.score}。`,
      impact: health.score >= HEALTH_LEVEL_EXCELLENT ? "high" : "medium",
      category: "health",
      relatedAgents: [],
      relatedTasks: [],
    })
  }

  const strongest = network[0]
  if (strongest) {
    events.push({
      id: "chronicle-strongest-network",
      date: "2026-06-05",
      title: `最强关系组合形成`,
      description: `${strongest.agentAName} 与 ${strongest.agentBName} 合作 ${strongest.totalCollaborations} 次，成功率 ${strongest.successRate}%。`,
      impact: strongest.successRate >= 80 ? "high" : "medium",
      category: "partnership",
      relatedAgents: [strongest.agentAId, strongest.agentBId],
      relatedTasks: strongest.recentTasks,
    })
  }

  return events.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 14)
}

function calculateEvolutionSummary(healthTrend: HealthHistoryPoint[], stage: OrganizationStage, milestones: OrganizationMilestone[], relationshipHistory: RelationshipHistory[]) {
  const first = healthTrend[0]?.score ?? 0
  const last = healthTrend[healthTrend.length - 1]?.score ?? first
  const achievedMilestones = milestones.filter((milestone) => milestone.achieved).length
  const positiveRelations = relationshipHistory.filter((item) => item.delta > 0).length
  const negativeRelations = relationshipHistory.filter((item) => item.delta < 0).length
  const trendText = last >= first ? "组织变得更稳定" : "组织健康度出现回落"

  return [
    `${trendText}：本地派生健康度从 ${first} 到 ${last}。`,
    `当前组织处于「${stage.stage}」，${stage.nextStage ? `距离「${stage.nextStage}」还差 ${stage.remaining} 阶段分。` : "已处于最高阶段，需要保持治理质量。"}`,
    `过去事件显示关系网络${positiveRelations >= negativeRelations ? "正在增强" : "需要修复"}：正向关系事件 ${positiveRelations} 条，负向关系事件 ${negativeRelations} 条。`,
    `已达成组织里程碑 ${achievedMilestones}/${milestones.length} 个。`,
  ]
}

export function calculateOrganizationEvolution(context: GrowthContext): OrganizationEvolution {
  const health = calculateOrganizationHealth(context)
  const growthStates = calculateAllAgentGrowthStates(context)
  const network = calculateAgentNetworkStats(context)
  const relationshipHistory = calculateRelationshipEvolution(context)
  const growthEventCount = growthStates.reduce((total, state) => total + state.growthEvents.length, 0)
  const stage = calculateOrganizationStage(context, health, network.length, growthEventCount)
  const milestones = calculateMilestones(context, health, network, growthStates)
  const healthTrend = calculateHealthTrend(context)
  const chronicle = calculateChronicle(context, health, stage, network, relationshipHistory, milestones)

  return {
    stage,
    healthTrend,
    chronicle,
    relationshipHistory,
    milestones,
    summary: calculateEvolutionSummary(healthTrend, stage, milestones, relationshipHistory),
  }
}
