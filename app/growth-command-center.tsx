"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { Activity, AlertTriangle, GitBranch, HeartPulse, Sparkles, TrendingUp } from "lucide-react"
import { CausalChain } from "@/components/causal-chain"
import { MetricCard } from "@/components/metric-card"
import { NarrativeGraph } from "@/components/narrative-graph"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { calculateFutureProjection, calculateOrganizationAdvice, calculateOrganizationGoals } from "@/lib/advisor"
import { calculateChronicleCenter, calculateHeadlineEvent, calculateImpactChains, calculateLearningLoops, calculateMemoryWall } from "@/lib/chronicle"
import { calculateEmergenceSignals, calculateFutureTrajectory, calculateOrganizationMomentum, calculateOrganizationTensions, calculateRelationshipEvolution, calculateRuleStability } from "@/lib/dynamics"
import { calculateAgentNetworkStats, calculateAllAgentGrowthStates, calculateOrganizationEvolution, calculateOrganizationHealth, calculateOrganizationMemory } from "@/lib/growth"
import { calculateInterventions, calculateOrganizationFocus, calculateRiskResponses } from "@/lib/interventions"
import { calculateHeadlineStory, calculateMonthlyStory, calculateOrganizationArc, calculateWeeklyStory } from "@/lib/narrative"
import { getLocalAgentRunResults, getLocalExecutionResults, getLocalMeritRecords, getLocalReviews, getLocalRules, getLocalTasks } from "@/lib/local-store"
import { calculateExecutionHealth } from "@/lib/result-feedback"
import { safeWrap, emptyOrganizationHealth, emptyOrganizationMemory, emptyOrganizationEvolution } from "@/lib/defensive-growth"
import type { RuntimeWarning } from "@/lib/schema"
import type {
  AgentConnectorStatus,
  AgentExecutionResult,
  AgentProfile,
  AgentRunResult,
  LocalMeritRecord,
  LocalRuleRecord,
  LocalTaskReview,
  Official,
  RuleRecord,
  Task,
  TaskReview,
} from "@/lib/types"

type GrowthCommandCenterProps = {
  officials: Official[]
  profiles: AgentProfile[]
  tasks: Task[]
  reviews: TaskReview[]
  rules: RuleRecord[]
  connectorStatuses: AgentConnectorStatus[]
}

function emptyLabel(value: string | undefined | null, fallback = "暂无记录") {
  return value && value.trim() ? value : fallback
}

const emptyNarrative = { id: "", title: "", summary: "", timeframe: "7d" as const, keyEvents: [], keyImpacts: [], keyRelationships: [] }

export function GrowthCommandCenter({ officials, profiles, tasks, reviews, rules, connectorStatuses }: GrowthCommandCenterProps) {
  const [localTasks, setLocalTasks] = useState<Task[]>([])
  const [localMeritRecords, setLocalMeritRecords] = useState<LocalMeritRecord[]>([])
  const [localReviews, setLocalReviews] = useState<LocalTaskReview[]>([])
  const [localRules, setLocalRules] = useState<LocalRuleRecord[]>([])
  const [executionResults, setExecutionResults] = useState<AgentExecutionResult[]>([])
  const [agentRunResults, setAgentRunResults] = useState<AgentRunResult[]>([])
  const [runtimeWarnings, setRuntimeWarnings] = useState<RuntimeWarning[]>([])

  useEffect(() => {
    setLocalTasks(getLocalTasks())
    setLocalMeritRecords(getLocalMeritRecords())
    setLocalReviews(getLocalReviews())
    setLocalRules(getLocalRules())
    setExecutionResults(getLocalExecutionResults())
    setAgentRunResults(getLocalAgentRunResults())
  }, [])

  const context = useMemo(
    () => ({ officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules, executionResults }),
    [officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules, executionResults],
  )

  const allTasks = useMemo(() => {
    const map = new Map(tasks.map((task) => [task.id, task]))
    localTasks.forEach((task) => map.set(task.id, task))
    return Array.from(map.values())
  }, [tasks, localTasks])

  const getOfficialName = useCallback(
    (officialId: string) => officials.find((official) => official.id === officialId)?.name ?? officialId,
    [officials],
  )
  const getTaskTitle = (taskId: string) => allTasks.find((task) => task.id === taskId)?.title ?? taskId

  // ── Defensive Runtime: wrap core calculations ──
  const healthResult = useMemo(() => safeWrap(() => calculateOrganizationHealth(context), emptyOrganizationHealth(), "growth", "OrganizationHealth"), [context])
  const health = healthResult.data

  const growthStatesResult = useMemo(() => safeWrap(() => calculateAllAgentGrowthStates(context), [], "growth", "AgentGrowthStates"), [context])
  const growthStates = growthStatesResult.data

  const memoryResult = useMemo(() => safeWrap(() => calculateOrganizationMemory(context), emptyOrganizationMemory(), "growth", "OrganizationMemory"), [context])

  const evolutionResult = useMemo(() => safeWrap(() => calculateOrganizationEvolution(context), emptyOrganizationEvolution(), "growth", "OrganizationEvolution"), [context])
  const evolution = evolutionResult.data

  // ── Defensive Runtime: wrap ALL calculations per Stability Sprint spec ──
  // Growth layer
  const networkResult = useMemo(() => safeWrap(() => calculateAgentNetworkStats(context).slice(0, 5), [], "growth", "AgentNetworkStats"), [context])
  const network = networkResult.data

  // Chronicle layer
  const chronicleCenterResult = useMemo(() => safeWrap(() => calculateChronicleCenter(context), {
    story: { title: "暂无", summary: "", changed: "", futureMeaning: "", evidence: [] },
    events: [],
    relationshipChronicle: [],
    ruleChronicle: [],
  }, "chronicle", "ChronicleCenter"), [context])
  const chronicleCenter = chronicleCenterResult.data
  const headlineResult = useMemo(() => safeWrap(() => calculateHeadlineEvent(context), { id: "", title: "", summary: "", impact: "low", category: "task", date: "" }, "chronicle", "HeadlineEvent"), [context])
  const headline = headlineResult.data
  const impactChainsResult = useMemo(() => safeWrap(() => calculateImpactChains(context), [], "chronicle", "ImpactChains"), [context])
  const impactChains = impactChainsResult.data
  const learningLoopsResult = useMemo(() => safeWrap(() => calculateLearningLoops(context), [], "chronicle", "LearningLoops"), [context])
  const learningLoops = learningLoopsResult.data
  const memoryWallResult = useMemo(() => safeWrap(() => calculateMemoryWall(context), [], "chronicle", "MemoryWall"), [context])
  const memoryWall = memoryWallResult.data

  // Narrative layer
  const headlineStoryResult = useMemo(() => safeWrap(() => calculateHeadlineStory(context), {
    id: "", title: "暂无叙事", summary: "", sourceEventId: "", steps: [], outcome: "", impactLevel: "low",
  }, "narrative", "HeadlineStory"), [context])
  const headlineStory = headlineStoryResult.data
  const weeklyStoryResult = useMemo(() => safeWrap(() => calculateWeeklyStory(context), emptyNarrative, "narrative", "WeeklyStory"), [context])
  const weeklyStory = weeklyStoryResult.data
  const monthlyStoryResult = useMemo(() => safeWrap(() => calculateMonthlyStory(context), { ...emptyNarrative, timeframe: "30d" as const }, "narrative", "MonthlyStory"), [context])
  const monthlyStory = monthlyStoryResult.data
  const organizationArcResult = useMemo(() => safeWrap(() => calculateOrganizationArc(context), { title: "未形成", description: "", confidence: 0 }, "narrative", "OrganizationArc"), [context])
  const organizationArc = organizationArcResult.data

  // Dynamics layer
  const momentumResult = useMemo(() => safeWrap(() => calculateOrganizationMomentum(context), { score: 0, direction: "stable" as const, explanation: "组织动量计算失败。" }, "dynamics", "OrganizationMomentum"), [context])
  const momentum = momentumResult.data
  const tensionsResult = useMemo(() => safeWrap(() => calculateOrganizationTensions(context), [], "dynamics", "OrganizationTensions"), [context])
  const tensions = tensionsResult.data
  const emergenceSignalsResult = useMemo(() => safeWrap(() => calculateEmergenceSignals(context), [], "dynamics", "EmergenceSignals"), [context])
  const emergenceSignals = emergenceSignalsResult.data
  const trajectoryResult = useMemo(() => safeWrap(() => calculateFutureTrajectory(context), {
    currentState: "未知", projectedState: "未知", confidence: 0, reasons: [], actions: [],
  }, "dynamics", "FutureTrajectory"), [context])
  const trajectory = trajectoryResult.data
  const relationshipEvolutionResult = useMemo(() => safeWrap(() => calculateRelationshipEvolution(context), [], "dynamics", "RelationshipEvolution"), [context])
  const relationshipEvolution = relationshipEvolutionResult.data
  const ruleStabilityResult = useMemo(() => safeWrap(() => calculateRuleStability(context), [], "dynamics", "RuleStability"), [context])
  const ruleStability = ruleStabilityResult.data

  // Interventions layer
  const focusItemsResult = useMemo(() => safeWrap(() => calculateOrganizationFocus(context), [], "interventions", "OrganizationFocus"), [context])
  const focusItems = focusItemsResult.data
  const interventionsResult = useMemo(() => safeWrap(() => calculateInterventions(context), [], "interventions", "Interventions"), [context])
  const interventions = interventionsResult.data
  const riskResponsesResult = useMemo(() => safeWrap(() => calculateRiskResponses(context), [], "interventions", "RiskResponses"), [context])

  // Advisor layer
  const adviceResult = useMemo(() => safeWrap(() => calculateOrganizationAdvice(context), [], "advisor", "OrganizationAdvice"), [context])
  const advice = adviceResult.data
  const goalsResult = useMemo(() => safeWrap(() => calculateOrganizationGoals(context), [], "advisor", "OrganizationGoals"), [context])
  const goals = goalsResult.data
  const projectionResult = useMemo(() => safeWrap(() => calculateFutureProjection(context), {
    currentStage: "未知", projectedStage: "未知", confidence: 0, reason: "", requiredActions: [],
  }, "advisor", "FutureProjection"), [context])
  const projection = projectionResult.data

  // Result feedback (not context-derived, separate deps)
  const executionHealthResult = useMemo(() => safeWrap(() => calculateExecutionHealth(executionResults), {
    total: 0, approved: 0, rejected: 0, needsRevision: 0, passRate: 0, rejectRate: 0,
  }, "result-feedback", "ExecutionHealth"), [executionResults])
  const executionHealth = executionHealthResult.data

  // Collect all defensive warnings from ALL wrapped calculations
  useEffect(() => {
    const results = [
      healthResult, growthStatesResult, memoryResult, evolutionResult,
      networkResult, chronicleCenterResult, headlineResult, impactChainsResult,
      learningLoopsResult, memoryWallResult, headlineStoryResult, weeklyStoryResult,
      monthlyStoryResult, organizationArcResult, momentumResult, tensionsResult,
      emergenceSignalsResult, trajectoryResult, relationshipEvolutionResult, ruleStabilityResult,
      focusItemsResult, interventionsResult, riskResponsesResult,
      adviceResult, goalsResult, projectionResult, executionHealthResult,
    ]
    const allWarnings = results.filter((r) => r.error).flatMap((r) => r.warnings)
    setRuntimeWarnings(allWarnings)
  }, [
    healthResult, growthStatesResult, memoryResult, evolutionResult,
    networkResult, chronicleCenterResult, headlineResult, impactChainsResult,
    learningLoopsResult, memoryWallResult, headlineStoryResult, weeklyStoryResult,
    monthlyStoryResult, organizationArcResult, momentumResult, tensionsResult,
    emergenceSignalsResult, trajectoryResult, relationshipEvolutionResult, ruleStabilityResult,
    focusItemsResult, interventionsResult, riskResponsesResult,
    adviceResult, goalsResult, projectionResult, executionHealthResult,
  ])
  const primaryFocus = focusItems[0] ?? { title: "继续积累组织运行数据", reason: "当前行动建议仍在形成中。", horizon: "short" as const }
  const fastestGrowing = useMemo(
    () =>
      growthStates
        .map((state) => ({
          ...state,
          officialName: getOfficialName(state.officialId),
          recentDelta: state.growthEvents.slice(0, 4).reduce((sum, event) => sum + event.delta, 0),
        }))
        .sort((a, b) => b.recentDelta - a.recentDelta)
        .slice(0, 5),
    [growthStates, getOfficialName],
  )

  return (
    <section className="grid w-full gap-5">
      <div className="grid gap-4 xl:grid-cols-[1.2fr_0.8fr]">
        <Card className="border-primary/40">
          <CardHeader>
            <CardTitle>Today&apos;s Organization Headline</CardTitle>
            <CardDescription>本地派生组织记忆，不代表真实当天发生。</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap items-center gap-2">
              <Badge>highest impact</Badge>
              <Badge variant="outline">{headline.category}</Badge>
              <span className="text-xs text-muted-foreground">{headline.date}</span>
            </div>
            <h2 className="mt-4 text-2xl font-semibold tracking-normal">{emptyLabel(headline.title, "暂无组织头条")}</h2>
            <p className="mt-3 text-sm leading-6 text-muted-foreground">{emptyLabel(headline.summary, "等待更多任务、复盘和制度数据形成组织头条。")}</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Organization Momentum</CardTitle>
            <CardDescription>本地规则推导。</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-4xl font-semibold">{momentum.score}</div>
                <Badge className="mt-2" variant={momentum.direction === "up" ? "secondary" : "outline"}>{momentum.direction}</Badge>
              </div>
              <Activity aria-hidden="true" className="size-10 text-muted-foreground" />
            </div>
            <p className="mt-4 text-sm leading-6 text-muted-foreground">{momentum.explanation}</p>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard title="组织健康度" value={health.score} description={health.level} icon={HeartPulse} />
        <MetricCard title="组织阶段" value={evolution.stage.stage} description={evolution.stage.nextStage ? `下一阶段：${evolution.stage.nextStage}` : "已达当前最高阶段"} icon={TrendingUp} />
        <MetricCard title="Execution Pass Rate" value={`${executionHealth.passRate}%`} description={`待修订 ${executionHealth.needsRevision}`} icon={Sparkles} />
        <MetricCard title="本地运行记录" value={agentRunResults.length} description="来自 Agent Run Panel" icon={GitBranch} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Organization Story</CardTitle>
          <CardDescription>本地生成组织叙事。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 xl:grid-cols-3">
          <div className="rounded-md border bg-background p-4">
            <div className="text-sm font-semibold">Weekly Story</div>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">{weeklyStory.summary}</p>
          </div>
          <div className="rounded-md border bg-background p-4">
            <div className="text-sm font-semibold">Monthly Story</div>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">{monthlyStory.summary}</p>
          </div>
          <div className="rounded-md border bg-background p-4">
            <div className="text-sm font-semibold">Current Organization Arc</div>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">{organizationArc.title}：{organizationArc.description}</p>
            <Badge className="mt-3" variant="outline">confidence {organizationArc.confidence}%</Badge>
          </div>
        </CardContent>
      </Card>

      <CausalChain
        title={headlineStory.title}
        summary={headlineStory.summary}
        steps={headlineStory.steps}
        outcome={headlineStory.outcome}
        impactLevel={headlineStory.impactLevel}
        sourceLabel="本地派生因果链"
      />

      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Agent Connector Status</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {connectorStatuses.map((connector) => (
              <div key={connector.officialId} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">{getOfficialName(connector.officialId)} · {connector.runtimeName}</div>
                  <Badge variant={connector.mode === "local-command" ? "secondary" : "outline"}>{connector.statusLabel}</Badge>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Badge variant="outline">{connector.commandConfigured ? "command configured" : "command missing"}</Badge>
                  <Badge variant="outline">{connector.costLevel}</Badge>
                  {connector.confirmRequired ? <Badge variant="outline">requires confirmation</Badge> : null}
                </div>
                {connector.warning ? <p className="mt-2 text-sm text-muted-foreground">{connector.warning}</p> : null}
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Agent Run Logs</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {agentRunResults.slice(0, 5).map((result) => (
              <div key={result.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="secondary">{getOfficialName(result.officialId)}</Badge>
                  <Badge variant="outline">{result.runtimeName}</Badge>
                  <Badge variant="outline">{result.mode}</Badge>
                  <Badge variant={result.status === "success" ? "secondary" : "outline"}>{result.status}</Badge>
                  <span className="text-xs text-muted-foreground">{result.createdAt}</span>
                </div>
                <div className="mt-2 font-medium">{getTaskTitle(result.taskId)}</div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{result.output}</p>
                {result.error ? <p className="mt-2 text-sm text-red-600">{result.error}</p> : null}
              </div>
            ))}
            {agentRunResults.length === 0 ? <div className="rounded-md border bg-background p-4 text-sm text-muted-foreground">还没有 Agent Run 记录。</div> : null}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Dynamics Layer</CardTitle>
            <CardDescription>张力、涌现和未来轨迹均为本地规则推导。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="rounded-md border bg-background p-4">
              <div className="font-medium">Tension Monitor</div>
              <div className="mt-3 grid gap-2">
                {tensions.slice(0, 4).map((item) => (
                  <div key={item.id} className="rounded-md bg-muted px-3 py-2 text-sm">
                    <span className="font-medium">{item.title}</span>
                    <span className="ml-2 text-muted-foreground">{item.recommendation}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="font-medium">Emergence Signals</div>
              <div className="mt-3 grid gap-2">
                {emergenceSignals.slice(0, 4).map((signal) => (
                  <div key={signal.id} className="rounded-md bg-muted px-3 py-2 text-sm">
                    {signal.title} · confidence {signal.confidence}%
                  </div>
                ))}
              </div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="font-medium">Future Trajectory</div>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{trajectory.currentState} → {trajectory.projectedState}</p>
              <Badge className="mt-2" variant="outline">本地规则推导 · {trajectory.confidence}%</Badge>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Intervention Layer</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            <div className="rounded-md border bg-background p-4">
              <div className="text-sm font-semibold">Organization Focus</div>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{primaryFocus.title}：{primaryFocus.reason}</p>
              <Badge className="mt-2" variant="secondary">{primaryFocus.horizon}</Badge>
            </div>
            {interventions.slice(0, 4).map((item) => (
              <div key={item.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={item.level === "critical" ? "default" : "outline"}>{item.level}</Badge>
                  <span className="font-medium">{item.title}</span>
                </div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{item.recommendation}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Impact Center</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {impactChains.slice(0, 3).map((chain) => (
              <CausalChain
                key={chain.id}
                title={chain.title}
                summary={chain.summary}
                steps={chain.steps}
                outcome={chain.outcome}
                impactLevel={chain.impactLevel}
                sourceLabel="本地派生因果链"
              />
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Learning Loop</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {learningLoops.slice(0, 3).map((loop) => (
              <CausalChain
                key={loop.id}
                title={loop.title}
                summary="问题进入复盘，经验沉淀为制度，再反向改善执行。"
                steps={[
                  { title: "问题", description: loop.problem, type: "review" },
                  { title: "经验", description: loop.experience, type: "review" },
                  { title: "制度", description: loop.rule, type: "rule" },
                  { title: "执行", description: loop.execution, type: "task" },
                  { title: "新经验", description: loop.newExperience, type: "milestone" },
                ]}
                outcome={loop.result}
                impactLevel="medium"
                sourceLabel="learning loop"
              />
            ))}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle>Growth Top 5</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {fastestGrowing.map((state, index) => (
              <div key={state.officialId} className="rounded-md border bg-background p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{index + 1}. {state.officialName}</span>
                  <Badge variant="outline">{state.growthScore}</Badge>
                </div>
                <p className="mt-2 text-sm text-muted-foreground">近期变化 {state.recentDelta >= 0 ? "+" : ""}{state.recentDelta} · {state.rank.currentRank}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Agent Network</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {network.map((pair, index) => (
              <div key={`${pair.agentAId}-${pair.agentBId}-${index}`} className="rounded-md border bg-background p-4">
                <div className="font-medium">{pair.agentAName} ↔ {pair.agentBName}</div>
                <p className="mt-2 text-sm text-muted-foreground">持续协作并形成稳定关系，成功合作 {pair.successCount} 次。</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Rule Stability</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {ruleStability.slice(0, 5).map((item) => (
              <div key={item.ruleId} className="rounded-md border bg-background p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{item.title}</span>
                  <Badge variant="outline">{item.state}</Badge>
                </div>
                <p className="mt-2 text-sm text-muted-foreground">{item.description}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Memory Wall</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {memoryWall.slice(0, 6).map((event, index) => (
              <div key={`${event.id}-${index}`} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={event.impact === "high" ? "default" : "outline"}>{event.impact === "high" ? "组织转折点" : event.impact}</Badge>
                  <span className="text-xs text-muted-foreground">{event.date}</span>
                </div>
                <div className="mt-2 font-medium">{event.title}</div>
                <p className="mt-2 text-sm text-muted-foreground">{event.description}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Chronicle Center</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {chronicleCenter.events.slice(0, 6).map((event, index) => (
              <div key={`${event.id}-${index}`} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={event.impact === "high" ? "default" : "outline"}>{event.impact}</Badge>
                  <Badge variant="outline">{event.category}</Badge>
                  <span className="text-xs text-muted-foreground">{event.date}</span>
                </div>
                <div className="mt-2 font-medium">{event.title}</div>
                <p className="mt-2 text-sm text-muted-foreground">{event.description}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <NarrativeGraph
        title="Relationship Evolution"
        caption="本地派生关系演化摘要。"
        nodes={relationshipEvolution.slice(0, 5).map((item) => ({
          title: item.title,
          description: `${item.currentStage} → ${item.futureTrend}`,
          tone: item.confidence > 80 ? "impact" : "memory",
        }))}
      />

      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Advisor Center</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {advice.slice(0, 5).map((item) => (
              <div key={item.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={item.level === "critical" ? "default" : "outline"}>{item.level}</Badge>
                  <span className="font-medium">{item.title}</span>
                </div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{item.recommendation}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Organization Goals</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {goals.slice(0, 5).map((goal) => (
              <div key={goal.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{goal.horizon}</Badge>
                  <span className="font-medium">{goal.title}</span>
                </div>
                <p className="mt-2 text-sm text-muted-foreground">{goal.description}</p>
              </div>
            ))}
            <div className="rounded-md border bg-muted/40 p-4 text-sm text-muted-foreground">
              Future Projection：{projection.currentStage} → {projection.projectedStage}，confidence {projection.confidence}%。
            </div>
          </CardContent>
        </Card>
      </div>

      {/* ── Runtime Warnings ── */}
      {runtimeWarnings.length > 0 && (
        <Card className="border-yellow-400/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertTriangle className="size-5 text-yellow-500" />
              Runtime Warnings
            </CardTitle>
            <CardDescription>Defensive runtime 捕获的异常。已使用降级默认值，避免页面崩溃。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-2">
            {runtimeWarnings.map((w, i) => (
              <div key={i} className="flex items-start gap-2 rounded-md bg-muted px-3 py-2 text-sm">
                <Badge variant={w.level === "critical" ? "default" : "outline"} className="mt-0.5 shrink-0">
                  {w.level}
                </Badge>
                <div className="text-muted-foreground">
                  <span className="font-medium text-foreground">{w.source}</span> — {w.message}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </section>
  )
}
