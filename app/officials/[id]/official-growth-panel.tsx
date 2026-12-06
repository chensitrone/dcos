"use client"

import { useEffect, useMemo, useState } from "react"
import { HeartPulse, Network, Sparkles, TrendingUp } from "lucide-react"
import { CausalChain } from "@/components/causal-chain"
import { ProgressBar } from "@/components/progress-bar"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { calculateAgentGrowthState, calculateGrowthExplanation } from "@/lib/growth"
import { calculateOrganizationAdvice, calculatePersonalAdvice } from "@/lib/advisor"
import { calculateGrowthCausalChains, calculatePersonalChronicle, calculateRelationshipChronicle, calculateRelationshipStory } from "@/lib/chronicle"
import { calculatePersonalLegacy, calculatePersonalStory, calculatePersonalTimeline, calculateRelationshipNarrative, calculateRelationshipTimeline } from "@/lib/narrative"
import { calculateAgentDynamics } from "@/lib/dynamics"
import { calculateNextAgentAction } from "@/lib/interventions"
import { getLocalExecutionResults, getLocalMeritRecords, getLocalReviews, getLocalRules, getLocalTasks } from "@/lib/local-store"
import type { AgentExecutionResult, AgentProfile, LocalMeritRecord, LocalRuleRecord, LocalTaskReview, Official, RuleRecord, Task, TaskReview } from "@/lib/types"

type OfficialGrowthPanelProps = {
  officialId: string
  officials: Official[]
  profiles: AgentProfile[]
  tasks: Task[]
  reviews: TaskReview[]
  rules: RuleRecord[]
}

const trendLabels = {
  up: "上升",
  down: "下降",
  flat: "持平",
} as const

export function OfficialGrowthPanel({ officialId, officials, profiles, tasks, reviews, rules }: OfficialGrowthPanelProps) {
  const [localTasks, setLocalTasks] = useState<Task[]>([])
  const [localMeritRecords, setLocalMeritRecords] = useState<LocalMeritRecord[]>([])
  const [localReviews, setLocalReviews] = useState<LocalTaskReview[]>([])
  const [localRules, setLocalRules] = useState<LocalRuleRecord[]>([])
  const [executionResults, setExecutionResults] = useState<AgentExecutionResult[]>([])

  useEffect(() => {
    setLocalTasks(getLocalTasks())
    setLocalMeritRecords(getLocalMeritRecords())
    setLocalReviews(getLocalReviews())
    setLocalRules(getLocalRules())
    setExecutionResults(getLocalExecutionResults())
  }, [])

  const growth = useMemo(
    () => calculateAgentGrowthState(officialId, { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules, executionResults }),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules, executionResults],
  )
  const explanation = useMemo(
    () => calculateGrowthExplanation(officialId, { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules, executionResults }),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules, executionResults],
  )
  const personalChronicle = useMemo(
    () => calculatePersonalChronicle(officialId, { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const relationshipHistory = useMemo(
    () =>
      calculateRelationshipChronicle({ officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }).filter((event) =>
        event.relatedAgents.includes(officialId),
      ),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const relationshipStory = useMemo(
    () =>
      calculateRelationshipStory({ officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }).filter(
        (story) => story.agentAId === officialId || story.agentBId === officialId,
      ),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const personalMilestones = useMemo(
    () => personalChronicle.filter((event) => event.category === "milestone" || event.title.includes("获得标签") || event.title.includes("完成")),
    [personalChronicle],
  )
  const personalImpactChains = useMemo(
    () => calculateGrowthCausalChains(officialId, { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const personalStory = useMemo(
    () => calculatePersonalStory(officialId, { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const relationshipNarrative = useMemo(
    () => calculateRelationshipNarrative({ officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }, officialId),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const personalTimeline = useMemo(
    () => calculatePersonalTimeline(officialId, { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const relationshipTimeline = useMemo(
    () => calculateRelationshipTimeline({ officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }, officialId),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const personalLegacy = useMemo(
    () => calculatePersonalLegacy(officialId, { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const agentDynamics = useMemo(
    () => calculateAgentDynamics(officialId, { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const nextAction = useMemo(
    () => calculateNextAgentAction(officialId, { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }),
    [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules],
  )
  const relationshipSteps = (story: (typeof relationshipStory)[number]) => [
    { title: "首次进入同一条任务链", description: story.evidence[0] ?? "两名 Agent 开始在任务负责人与审核人关系中协作。", type: "task" as const },
    { title: "结果开始积累", description: story.evidence[1] ?? "多次任务结果让组织开始识别这段关系。", type: "partnership" as const },
    { title: "形成稳定搭档", description: story.summary, type: "partnership" as const },
    { title: "影响未来派工", description: "相似任务会优先参考这段合作经验。", type: "milestone" as const },
  ]
  const personalAdvice = useMemo(() => {
    const context = { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }
    const targeted = calculatePersonalAdvice(officialId, context)
    if (targeted.length > 0) {
      return targeted
    }
    const allAdvice = calculateOrganizationAdvice(context)
    return allAdvice
      .filter((item) => item.category === "growth" || item.category === "collaboration" || item.category === "organization")
      .slice(0, 3)
  }, [officialId, officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules])

  const changedScores = growth.dynamicScores.filter((score) => score.delta !== 0).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
  const executionHistory = executionResults.filter((result) => result.officialId === officialId).slice(0, 5)
  const getTaskTitle = (taskId: string) => [...tasks, ...localTasks].find((task) => task.id === taskId)?.title ?? taskId

  return (
    <section className="grid gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Execution History</CardTitle>
          <CardDescription>来自 Result Feedback Panel 的本地执行结果回填。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          {executionHistory.map((result) => (
            <div key={result.id} className="rounded-md border bg-background p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">{result.runtimeName}</Badge>
                <Badge variant="outline">{result.resultType}</Badge>
                {result.reviewDecision ? <Badge variant="outline">{result.reviewDecision}</Badge> : null}
                <span className="text-xs text-muted-foreground">{result.createdAt}</span>
              </div>
              <div className="mt-2 font-medium">{getTaskTitle(result.taskId)}</div>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{result.summary}</p>
            </div>
          ))}
          {executionHistory.length === 0 ? (
            <div className="rounded-md border bg-background p-4 text-sm text-muted-foreground">还没有该官员的执行结果回填。</div>
          ) : null}
        </CardContent>
      </Card>

      <section className="grid gap-4 xl:grid-cols-[1.1fr_0.9fr]">
        <Card className="border-primary/40">
          <CardHeader>
            <CardTitle>Personal Story</CardTitle>
            <CardDescription>本地生成组织叙事：由任务、复盘、成长事件和协作关系派生，不是外部 AI 分析。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div>
              <h2 className="text-xl font-semibold tracking-normal">{personalStory.title}</h2>
              <p className="mt-3 text-sm leading-6 text-muted-foreground">{personalStory.summary}</p>
            </div>
            <div className="grid gap-2">
              {personalStory.keyMoments.slice(0, 4).map((moment) => (
                <div key={moment} className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
                  {moment}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Relationship Narrative</CardTitle>
            <CardDescription>本地生成组织叙事：展示这个 Agent 如何通过协作进入组织记忆。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            {relationshipNarrative.slice(0, 2).map((story) => (
              <div key={story.id} className="rounded-md border bg-background p-4">
                <div className="font-semibold leading-6">{story.title}</div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{story.summary}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {story.evidence.slice(0, 2).map((item) => (
                    <Badge key={item} variant="outline">
                      {item}
                    </Badge>
                  ))}
                </div>
              </div>
            ))}
            {relationshipNarrative.length === 0 ? (
              <div className="rounded-md border bg-background p-4 text-sm text-muted-foreground">这个 Agent 还没有形成足够清晰的合作故事。</div>
            ) : null}
          </CardContent>
        </Card>
      </section>

      <Card className="border-primary/40">
        <CardHeader>
          <CardTitle>Next Recommended Action</CardTitle>
          <CardDescription>本地规则推导：把当前动态转成下一步行动建议。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold leading-6">{nextAction.title}</div>
            <div className="flex gap-2">
              <Badge variant={nextAction.level === "critical" ? "default" : nextAction.level === "warning" ? "secondary" : "outline"}>{nextAction.level}</Badge>
              <Badge variant="outline">{nextAction.category}</Badge>
            </div>
          </div>
          <p className="text-sm leading-6 text-muted-foreground">{nextAction.reason}</p>
          <p className="text-sm leading-6">{nextAction.recommendation}</p>
          <p className="text-sm leading-6 text-muted-foreground">预期影响：{nextAction.expectedImpact}</p>
          <div className="flex flex-wrap gap-2">
            {nextAction.evidence.slice(0, 3).map((evidence) => <Badge key={evidence} variant="outline">{evidence}</Badge>)}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Current Dynamics</CardTitle>
          <CardDescription>本地规则推导：观察这个 Agent 当前的动能、张力和涌现信号。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 xl:grid-cols-[0.8fr_1.2fr]">
          <div className="rounded-md border bg-background p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-muted-foreground">Agent Momentum</div>
              <Badge variant="outline">{agentDynamics.momentum.direction}</Badge>
            </div>
            <div className="mt-2 text-2xl font-semibold">{agentDynamics.momentum.score}</div>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">{agentDynamics.momentum.explanation}</p>
            <p className="mt-3 text-sm leading-6">{agentDynamics.summary}</p>
          </div>
          <div className="grid gap-3">
            {agentDynamics.tensions.length > 0 ? agentDynamics.tensions.map((item) => (
              <div key={item.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">{item.title}</div>
                  <Badge variant={item.level === "high" ? "default" : "secondary"}>{item.level}</Badge>
                </div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{item.description}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {item.evidence.slice(0, 2).map((evidence) => <Badge key={evidence} variant="outline">{evidence}</Badge>)}
                </div>
              </div>
            )) : null}
            {agentDynamics.emergenceSignals.slice(0, 2).map((signal) => (
              <div key={signal.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">{signal.title}</div>
                  <Badge variant="outline">本地规则推导 {signal.confidence}%</Badge>
                </div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{signal.description}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {signal.evidence.slice(0, 2).map((evidence) => <Badge key={evidence} variant="outline">{evidence}</Badge>)}
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <section className="grid gap-4 xl:grid-cols-[1fr_1fr]">
        <Card>
          <CardHeader>
            <CardTitle>Personal Timeline</CardTitle>
            <CardDescription>像履历一样展示这个 Agent 的成长顺序。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            {personalTimeline.slice(0, 6).map((item) => (
              <div key={item.id} className={`grid gap-1 border-l-2 pl-4 ${item.importance === "turning-point" ? "border-primary" : "border-border"}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={item.importance === "turning-point" ? "default" : item.importance === "important" ? "secondary" : "outline"}>
                    {item.importance === "turning-point" ? "组织转折点" : item.importance === "important" ? "重要履历" : "普通履历"}
                  </Badge>
                  <span className="text-xs text-muted-foreground">{item.date}</span>
                </div>
                <div className="font-medium leading-6">{item.title}</div>
                <p className="text-sm leading-6 text-muted-foreground">{item.description}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Legacy</CardTitle>
            <CardDescription>不只看成长值，也看这个 Agent 给组织留下了什么。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            <p className="text-sm leading-6 text-muted-foreground">{personalLegacy.summary}</p>
            {personalLegacy.assets.slice(0, 5).map((asset) => (
              <div key={asset} className="rounded-md border bg-background p-4 text-sm leading-6">
                {asset}
              </div>
            ))}
          </CardContent>
        </Card>
      </section>

      <div className="grid gap-4 xl:grid-cols-[0.85fr_1.15fr_1fr]">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <HeartPulse aria-hidden="true" className="size-4" />
              成长总览
            </CardTitle>
            <CardDescription>由任务、功劳、复盘、制度派生计算，不写回 JSON。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <div className="text-4xl font-semibold tracking-normal">{growth.growthScore}</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Badge variant="secondary">{growth.rank.currentRank}</Badge>
                  <Badge className={growth.growthTrend === "down" ? "text-red-600" : undefined} variant="outline">
                    {trendLabels[growth.growthTrend]}
                  </Badge>
                </div>
              </div>
              <TrendingUp aria-hidden="true" className="size-10 text-muted-foreground" />
            </div>
            <ProgressBar label={growth.rank.nextRank ? `距 ${growth.rank.nextRank}` : "自动品级进度"} value={growth.rank.nextThreshold ? Math.min(100, (growth.growthScore / growth.rank.nextThreshold) * 100) : 100} />
            <p className="text-sm text-muted-foreground">
              {growth.rank.nextRank ? `距离下一级还差 ${growth.rank.remainingToNext} 成长值。` : "已达到当前自动品级最高档。"}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Sparkles aria-hidden="true" className="size-4" />
              性格标签
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {growth.traits.map((trait) => (
              <div key={trait.name} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge variant="secondary">{trait.name}</Badge>
                  <span className="text-xs text-muted-foreground">{trait.earnedAt}</span>
                </div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{trait.reason}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Network aria-hidden="true" className="size-4" />
              最佳搭档
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {growth.partnerships.length === 0 ? (
              <div className="rounded-md border bg-background p-4 text-sm text-muted-foreground">暂无足够合作数据。</div>
            ) : (
              growth.partnerships.map((partner) => (
                <div key={partner.officialId} className="rounded-md border bg-background p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-medium">{partner.name}</div>
                    <Badge variant="outline">合作指数 {partner.collaborationScore}</Badge>
                  </div>
                  <p className="mt-2 text-sm text-muted-foreground">
                    成功合作 {partner.successfulCollaborations}/{partner.totalCollaborations} 次，成功率 {partner.successRate}%
                  </p>
                  <div className="mt-3 grid gap-1 text-xs text-muted-foreground">
                    {partner.recentTaskTitles.map((title) => (
                      <span key={title}>最近：{title}</span>
                    ))}
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Growth Explanation</CardTitle>
          <CardDescription>成长值构成必须可追溯，每一项都来自任务、审核、功劳、复盘、制度或协作。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 xl:grid-cols-[0.7fr_1.3fr]">
          <div className="rounded-md border bg-background p-4">
            <div className="text-xs text-muted-foreground">当前成长值</div>
            <div className="mt-2 text-4xl font-semibold">{explanation.growthScore}</div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Badge variant="secondary">基础 {explanation.baseScore}</Badge>
              <Badge variant="outline">净增长 {explanation.netGrowth >= 0 ? "+" : ""}{explanation.netGrowth}</Badge>
            </div>
          </div>
          <div className="grid gap-3">
            {explanation.items
              .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
              .slice(0, 8)
              .map((item) => (
                <div key={`${item.source}-${item.label}-${item.relatedIds.join("-")}`} className="rounded-md border bg-background p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-medium">{item.label}</div>
                    <Badge className={item.delta < 0 ? "text-red-600" : undefined} variant={item.delta < 0 ? "outline" : "secondary"}>
                      {item.delta > 0 ? "+" : ""}{item.delta}
                    </Badge>
                  </div>
                  <p className="mt-2 text-sm leading-6 text-muted-foreground">{item.reason}</p>
                  <div className="mt-2 text-xs text-muted-foreground">证据：{item.relatedIds.join(" / ")}</div>
                </div>
              ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Personal Advisor</CardTitle>
          <CardDescription>个人建议来自成长解释、关系网络、调度评价和组织顾问规则。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          {personalAdvice.map((item) => (
            <div key={item.id} className="rounded-md border bg-background p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-medium">{item.title}</div>
                <div className="flex gap-2">
                  <Badge variant={item.level === "critical" ? "default" : item.level === "warning" ? "outline" : "secondary"}>{item.level}</Badge>
                  <Badge variant="outline">{item.category}</Badge>
                </div>
              </div>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{item.description}</p>
              <div className="mt-3 grid gap-2 text-sm">
                <div><span className="font-medium">建议：</span>{item.recommendation.replace(/^建议：/, "")}</div>
                <div><span className="font-medium">依据：</span>{item.evidence.slice(0, 3).join(" / ")}</div>
                <div><span className="font-medium">下一步：</span>选择一个低风险可验证任务，观察本地成长与复盘变化。</div>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Growth Story</CardTitle>
          <CardDescription>Derived personal causal chains show how concrete work becomes contribution, rank, and traits.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {personalImpactChains.slice(0, 3).map((chain) => (
            <CausalChain
              key={chain.id}
              title={chain.title}
              summary={chain.summary}
              steps={chain.steps}
              outcome={chain.outcome}
              impactLevel={chain.impactLevel}
              sourceLabel="personal growth path"
              compact
            />
          ))}
        </CardContent>
      </Card>

      {growth.dispatcherMetrics ? (
        <Card>
          <CardHeader>
            <CardTitle>中书令调度评价</CardTitle>
            <CardDescription>中书令也被任务结果评价，不作为系统外的绝对调度者。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <ProgressBar label="调度成功率" value={growth.dispatcherMetrics.dispatchSuccessRate} />
            <ProgressBar label="任务匹配准确率" value={growth.dispatcherMetrics.taskMatchAccuracy} />
            <ProgressBar label="审核通过率" value={growth.dispatcherMetrics.reviewPassRate} />
            <ProgressBar label="协作满意度" value={growth.dispatcherMetrics.collaborationSatisfaction} />
          </CardContent>
        </Card>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-[1fr_1fr]">
        <Card>
          <CardHeader>
            <CardTitle>动态能力变化</CardTitle>
            <CardDescription>展示本轮成长算法推导出的能力变化。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            {(changedScores.length > 0 ? changedScores : growth.dynamicScores.slice(0, 4)).map((score) => (
              <div key={score.key} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">{score.label}</div>
                  <Badge className={score.delta < 0 ? "text-red-600" : undefined} variant={score.delta < 0 ? "outline" : "secondary"}>
                    {score.before} → {score.after}
                    {score.delta !== 0 ? ` (${score.delta > 0 ? "+" : ""}${score.delta})` : ""}
                  </Badge>
                </div>
                <ProgressBar className="mt-3" label="当前评分" value={score.after} />
                <div className="mt-3 grid gap-1 text-sm text-muted-foreground">
                  {(score.reasons.length > 0 ? score.reasons : ["暂无新增变化，沿用静态画像基线。"]).map((reason) => (
                    <span key={reason}>{reason}</span>
                  ))}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>成长时间轴</CardTitle>
            <CardDescription>任务、审核、复盘、制度共同形成成长轨迹。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            {growth.growthEvents.map((event) => (
              <div key={event.id} className="grid gap-1 border-l-2 border-border pl-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{event.date}</span>
                  <Badge className={event.delta < 0 ? "text-red-600" : undefined} variant={event.delta < 0 ? "outline" : "secondary"}>
                    {event.delta > 0 ? "+" : ""}{event.delta}
                  </Badge>
                  <Badge variant="outline">
                    {event.source === "task"
                      ? "任务"
                      : event.source === "review"
                        ? "复盘"
                        : event.source === "rule"
                          ? "制度"
                          : event.source === "merit"
                            ? "功劳"
                            : event.source === "dispatch"
                              ? "调度"
                              : event.source}
                  </Badge>
                </div>
                <div className="text-sm font-medium">{event.title}</div>
                <p className="text-sm leading-6 text-muted-foreground">{event.detail}</p>
                {event.capabilityChanges.length > 0 ? (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {event.capabilityChanges.map((change) => (
                      <Badge key={change} variant="outline">
                        {change}
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Personal Chronicle</CardTitle>
          <CardDescription>本地派生编年史：记录首次任务、标签、品级、协作、制度贡献和失败修正。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          {personalChronicle.map((item) => (
            <div key={item.id} className="rounded-md border bg-background p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={item.impact === "high" ? "default" : "secondary"}>{item.impact}</Badge>
                <Badge variant="outline">{item.category}</Badge>
                <span className="text-xs text-muted-foreground">{item.date}</span>
              </div>
              <div className="mt-2 font-medium">{item.title}</div>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{item.description}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {item.relatedTasks.map((task) => (
                  <Badge key={task} variant="outline">
                    {task}
                  </Badge>
                ))}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <section className="grid gap-4 xl:grid-cols-[1fr_1fr]">
        <Card>
          <CardHeader>
            <CardTitle>Relationship Story</CardTitle>
            <CardDescription>Shows how repeated cooperation becomes a reusable partnership memory.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="rounded-md border bg-background p-4">
              <div className="font-medium">Relationship Timeline</div>
              <div className="mt-3 grid gap-3">
                {relationshipTimeline.slice(0, 5).map((item) => (
                  <div key={item.id} className={`grid gap-1 border-l-2 pl-4 ${item.importance === "turning-point" ? "border-primary" : "border-border"}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={item.importance === "turning-point" ? "default" : item.importance === "important" ? "secondary" : "outline"}>
                        {item.importance === "turning-point" ? "关系转折点" : item.importance === "important" ? "重要协作" : "协作记录"}
                      </Badge>
                      <span className="text-xs text-muted-foreground">{item.date}</span>
                    </div>
                    <div className="text-sm font-medium">{item.title}</div>
                    <p className="text-sm leading-6 text-muted-foreground">{item.description}</p>
                  </div>
                ))}
              </div>
            </div>
            {relationshipStory.slice(0, 3).map((story) => (
              <CausalChain
                key={`${story.agentAId}-${story.agentBId}`}
                title={story.title}
                summary={story.summary}
                steps={relationshipSteps(story)}
                outcome="This relationship now influences future task routing and review pairing."
                impactLevel="medium"
                sourceLabel="relationship story"
                compact
              />
            ))}
            {relationshipHistory.slice(0, 3).map((event) => (
              <div key={event.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={event.impact === "high" ? "default" : "secondary"}>{event.impact}</Badge>
                  <span className="text-xs text-muted-foreground">{event.date}</span>
                </div>
                <div className="mt-2 font-medium">{event.title}</div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{event.description}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Personal Milestones</CardTitle>
            <CardDescription>把首次任务、标签、品级和制度贡献整理成个人成长节点。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            {personalMilestones.slice(0, 6).map((event) => (
              <div key={event.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={event.impact === "high" ? "default" : "secondary"}>{event.category}</Badge>
                  <span className="text-xs text-muted-foreground">{event.date}</span>
                </div>
                <div className="mt-2 font-medium">{event.title}</div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{event.description}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </section>
    </section>
  )
}
