import { calculateAgentNetworkStats, calculateAllAgentGrowthStates, calculateOrganizationEvolution, calculateOrganizationHealth } from "@/lib/growth"
import { calculateChronicleCenter, calculateHeadlineEvent, calculateImpactChains, calculateLearningLoops, calculatePersonalChronicle, calculateRelationshipChronicle, calculateRelationshipStory } from "@/lib/chronicle"
import type {
  AgentProfile,
  LocalMeritRecord,
  LocalRuleRecord,
  LocalTaskReview,
  Official,
  OrganizationArc,
  OrganizationNarrative,
  ImpactChain,
  NarrativeTimelineItem,
  PersonalLegacy,
  PersonalStory,
  RelationshipNarrative,
  RuleRecord,
  Task,
  TaskReview,
} from "@/lib/types"

type NarrativeContext = {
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

function allTasks(context: NarrativeContext) {
  return [...context.tasks, ...(context.localTasks ?? [])]
}

function allRules(context: NarrativeContext) {
  return [...context.rules, ...(context.localRules ?? [])]
}

function completedTasks(context: NarrativeContext) {
  return allTasks(context).filter((task) => {
    const status = String(task.status)
    return status.includes("完成") || status.includes("归档")
  })
}

function officialName(context: NarrativeContext, officialId: string) {
  return context.officials.find((official) => official.id === officialId)?.name ?? officialId
}

function trimStory(text: string, max = 120) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function healthStartEnd(context: NarrativeContext) {
  const evolution = calculateOrganizationEvolution(context)
  const start = evolution.healthTrend[0]?.score ?? calculateOrganizationHealth(context).score
  const end = evolution.healthTrend[evolution.healthTrend.length - 1]?.score ?? start
  return { start, end }
}

export function calculateWeeklyStory(context: NarrativeContext): OrganizationNarrative {
  const done = completedTasks(context).length
  const growthEvents = calculateAllAgentGrowthStates(context).reduce((total, state) => total + state.growthEvents.length, 0)
  const ruleCount = allRules(context).length
  const { start, end } = healthStartEnd(context)
  const verb = end >= start ? "变得更稳定" : "暴露出新的治理压力"

  return {
    id: "NARRATIVE-7D",
    title: "Weekly Story",
    timeframe: "7d",
    summary: trimStory(`过去7天，Digital Court 完成了 ${done} 项可追踪任务，形成 ${growthEvents} 个成长事件，并让 ${ruleCount} 条制度继续进入组织记忆。协作关系正在沉淀，组织健康度从 ${start} 走向 ${end}，整体${verb}。`, 120),
    keyEvents: calculateChronicleCenter(context).events.slice(0, 3).map((event) => event.title || "未命名组织事件"),
    keyImpacts: calculateImpactChains(context).slice(0, 2).map((chain) => chain.title || "未命名影响链"),
    keyRelationships: calculateRelationshipStory(context).slice(0, 2).map((story) => story.title || "未命名协作关系"),
    stageChange: `健康度 ${start} → ${end}`,
  }
}

export function calculateMonthlyStory(context: NarrativeContext): OrganizationNarrative {
  const done = completedTasks(context).length
  const ruleCount = allRules(context).length
  const relationships = calculateAgentNetworkStats(context).filter((item) => item.successCount > 0).length
  const evolution = calculateOrganizationEvolution(context)
  const { start, end } = healthStartEnd(context)
  const stage = evolution.stage.stage

  return {
    id: "NARRATIVE-30D",
    title: "Monthly Story",
    timeframe: "30d",
    summary: trimStory(`过去30天，Digital Court 从任务执行、复盘和制度沉淀中形成了更清晰的组织记忆。系统完成 ${done} 项任务，沉淀 ${ruleCount} 条制度，并识别出 ${relationships} 组稳定协作关系。组织阶段保持在「${stage}」，健康度从 ${start} 推进到 ${end}。`, 150),
    keyEvents: evolution.chronicle.slice(0, 4).map((event) => event.title || "未命名编年史事件"),
    keyImpacts: calculateImpactChains(context).slice(0, 3).map((chain) => chain.outcome || chain.title || "未命名影响结果"),
    keyRelationships: calculateRelationshipStory(context).slice(0, 3).map((story) => story.summary || story.title || "未命名关系故事"),
    stageChange: `当前主阶段：${stage}`,
  }
}

export function calculateOrganizationNarrative(context: NarrativeContext, timeframe: "7d" | "30d" | "90d" = "30d"): OrganizationNarrative {
  if (timeframe === "7d") return calculateWeeklyStory(context)
  const monthly = calculateMonthlyStory(context)
  if (timeframe === "30d") return monthly

  return {
    ...monthly,
    id: "NARRATIVE-90D",
    title: "Quarter Story",
    timeframe: "90d",
    summary: trimStory(`过去90天的本地记录显示，Digital Court 已从任务看板逐渐变成能够沉淀制度、解释成长并识别协作关系的组织系统。${monthly.summary}`, 160),
  }
}

export function calculateOrganizationArc(context: NarrativeContext): OrganizationArc {
  const ruleCount = allRules(context).length
  const riskHotspots = calculateOrganizationHealth(context).riskPenalty
  const growthEvents = calculateAllAgentGrowthStates(context).reduce((total, state) => total + state.growthEvents.length, 0)
  const stablePairs = calculateAgentNetworkStats(context).filter((item) => item.successRate >= 70 && item.totalCollaborations >= 1).length
  const health = calculateOrganizationHealth(context)

  if (riskHotspots >= 12) {
    return {
      title: "风险治理主线",
      description: "当前组织故事的核心不是扩张，而是把反复出现的风险转化为复盘、制度和更稳的审核路径。",
      confidence: Math.min(92, 62 + riskHotspots),
    }
  }

  if (ruleCount >= 6 && health.score >= 80) {
    return {
      title: "稳定运营主线",
      description: "制度已经开始稳定承接经验，组织正在从临时处理问题转向复用成熟规则。",
      confidence: 86,
    }
  }

  if (growthEvents >= 8) {
    return {
      title: "高速成长主线",
      description: "多个 Agent 的经历正在改变画像、品级和协作方式，组织正处在快速学习阶段。",
      confidence: 78,
    }
  }

  if (stablePairs >= 2) {
    return {
      title: "协作网络成型主线",
      description: "任务不再只是单点执行，稳定搭档关系开始影响未来派工和审核组合。",
      confidence: 74,
    }
  }

  return {
    title: "制度建设主线",
    description: "组织正在把任务、复盘和决策整理成可复用记忆，下一步是让制度持续影响执行。",
    confidence: 68,
  }
}

export function calculateRelationshipNarrative(context: NarrativeContext, officialId?: string): RelationshipNarrative[] {
  const stories = calculateRelationshipStory(context)
  const network = calculateAgentNetworkStats(context)

  return stories
    .filter((story) => !officialId || story.agentAId === officialId || story.agentBId === officialId)
    .slice(0, 4)
    .map((story) => {
      const stats = network.find(
        (item) =>
          (item.agentAId === story.agentAId && item.agentBId === story.agentBId) ||
          (item.agentAId === story.agentBId && item.agentBId === story.agentAId),
      )
      const agentA = officialName(context, story.agentAId)
      const agentB = officialName(context, story.agentBId)

      return {
        id: `REL-NARRATIVE-${story.agentAId}-${story.agentBId}`,
        title: `${agentA} × ${agentB} 的合作故事`,
        summary:
          stats && stats.totalCollaborations > 0
            ? `${agentA} 与 ${agentB} 最初因为具体任务进入同一条工作链，随后在执行、审核或归档中持续协作，逐渐成为组织会参考的稳定搭档。`
            : story.summary,
        agents: [story.agentAId, story.agentBId],
        evidence: story.evidence.length > 0 ? story.evidence : ["来自本地任务与关系编年史的派生记录。"],
      }
    })
}

export function calculatePersonalStory(officialId: string, context: NarrativeContext): PersonalStory {
  const growth = calculateAllAgentGrowthStates(context).find((state) => state.officialId === officialId)
  const profile = context.profiles.find((item) => item.officialId === officialId)
  const name = officialName(context, officialId)
  const traits = growth?.traits.slice(0, 2).map((trait) => trait.name) ?? []
  const firstRelationship = calculateRelationshipNarrative(context, officialId)[0]
  const keyEvents = growth?.growthEvents.slice(0, 3).map((event) => event.title) ?? []
  const rank = growth?.rank.currentRank ?? context.officials.find((official) => official.id === officialId)?.rank ?? "未定品级"
  const roleLine = profile?.recommendedPosition ? `适合承担${profile.recommendedPosition}。` : "仍在通过任务记录校准职责边界。"

  return {
    officialId,
    title: `${name} 的个人组织故事`,
    summary: trimStory(`${name} 的成长来自具体任务、复盘反馈和协作关系，而不是单独分数。当前已形成「${rank}」的组织位置${traits.length > 0 ? `，并沉淀出 ${traits.join("、")} 等标签` : ""}。${roleLine}`, 140),
    keyMoments: keyEvents.length > 0 ? keyEvents : [`${name} 已进入本地成长系统`, `${name} 的职责正在由任务和复盘继续校准`],
    relationshipNarrative: firstRelationship?.summary,
  }
}

export function calculateHeadlineStory(context: NarrativeContext): ImpactChain {
  const headline = calculateHeadlineEvent(context)
  const strongestChain = calculateImpactChains(context)[0]

  if (strongestChain) {
    return {
      ...strongestChain,
      title: `Headline Story：${headline.title}`,
      summary: `${headline.summary} 下面的链路解释它如何从问题、复盘或制度一步步变成组织头条。`,
    }
  }

  const loop = calculateLearningLoops(context)[0]
  return {
    id: `HEADLINE-STORY-${headline.id}`,
    title: `Headline Story：${headline.title}`,
    summary: "这条本地生成故事链解释当前头条为什么值得组织关注。",
    sourceEventId: headline.id,
    steps: [
      { title: "问题出现", description: loop?.problem ?? "组织在任务流转中发现需要被记录的问题。", type: "review" },
      { title: "复盘形成", description: loop?.experience ?? "复盘把问题整理成可复用经验。", type: "review" },
      { title: "制度沉淀", description: loop?.rule ?? "经验进入制度记录，开始影响后续执行。", type: "rule" },
      { title: "执行反馈", description: loop?.result ?? "制度被用于后续任务，并产生可观察的组织反馈。", type: "task" },
      { title: "组织影响", description: headline.summary, type: "milestone" },
    ],
    outcome: "这条链路说明头条不是孤立事件，而是组织学习过程的结果。",
    impactLevel: "high",
  }
}

function importanceFromImpact(impact: "low" | "medium" | "high", title: string): NarrativeTimelineItem["importance"] {
  if (impact === "high" && /核心|阶段|头条|最佳|健康|制度/.test(title)) return "turning-point"
  if (impact === "high" || impact === "medium") return "important"
  return "normal"
}

export function calculatePersonalTimeline(officialId: string, context: NarrativeContext): NarrativeTimelineItem[] {
  return calculatePersonalChronicle(officialId, context)
    .slice(0, 8)
    .map((event) => ({
      id: event.id,
      date: event.date,
      title: event.title || "未命名个人事件",
      description: event.description || "这段履历还在等待更多任务或复盘证据补全。",
      importance: importanceFromImpact(event.impact, event.title),
    }))
}

export function calculateRelationshipTimeline(context: NarrativeContext, officialId?: string): NarrativeTimelineItem[] {
  return calculateRelationshipChronicle(context)
    .filter((event) => !officialId || event.relatedAgents.includes(officialId))
    .slice(0, 8)
    .map((event) => ({
      id: event.id,
      date: event.date,
      title: event.title || "未命名关系事件",
      description: event.description || "这段协作关系仍在继续积累证据。",
      importance: importanceFromImpact(event.impact, event.title),
    }))
}

export function calculatePersonalLegacy(officialId: string, context: NarrativeContext): PersonalLegacy {
  const name = officialName(context, officialId)
  const officialDisplayName = name
  const relatedRules = allRules(context).filter((rule) => rule.appliesTo.includes(officialDisplayName) || rule.appliesTo.includes(officialId))
  const ownedDone = completedTasks(context).filter((task) => task.ownerId === officialId)
  const reviewedDone = completedTasks(context).filter((task) => task.reviewerId === officialId)
  const relationship = calculateRelationshipNarrative(context, officialId)[0]
  const profile = context.profiles.find((item) => item.officialId === officialId)

  const assets = [
    ...relatedRules.slice(0, 2).map((rule) => `参与形成制度资产：${rule.title}`),
    ...ownedDone.slice(0, 2).map((task) => `推动关键任务：${task.title}`),
    ...reviewedDone.slice(0, 1).map((task) => `维护审核流程：${task.title}`),
    relationship ? `形成协作资产：${relationship.title}` : "",
    profile?.recommendedPosition ? `留下岗位经验：${profile.recommendedPosition}` : "",
  ].filter(Boolean)

  const safeAssets = assets.length > 0 ? assets : [`${name} 的组织资产仍在通过任务、复盘和协作继续形成。`]

  return {
    officialId,
    assets: safeAssets,
    summary: `${name} 的价值不只体现在成长分数上，也体现在制度、项目、协作和审核路径中留下的可复用组织资产。`,
  }
}
