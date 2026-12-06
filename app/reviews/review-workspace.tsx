"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { Award, CheckCircle2, ClipboardCheck, RotateCcw, ShieldAlert, Users } from "lucide-react"
import { CausalChain } from "@/components/causal-chain"
import { DataTable } from "@/components/data-table"
import { MetricCard } from "@/components/metric-card"
import { ReviewDetailCard } from "@/components/review-detail-card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { calculateOrganizationEvolution, calculateRuleImpact } from "@/lib/growth"
import { calculateRuleCausalChains, calculateRuleChronicle, calculateRuleLifecycle } from "@/lib/chronicle"
import { getLocalReviews, getLocalRules, saveLocalRules } from "@/lib/local-store"
import { generatePrincipleReflections } from "@/lib/principles"
import type { AgentProfile, LocalRuleRecord, LocalTaskReview, Official, Project, PrincipleReflection, RuleRecord, Task, TaskReview } from "@/lib/types"

type ReviewWorkspaceProps = {
  reviews: TaskReview[]
  rules: RuleRecord[]
  projects: Project[]
  officials: Official[]
  tasks: Task[]
  profiles: AgentProfile[]
}

function getMostCommonFailureReason(reviews: TaskReview[]) {
  const counts = new Map<string, number>()

  reviews.flatMap((review) => review.failureReasons).forEach((reason) => {
    counts.set(reason, (counts.get(reason) ?? 0) + 1)
  })

  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "暂无失败原因"
}

function nowLabel() {
  const date = new Date()
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function getBestOwner(reviews: TaskReview[], getOfficialName: (officialId: string) => string) {
  const scores = new Map<string, number>()

  reviews.forEach((review) => {
    const resultScore = review.result === "成功" ? 2 : review.result === "部分成功" ? 1 : -1
    scores.set(review.nextRecommendedOwnerId, (scores.get(review.nextRecommendedOwnerId) ?? 0) + resultScore)
  })

  const bestOwnerId = Array.from(scores.entries()).sort((a, b) => b[1] - a[1])[0]?.[0]
  return bestOwnerId ? getOfficialName(bestOwnerId) : "暂无推荐"
}

export function ReviewWorkspace({ reviews, rules, projects, officials, tasks, profiles }: ReviewWorkspaceProps) {
  const [selectedReviewId, setSelectedReviewId] = useState(reviews[0]?.id ?? "")
  const [localReviews, setLocalReviews] = useState<LocalTaskReview[]>([])
  const [localRules, setLocalRules] = useState<LocalRuleRecord[]>([])
  const [reflections, setReflections] = useState<PrincipleReflection[]>([])
  const selectedReview = reviews.find((review) => review.id === selectedReviewId) ?? reviews[0]
  const getOfficialName = useCallback(
    (officialId: string) => officials.find((official) => official.id === officialId)?.name ?? officialId,
    [officials],
  )
  const getProjectName = (projectId: string) => projects.find((project) => project.id === projectId)?.name ?? projectId
  const getTaskTitle = (taskId: string) => tasks.find((task) => task.id === taskId)?.title ?? taskId

  useEffect(() => {
    setLocalReviews(getLocalReviews())
    setLocalRules(getLocalRules())
  }, [])

  // 切换复盘时重新生成家训反省
  useEffect(() => {
    if (!selectedReview) return
    const task = tasks.find((t) => t.id === selectedReview.taskId)
    if (!task) return
    setReflections(
      generatePrincipleReflections({
        riskLevel: task.riskLevel,
        priority: task.priority,
        title: task.title,
        description: task.description ?? "",
        projectId: task.projectId,
      }),
    )
  }, [selectedReview, tasks])

  const metrics = useMemo(() => {
    const successCount = reviews.filter((review) => review.result === "成功").length
    const rejectedCount = reviews.filter((review) => review.result === "打回重做" || review.result === "失败").length
    const averageContribution =
      reviews.length === 0
        ? 0
        : Math.round((reviews.reduce((total, review) => total + review.contributionDelta, 0) / reviews.length) * 10) / 10

    return {
      successCount,
      rejectedCount,
      averageContribution,
      mostCommonFailureReason: getMostCommonFailureReason(reviews),
      bestOwner: getBestOwner(reviews, getOfficialName),
    }
  }, [reviews, getOfficialName])
  const ruleImpacts = useMemo(
    () => calculateRuleImpact({ officials, profiles, tasks, reviews, rules, localReviews, localRules }).slice(0, 6),
    [officials, profiles, tasks, reviews, rules, localReviews, localRules],
  )
  const evolution = useMemo(
    () => calculateOrganizationEvolution({ officials, profiles, tasks, reviews, rules, localReviews, localRules }),
    [officials, profiles, tasks, reviews, rules, localReviews, localRules],
  )
  const ruleChronicle = useMemo(
    () => calculateRuleChronicle({ officials, profiles, tasks, reviews, rules, localReviews, localRules }),
    [officials, profiles, tasks, reviews, rules, localReviews, localRules],
  )
  const ruleLifecycle = useMemo(
    () => calculateRuleLifecycle({ officials, profiles, tasks, reviews, rules, localReviews, localRules }),
    [officials, profiles, tasks, reviews, rules, localReviews, localRules],
  )
  const ruleCausalChains = useMemo(
    () => calculateRuleCausalChains({ officials, profiles, tasks, reviews, rules, localReviews, localRules }),
    [officials, profiles, tasks, reviews, rules, localReviews, localRules],
  )

  function convertToRule(review: LocalTaskReview) {
    if (localRules.some((rule) => rule.sourceReviewId === review.id)) {
      return
    }

    const newRule: LocalRuleRecord = {
      id: `LOCAL-RULE-${Date.now()}`,
      title: `${review.title} 制度化规则`,
      sourceReviewId: review.id,
      reason: `由本地复盘沉淀：${review.reason}；改进建议：${review.improvement}`,
      appliesTo: review.relatedAgents.map(getOfficialName),
      severity: "中",
      status: "生效中",
      createdAt: nowLabel(),
    }
    const nextRules = [...localRules, newRule]
    setLocalRules(nextRules)
    saveLocalRules(nextRules)
  }

  return (
    <>
      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <MetricCard title="总复盘任务数" value={reviews.length + localReviews.length} description="mock 与本地复盘记录" icon={ClipboardCheck} />
        <MetricCard title="成功任务数" value={metrics.successCount} description="结果为成功的复盘" icon={CheckCircle2} />
        <MetricCard title="被驳回任务数" value={metrics.rejectedCount + localReviews.length} description="失败、打回或本地驳回复盘" icon={RotateCcw} />
        <MetricCard title="平均贡献值" value={metrics.averageContribution} description="mock 复盘贡献均值" icon={Award} />
        <MetricCard title="最常见失败原因" value={metrics.mostCommonFailureReason} description="从失败原因中统计" icon={ShieldAlert} />
        <MetricCard title="最适合执行部门" value={metrics.bestOwner} description="按后续推荐和结果粗略判断" icon={Users} />
      </section>

      <section className="grid gap-4 2xl:grid-cols-[1.05fr_1.15fr]">
        <div className="grid gap-4">
          <DataTable
            title="复盘列表"
            rows={reviews}
            getRowKey={(review) => review.id}
            columns={[
              {
                header: "复盘编号",
                className: "min-w-32",
                cell: (review) => (
                  <Button
                    variant={review.id === selectedReview.id ? "default" : "outline"}
                    size="sm"
                    onClick={() => setSelectedReviewId(review.id)}
                  >
                    {review.id}
                  </Button>
                ),
              },
              { header: "对应任务", className: "min-w-64", cell: (review) => getTaskTitle(review.taskId) },
              { header: "所属项目", className: "min-w-40", cell: (review) => getProjectName(review.projectId) },
              { header: "负责人", className: "min-w-28", cell: (review) => getOfficialName(review.ownerId) },
              { header: "审核人", className: "min-w-28", cell: (review) => getOfficialName(review.reviewerId) },
              { header: "任务结果", className: "min-w-28", cell: (review) => <Badge variant="secondary">{review.result}</Badge> },
              {
                header: "贡献值变化",
                className: "min-w-32",
                cell: (review) => `${review.contributionDelta > 0 ? "+" : ""}${review.contributionDelta}`,
              },
              { header: "主要结论", className: "min-w-96", cell: (review) => review.summary },
              { header: "复盘时间", className: "min-w-40", cell: (review) => review.reviewedAt },
            ]}
          />

          <DataTable
            title="本地新增复盘"
            rows={localReviews}
            getRowKey={(review) => review.id}
            columns={[
              { header: "来源", className: "min-w-28", cell: () => <Badge variant="outline">本地新增</Badge> },
              {
                header: "终审来源",
                className: "min-w-40",
                cell: (review) =>
                  review.sourceExecutionResultId ? (
                    <div className="flex flex-wrap gap-2">
                      <Badge variant="secondary">御史台终审</Badge>
                      {review.draftStatus ? <Badge variant="outline">{review.draftStatus}</Badge> : null}
                    </div>
                  ) : (
                    <span className="text-muted-foreground">普通复盘</span>
                  ),
              },
              { header: "复盘编号", className: "min-w-44", cell: (review) => <span className="font-medium">{review.id}</span> },
              { header: "任务", className: "min-w-64", cell: (review) => review.title },
              { header: "项目", className: "min-w-40", cell: (review) => getProjectName(review.projectId) },
              { header: "驳回原因", className: "min-w-72", cell: (review) => review.reason },
              { header: "改进建议", className: "min-w-72", cell: (review) => review.improvement },
              { header: "关联 Agent", className: "min-w-48", cell: (review) => review.relatedAgents.map(getOfficialName).join("、") },
              { header: "原终审结论", className: "min-w-32", cell: (review) => (review.sourceReviewDecision ? <Badge variant="outline">{review.sourceReviewDecision}</Badge> : "无") },
              {
                header: "操作",
                className: "min-w-40",
                cell: (review) => {
                  const converted = localRules.some((rule) => rule.sourceReviewId === review.id)
                  return (
                    <Button size="sm" variant="outline" onClick={() => convertToRule(review)} disabled={converted}>
                      {converted ? "已沉淀" : "沉淀为制度"}
                    </Button>
                  )
                },
              },
            ]}
          />

          <Card>
            <CardHeader>
              <CardTitle>当前复盘的经验规则沉淀</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3">
              {selectedReview.lessons.map((lesson) => (
                <div key={lesson} className="rounded-md border bg-background p-4 text-sm leading-6">
                  {lesson}
                </div>
              ))}
            </CardContent>
          </Card>

          {/* ── Principle Reflection 家训反省 ── */}
          {reflections.length > 0 && (
            <Card className="border-amber-400/40">
              <CardHeader>
                <CardTitle>Principle Reflection · 家训反省</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-3">
                {reflections.map((r, i) => (
                  <div key={r.principleId} className="flex items-start gap-3 rounded-md border bg-background p-3">
                    <Button
                      variant={r.practiced ? "default" : "outline"}
                      size="sm"
                      className="mt-0.5 shrink-0"
                      onClick={() => {
                        const next = [...reflections]
                        next[i] = { ...r, practiced: !r.practiced }
                        setReflections(next)
                      }}
                    >
                      {r.practiced ? "✅" : "⚠️"}
                    </Button>
                    <div className="flex-1">
                      <div className="text-sm font-medium">{r.title}</div>
                      {r.note && (
                        <p className="mt-1 text-xs text-muted-foreground">{r.note}</p>
                      )}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          <DataTable
            title="自动生成制度记录"
            rows={[...rules, ...localRules]}
            getRowKey={(rule) => rule.id}
            columns={[
              {
                header: "来源",
                className: "min-w-28",
                cell: (rule) => ("createdAt" in rule ? <Badge variant="outline">本地新增</Badge> : <Badge variant="secondary">mock</Badge>),
              },
              { header: "规则编号", className: "min-w-40", cell: (rule) => <span className="font-medium">{rule.id}</span> },
              { header: "规则名称", className: "min-w-64", cell: (rule) => rule.title },
              { header: "来源复盘", className: "min-w-40", cell: (rule) => rule.sourceReviewId },
              { header: "适用 Agent", className: "min-w-56", cell: (rule) => rule.appliesTo.join("、") },
              { header: "严重级别", className: "min-w-28", cell: (rule) => <Badge variant="secondary">{rule.severity}</Badge> },
              { header: "状态", className: "min-w-28", cell: (rule) => <Badge variant="outline">{rule.status}</Badge> },
            ]}
          />

          <DataTable
            title="制度影响分析"
            rows={ruleImpacts}
            getRowKey={(impact) => impact.ruleId}
            columns={[
              { header: "制度编号", className: "min-w-40", cell: (impact) => <span className="font-medium">{impact.ruleId}</span> },
              { header: "制度名称", className: "min-w-64", cell: (impact) => impact.title },
              {
                header: "通过率变化",
                className: "min-w-40",
                cell: (impact) => (
                  <div className="font-medium">
                    {impact.beforePassRate}% → {impact.afterPassRate}%
                  </div>
                ),
              },
              { header: "避免失败", className: "min-w-28", cell: (impact) => `${impact.avoidedFailures} 次` },
              {
                header: "证据",
                className: "min-w-96",
                cell: (impact) => (
                  <div className="grid gap-1 text-sm text-muted-foreground">
                    {impact.evidence.slice(0, 3).map((item) => (
                      <span key={item}>{item}</span>
                    ))}
                  </div>
                ),
              },
            ]}
          />

          <Card>
            <CardHeader>
              <CardTitle>Rule Chronicle</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3">
              {ruleChronicle
                .slice(0, 6)
                .map((event) => (
                  <div key={event.id} className="rounded-md border bg-background p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={event.impact === "high" ? "default" : "secondary"}>{event.impact}</Badge>
                      <Badge variant="outline">本地派生编年史</Badge>
                      <span className="text-xs text-muted-foreground">{event.date}</span>
                    </div>
                    <div className="mt-2 font-medium">{event.title}</div>
                    <p className="mt-2 text-sm leading-6 text-muted-foreground">{event.description}</p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {event.relatedAgents.map((agent) => (
                        <Badge key={agent} variant="outline">
                          {agent}
                        </Badge>
                      ))}
                      {event.relatedTasks.map((task) => (
                        <Badge key={task} variant="muted">
                          {task}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ))}
              <div className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
                关系影响：{evolution.relationshipHistory[0] ? `${evolution.relationshipHistory[0].agentAName} ↔ ${evolution.relationshipHistory[0].agentBName}：${evolution.relationshipHistory[0].event}` : "暂无关系演化事件"}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Rule Story</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">Rule Causal Chain</Badge>
                <span className="text-xs text-muted-foreground">Derived locally from reviews and rules; this is not statistical causal proof.</span>
              </div>
              {ruleCausalChains.slice(0, 4).map((chain) => (
                <CausalChain
                  key={chain.id}
                  title={chain.title}
                  summary={chain.summary}
                  steps={chain.steps}
                  outcome={chain.outcome}
                  impactLevel={chain.impactLevel}
                  sourceLabel="rule story"
                  compact
                />
              ))}
              <div className="grid gap-3 md:grid-cols-2">
                {ruleLifecycle.slice(0, 4).map((rule) => (
                  <div key={rule.ruleId} className="rounded-md border bg-background p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={rule.currentStage === "核心制度" ? "default" : "secondary"}>{rule.currentStage}</Badge>
                      <span className="text-xs text-muted-foreground">{rule.ruleId}</span>
                    </div>
                    <div className="mt-2 font-medium">{rule.title}</div>
                    <p className="mt-2 text-sm leading-6 text-muted-foreground">{rule.impactSummary}</p>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </div>

        <div className="min-w-0">
          <ReviewDetailCard review={selectedReview} />
        </div>
      </section>
    </>
  )
}
