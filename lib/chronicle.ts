import { calculateAgentNetworkStats, calculateAllAgentGrowthStates, calculateOrganizationEvolution, calculateOrganizationHealth, calculateRuleImpact } from "@/lib/growth"
import type {
  AgentProfile,
  ChronicleCenter,
  ChronicleEvent,
  HeadlineEvent,
  ImpactChain,
  LocalMeritRecord,
  LocalRuleRecord,
  LocalTaskReview,
  LearningLoop,
  Official,
  OrganizationStory,
  RelationshipStory,
  RuleRecord,
  RuleLifecycle,
  Task,
  TaskReview,
} from "@/lib/types"

type ChronicleContext = {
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

function allTasks(context: ChronicleContext) {
  return [...context.tasks, ...(context.localTasks ?? [])]
}

function allRules(context: ChronicleContext) {
  return [...context.rules, ...(context.localRules ?? [])]
}

function officialName(context: ChronicleContext, officialId: string) {
  return context.officials.find((official) => official.id === officialId)?.name ?? officialId
}

function safeArray<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : []
}

function safeText(value: unknown, fallback = "") {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback
}

function reviewFailures(review: Partial<TaskReview>) {
  return safeArray(review.failureReasons)
}

function ruleAgents(rule: Partial<RuleRecord | LocalRuleRecord> | undefined) {
  return safeArray(rule?.appliesTo)
}

function reviewDate(review: Partial<TaskReview>) {
  return safeText(review.reviewedAt, "2026-06-05").slice(0, 10)
}

function taskDate(task: Task) {
  return safeText(task.dueAt, safeText(task.createdAt, "2026-06-05"))
}

function isDone(task: Task) {
  return task.status === "已完成" || task.status === "已归档"
}

function isRejected(task: Task) {
  return task.status === "已驳回"
}

function highImpactClass(delta: number): ChronicleEvent["impact"] {
  return Math.abs(delta) >= 10 ? "high" : Math.abs(delta) >= 5 ? "medium" : "low"
}

function event(input: ChronicleEvent): ChronicleEvent {
  return input
}

export function calculateRelationshipChronicle(context: ChronicleContext): ChronicleEvent[] {
  const evolution = calculateOrganizationEvolution(context)

  return evolution.relationshipHistory.map((item) =>
    event({
      id: `REL-${item.agentAId}-${item.agentBId}-${item.date}-${item.delta}`,
      date: item.date,
      title: `${item.agentAName} 与 ${item.agentBName} 的关系发生变化`,
      description:
        item.delta > 0
          ? `${item.event}。这段协作让组织更倾向于在类似任务中复用这对组合。`
          : `${item.event}。这次受挫提醒组织需要重新校准职责边界。`,
      impact: highImpactClass(item.delta),
      category: "partnership",
      relatedAgents: [item.agentAId, item.agentBId],
      relatedTasks: [],
    }),
  )
}

export function calculateRuleChronicle(context: ChronicleContext): ChronicleEvent[] {
  const impacts = calculateRuleImpact(context)

  return impacts.map((impact) => {
    const rule = allRules(context).find((item) => item.id === impact.ruleId)
    return event({
      id: `RULE-CHRONICLE-${impact.ruleId}`,
      date: rule && "createdAt" in rule && typeof rule.createdAt === "string" ? rule.createdAt.slice(0, 10) : "2026-06-05",
      title: `制度成为组织资产：${impact.title}`,
      description: `这条制度从复盘中沉淀出来，派生通过率从 ${impact.beforePassRate}% 提升到 ${impact.afterPassRate}%，预计避免失败 ${impact.avoidedFailures} 次。`,
      impact: impact.afterPassRate - impact.beforePassRate >= 12 ? "high" : "medium",
      category: "rule",
      relatedAgents: ruleAgents(rule),
      relatedTasks: [safeText(rule?.sourceReviewId, impact.ruleId)],
    })
  })
}

export function calculatePersonalChronicle(officialId: string, context: ChronicleContext): ChronicleEvent[] {
  const name = officialName(context, officialId)
  const growthState = calculateAllAgentGrowthStates(context).find((state) => state.officialId === officialId)
  const relationshipEvents = calculateRelationshipChronicle(context).filter((item) => item.relatedAgents.includes(officialId))
  const ruleEvents = calculateRuleChronicle(context).filter((item) => item.relatedAgents.includes(name) || item.relatedAgents.includes(officialId))
  const taskEvents = allTasks(context)
    .filter((task) => task.ownerId === officialId || task.reviewerId === officialId)
    .map((task) =>
      event({
        id: `PERSONAL-TASK-${officialId}-${task.id}`,
        date: taskDate(task),
        title: isDone(task) ? `${name} 完成了一次组织职责` : isRejected(task) ? `${name} 经历了一次失败修正` : `${name} 进入任务链路`,
        description: isDone(task)
          ? `在「${task.title}」中，${name} 作为${task.ownerId === officialId ? "负责人" : "审核人"}留下了可追溯贡献。`
          : isRejected(task)
            ? `「${task.title}」被驳回，成为 ${name} 后续修正能力边界的历史节点。`
            : `「${task.title}」仍在推进中，记录为 ${name} 的当前履历。`,
        impact: isRejected(task) ? "medium" : isDone(task) ? "high" : "low",
        category: isRejected(task) ? "failure" : "growth",
        relatedAgents: [officialId],
        relatedTasks: [task.id],
      }),
    )
  const traitEvents =
    growthState?.traits.map((trait) =>
      event({
        id: `PERSONAL-TRAIT-${officialId}-${trait.name}`,
        date: trait.earnedAt,
        title: `${name} 获得标签：${trait.name}`,
        description: trait.reason,
        impact: "medium",
        category: "growth",
        relatedAgents: [officialId],
        relatedTasks: [],
      }),
    ) ?? []
  const rankEvent = growthState
    ? [
        event({
          id: `PERSONAL-RANK-${officialId}-${growthState.rank.currentRank}`,
          date: "2026-06-05",
          title: `${name} 达到自动品级：${growthState.rank.currentRank}`,
          description: `成长值 ${growthState.growthScore} 将 ${name} 推进到当前自动品级。`,
          impact: growthState.growthScore >= 700 ? "high" : "medium",
          category: "milestone",
          relatedAgents: [officialId],
          relatedTasks: [],
        }),
      ]
    : []

  return [...taskEvents, ...traitEvents, ...relationshipEvents, ...ruleEvents, ...rankEvent]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 12)
}

export function calculateOrganizationStory(context: ChronicleContext): OrganizationStory {
  const tasks = allTasks(context)
  const rules = allRules(context)
  const network = calculateAgentNetworkStats(context)
  const healthTrend = calculateOrganizationEvolution(context).healthTrend
  const healthStart = healthTrend[0]?.score ?? calculateOrganizationHealth(context).score
  const healthEnd = healthTrend[healthTrend.length - 1]?.score ?? healthStart
  const completed = tasks.filter(isDone).length
  const failures = tasks.filter(isRejected).length + context.reviews.filter((review) => reviewFailures(review).length > 0).length
  const bestPair = network.find((pair) => pair.successCount > 0)

  return {
    title: "过去 30 天的组织故事",
    summary: `过去 30 天，Digital Court 完成了 ${completed} 个任务，沉淀 ${rules.length} 条制度，形成 ${network.length} 组可追踪协作关系。`,
    changed: bestPair
      ? `${bestPair.agentAName} 与 ${bestPair.agentBName} 成为最清晰的协作线索；组织健康度从 ${healthStart} 变化到 ${healthEnd}。`
      : `组织健康度从 ${healthStart} 变化到 ${healthEnd}，协作网络仍在积累。`,
    futureMeaning:
      failures > 0
        ? `失败与复盘正在推动制度化，下一步应把高频风险转化为更明确的检查项。`
        : `组织保持稳定推进，下一步可以把有效组合固化为派工策略。`,
    evidence: [
      `完成任务：${completed}`,
      `制度数量：${rules.length}`,
      `协作关系：${network.length}`,
      `失败/复盘风险：${failures}`,
    ],
  }
}

export function calculateChronicleCenter(context: ChronicleContext): ChronicleCenter {
  const evolution = calculateOrganizationEvolution(context)
  const relationshipChronicle = calculateRelationshipChronicle(context)
  const ruleChronicle = calculateRuleChronicle(context)
  const taskChronicle = allTasks(context).map((task) =>
    event({
      id: `TASK-CHRONICLE-${task.id}`,
      date: taskDate(task),
      title: isDone(task) ? `${task.title} 完成，组织能力被推进` : isRejected(task) ? `${task.title} 被驳回，组织进入修正` : `${task.title} 进入组织队列`,
      description: isDone(task)
        ? `${officialName(context, task.ownerId)} 与 ${officialName(context, task.reviewerId)} 在这次任务中留下了可追踪结果。`
        : isRejected(task)
          ? `这次失败为后续复盘和制度沉淀提供了历史证据。`
          : `该任务仍处于组织运行链路中，等待形成后续历史。`,
      impact: isRejected(task) ? "high" : isDone(task) ? "medium" : "low",
      category: isRejected(task) ? "failure" : "growth",
      relatedAgents: [task.ownerId, task.reviewerId],
      relatedTasks: [task.id],
    }),
  )
  const milestoneChronicle = evolution.milestones
    .filter((milestone) => milestone.achieved)
    .map((milestone) =>
      event({
        id: `MILESTONE-CHRONICLE-${milestone.id}`,
        date: milestone.date,
        title: `里程碑达成：${milestone.title}`,
        description: milestone.description,
        impact: "high",
        category: "milestone",
        relatedAgents: [],
        relatedTasks: [],
      }),
    )
  const healthChronicle = evolution.healthTrend.slice(-2).map((point) =>
    event({
      id: `HEALTH-CHRONICLE-${point.date}`,
      date: point.date,
      title: `组织健康度记录为 ${point.score}`,
      description: point.reasons.join("；"),
      impact: point.score >= 85 ? "high" : point.score >= 75 ? "medium" : "low",
      category: "health",
      relatedAgents: [],
      relatedTasks: [],
    }),
  )
  const events = [...taskChronicle, ...relationshipChronicle, ...ruleChronicle, ...milestoneChronicle, ...healthChronicle]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 30)

  return {
    story: calculateOrganizationStory(context),
    events,
    relationshipChronicle,
    ruleChronicle,
  }
}

export function calculateHeadlineEvent(context: ChronicleContext): HeadlineEvent {
  const ruleLifecycle = calculateRuleLifecycle(context).find((rule) => rule.currentStage === "核心制度")
  const relationship = calculateRelationshipStory(context)[0]
  const center = calculateChronicleCenter(context)
  const topEvent = center.events.find((item) => item.impact === "high")

  if (ruleLifecycle) {
    return {
      id: `HEADLINE-${ruleLifecycle.ruleId}`,
      date: "2026-06-05",
      title: `组织关键事件：${ruleLifecycle.title} 成为核心制度`,
      summary: `${ruleLifecycle.impactSummary} 这不是单条规则的上线，而是一次从问题、复盘到制度资产的完整沉淀。`,
      impact: "high",
      category: "rule",
    }
  }

  if (relationship) {
    return {
      id: `HEADLINE-${relationship.agentAId}-${relationship.agentBId}`,
      date: "2026-06-05",
      title: relationship.title,
      summary: relationship.summary,
      impact: "high",
      category: "partnership",
    }
  }

  return {
    id: `HEADLINE-${topEvent?.id ?? "ORG"}`,
    date: topEvent?.date ?? "2026-06-05",
    title: topEvent?.title ?? "组织形成第一批可追踪记忆",
    summary: topEvent?.description ?? "Digital Court 已经能从任务、复盘、制度和协作中生成本地派生组织记忆。",
    impact: "high",
    category: topEvent?.category === "failure" ? "risk" : topEvent?.category === "rule" ? "rule" : topEvent?.category === "partnership" ? "partnership" : topEvent?.category === "milestone" ? "milestone" : "growth",
  }
}

export function calculateRelationshipStory(context: ChronicleContext): RelationshipStory[] {
  return calculateAgentNetworkStats(context)
    .filter((pair) => pair.totalCollaborations > 0)
    .slice(0, 4)
    .map((pair) => ({
      agentAId: pair.agentAId,
      agentBId: pair.agentBId,
      title: `${pair.agentAName} 与 ${pair.agentBName} 形成关系故事`,
      summary:
        pair.successCount > 0
          ? `${pair.agentAName} 与 ${pair.agentBName} 过去 30 天共同推进 ${pair.totalCollaborations} 个任务，成功率达到 ${pair.successRate}%。这段关系已经成为当前组织里可复用的协作经验。`
          : `${pair.agentAName} 与 ${pair.agentBName} 已经开始合作，但尚未形成稳定成功记录。组织需要继续观察这段关系。`,
      evidence: pair.recentTasks.length > 0 ? pair.recentTasks : [`合作次数：${pair.totalCollaborations}`, `成功次数：${pair.successCount}`],
    }))
}

export function calculateRuleLifecycle(context: ChronicleContext): RuleLifecycle[] {
  const impacts = calculateRuleImpact(context)

  return impacts.map((impact) => {
    const rule = allRules(context).find((item) => item.id === impact.ruleId)
    const sourceReview = context.reviews.find((review) => review.id === rule?.sourceReviewId)
    const date = rule && "createdAt" in rule && typeof rule.createdAt === "string" ? rule.createdAt.slice(0, 10) : sourceReview ? reviewDate(sourceReview) : "2026-06-05"
    const lift = impact.afterPassRate - impact.beforePassRate
    const currentStage = lift >= 12 ? "核心制度" : lift >= 8 ? "效果评估" : "制度生效"

    return {
      ruleId: impact.ruleId,
      title: impact.title,
      currentStage,
      impactSummary: `通过率从 ${impact.beforePassRate}% 提升到 ${impact.afterPassRate}%，预计避免失败 ${impact.avoidedFailures} 次。`,
      steps: [
        {
          stage: "发现问题",
          date: sourceReview ? reviewDate(sourceReview) : date,
          description: reviewFailures(sourceReview ?? {})[0] ?? "组织从复盘中识别出重复出现的问题。",
          achieved: true,
        },
        {
          stage: "形成复盘",
          date: sourceReview ? reviewDate(sourceReview) : date,
          description: sourceReview?.summary ?? `来源复盘 ${rule?.sourceReviewId ?? impact.ruleId} 被记录为制度证据。`,
          achieved: true,
        },
        {
          stage: "沉淀制度",
          date,
          description: `制度「${impact.title}」被写入组织记忆。`,
          achieved: true,
        },
        {
          stage: "制度上线",
          date,
          description: `适用对象：${ruleAgents(rule).join(" / ") || "待确认"}`,
          achieved: true,
        },
        {
          stage: "制度生效",
          date,
          description: `制度开始影响后续任务派发与审核口径。`,
          achieved: impact.afterPassRate >= impact.beforePassRate,
        },
        {
          stage: "效果评估",
          date: "2026-06-05",
          description: impact.evidence[0] ?? `通过率从 ${impact.beforePassRate}% 提升到 ${impact.afterPassRate}%。`,
          achieved: lift >= 8,
        },
        {
          stage: "核心制度",
          date: "2026-06-05",
          description: lift >= 12 ? "该制度具备升级为核心制度的证据。" : "该制度仍需更多任务验证后再升级为核心制度。",
          achieved: lift >= 12,
        },
      ],
    }
  })
}

export function calculateMemoryWall(context: ChronicleContext): ChronicleEvent[] {
  const center = calculateChronicleCenter(context)
  const relationshipEvents = calculateRelationshipChronicle(context).filter((event) => event.impact === "high")
  const ruleEvents = calculateRuleChronicle(context).filter((event) => event.impact === "high")

  return [...center.events.filter((event) => event.impact === "high"), ...relationshipEvents, ...ruleEvents]
    .filter((event, index, events) => events.findIndex((candidate) => candidate.id === event.id) === index)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 8)
}

export function calculateStorybook(context: ChronicleContext): OrganizationStory {
  return calculateOrganizationStory(context)
}

export function calculateRuleCausalChains(context: ChronicleContext): ImpactChain[] {
  const impacts = calculateRuleImpact(context)

  return calculateRuleLifecycle(context).map((lifecycle) => {
    const impact = impacts.find((item) => item.ruleId === lifecycle.ruleId)
    const sourceReviewId = lifecycle.steps[1]?.description.match(/R-\d{4}-\d{3}/)?.[0] ?? lifecycle.ruleId
    const problem = lifecycle.steps.find((step) => step.stage === "发现问题")
    const review = lifecycle.steps.find((step) => step.stage === "形成复盘")
    const rule = lifecycle.steps.find((step) => step.stage === "沉淀制度")
    const evaluation = lifecycle.steps.find((step) => step.stage === "效果评估")

    return {
      id: `RULE-CAUSE-${lifecycle.ruleId}`,
      title: `${lifecycle.title} 的制度因果链`,
      summary: `这条链路展示制度如何从问题、复盘走向执行结果。`,
      sourceEventId: sourceReviewId,
      steps: [
        {
          title: "问题出现",
          description: problem?.description ?? "组织在任务或复盘中发现重复问题。",
          type: "review",
        },
        {
          title: "复盘形成经验",
          description: review?.description ?? "复盘把问题转化为可复用经验。",
          type: "review",
        },
        {
          title: "制度沉淀",
          description: rule?.description ?? `制度「${lifecycle.title}」进入组织记忆。`,
          type: "rule",
        },
        {
          title: "执行与评估",
          description: evaluation?.description ?? lifecycle.impactSummary,
          type: "rule",
        },
      ],
      outcome: impact ? `通过率 ${impact.beforePassRate}% → ${impact.afterPassRate}%，预计避免失败 ${impact.avoidedFailures} 次。` : lifecycle.impactSummary,
      impactLevel: lifecycle.currentStage === "核心制度" ? "high" : lifecycle.currentStage === "效果评估" ? "medium" : "low",
    }
  })
}

export function calculateGrowthCausalChains(officialId: string, context: ChronicleContext): ImpactChain[] {
  const growthState = calculateAllAgentGrowthStates(context).find((state) => state.officialId === officialId)
  if (!growthState) return []

  const name = officialName(context, officialId)
  const eventChains: ImpactChain[] = growthState.growthEvents.slice(0, 4).map((growthEvent) => ({
    id: `GROWTH-CAUSE-${officialId}-${growthEvent.id}`,
    title: `${name} 的成长因果链：${growthEvent.title}`,
    summary: `这条链路说明 ${name} 的成长不是孤立分数，而是由任务、贡献、品级和标签共同推动。`,
    sourceEventId: growthEvent.id,
    steps: [
      {
        title: "事件发生",
        description: growthEvent.detail,
        type: growthEvent.source === "rule" ? "rule" : growthEvent.source === "review" ? "review" : "task",
      },
      {
        title: "成长值变化",
        description: `成长变化 ${growthEvent.delta > 0 ? "+" : ""}${growthEvent.delta}，能力变化：${growthEvent.capabilityChanges.join(" / ") || "暂无能力项变化"}`,
        type: "growth",
      },
      {
        title: "自动品级反馈",
        description: `${name} 当前自动品级为 ${growthState.rank.currentRank}，成长值为 ${growthState.growthScore}。`,
        type: "milestone",
      },
      {
        title: "人格标签沉淀",
        description: growthState.traits[0] ? `形成标签：${growthState.traits[0].name}。${growthState.traits[0].reason}` : "暂未形成稳定标签。",
        type: "growth",
      },
    ],
    outcome: `${name} 的履历中新增一条可解释成长路径。`,
    impactLevel: Math.abs(growthEvent.delta) >= 10 ? "high" : Math.abs(growthEvent.delta) >= 5 ? "medium" : "low",
  }))

  if (eventChains.length > 0) return eventChains

  const relatedTasks = context.tasks
    .filter((task) => task.ownerId === officialId || task.reviewerId === officialId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 3)

  if (relatedTasks.length === 0) {
    return [
      {
        id: `GROWTH-CAUSE-${officialId}-PROFILE-BASELINE`,
        title: `${name} 的职责基线因果链`,
        summary: "本地派生因果链：当前没有新增成长事件，因此使用静态画像解释其职责如何进入组织评价。",
        sourceEventId: officialId,
        steps: [
          {
            title: "角色被纳入组织画像",
            description: `${name} 具备固定职责、模型、擅长任务和缺点记录。`,
            type: "growth",
          },
          {
            title: "能力基线参与评估",
            description: `当前成长值 ${growthState.growthScore}，自动品级为 ${growthState.rank.currentRank}。`,
            type: "growth",
          },
          {
            title: "等待行为事件修正",
            description: "后续任务完成、驳回、制度沉淀和协作成功会继续改变这条成长路径。",
            type: "milestone",
          },
        ],
        outcome: `${name} 已进入可追溯成长系统，但还需要更多本地行为事件形成强因果链。`,
        impactLevel: "low",
      },
    ]
  }

  return relatedTasks.map<ImpactChain>((task) => ({
    id: `GROWTH-CAUSE-${officialId}-${task.id}-BASELINE`,
    title: `${name} 的任务职责因果链：${task.title}`,
    summary: "本地派生因果链：用既有任务记录解释该 Agent 如何通过负责或审核任务进入成长评价。",
    sourceEventId: task.id,
    steps: [
      {
        title: "任务进入组织流程",
        description: `${task.title} 属于项目 ${task.projectId}，当前状态为 ${task.status}。`,
        type: "task",
      },
      {
        title: task.ownerId === officialId ? "承担负责人职责" : "承担审核人职责",
        description: task.ownerId === officialId ? `${name} 负责执行该任务。` : `${name} 负责审核该任务。`,
        type: "growth",
      },
      {
        title: "状态影响成长解释",
        description: task.status === "已完成" ? "任务完成会进入贡献和成长计算。" : task.status === "已驳回" ? "任务驳回会进入复盘和风险修正。" : "任务仍在流转中，暂作为职责路径记录。",
        type: task.status === "已驳回" ? "review" : "growth",
      },
      {
        title: "自动品级反馈",
        description: `${name} 当前成长值 ${growthState.growthScore}，自动品级为 ${growthState.rank.currentRank}。`,
        type: "milestone",
      },
    ],
    outcome: `该链路说明 ${name} 的成长评价来自具体任务角色，而不是黑箱分数。`,
    impactLevel: task.riskLevel === "高" || task.priority === "紧急" ? "medium" : "low",
  }))
}

export function calculateRelationshipImpactChains(context: ChronicleContext): ImpactChain[] {
  return calculateRelationshipStory(context).map((story) => ({
    id: `REL-CAUSE-${story.agentAId}-${story.agentBId}`,
    title: `${story.title} 的协作因果链`,
    summary: "这条链路展示一段搭档关系如何从任务合作逐步形成组织经验。",
    sourceEventId: `${story.agentAId}-${story.agentBId}`,
    steps: [
      {
        title: "首次进入同一任务链路",
        description: "两名 Agent 在负责人/审核人关系中开始合作。",
        type: "task",
      },
      {
        title: "任务结果积累",
        description: story.evidence.join(" / "),
        type: "partnership",
      },
      {
        title: "关系被组织识别",
        description: story.summary,
        type: "partnership",
      },
      {
        title: "派工策略受到影响",
        description: "相似任务会优先考虑复用这段成功协作关系。",
        type: "milestone",
      },
    ],
    outcome: "组织获得一条可复用的协作路径。",
    impactLevel: "medium",
  }))
}

export function calculateImpactChains(context: ChronicleContext): ImpactChain[] {
  return [...calculateRuleCausalChains(context), ...calculateRelationshipImpactChains(context)]
    .sort((a, b) => {
      const weight = { high: 3, medium: 2, low: 1 }
      return weight[b.impactLevel] - weight[a.impactLevel]
    })
    .slice(0, 8)
}

export function calculateLearningLoops(context: ChronicleContext): LearningLoop[] {
  return calculateRuleCausalChains(context).slice(0, 4).map((chain) => ({
    id: `LOOP-${chain.id}`,
    title: `${chain.title} 的学习闭环`,
    problem: chain.steps[0]?.description ?? "组织发现问题。",
    experience: chain.steps[1]?.description ?? "复盘形成经验。",
    rule: chain.steps[2]?.description ?? "经验被沉淀为制度。",
    execution: "制度进入任务派发、审核和验收口径。",
    result: chain.outcome,
    newExperience: "结果继续进入复盘，成为下一轮制度和派工策略的输入。",
  }))
}
