import Link from "next/link"
import { notFound } from "next/navigation"
import { ArrowLeft, BookOpen, BriefcaseBusiness, CheckCircle2, CircleAlert, Sparkles, TrendingUp, Users } from "lucide-react"
import { PageHeader } from "@/components/page-header"
import { ProgressBar } from "@/components/progress-bar"
import { StatusBadge } from "@/components/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { OfficialGrowthPanel } from "@/app/officials/[id]/official-growth-panel"
import { costLevelLabels, executionTypeLabels, providerLabels } from "@/lib/agent-registry"
import { getAgentProfileByOfficialId, getAgentProfiles, getAgentRuntimeByOfficialId, getOfficialById, getOfficials, getProjectName, getRules, getTaskReviews, getTasks } from "@/lib/data"
import { getPreamble, getPrinciplesForAgent } from "@/lib/principles"
import type { AgentCapabilityScores, TimelineEventType } from "@/lib/types"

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

const timelineTypeLabels: Record<TimelineEventType, string> = {
  success: "成功",
  warning: "警示",
  promotion: "升迁",
  demotion: "降级",
  transfer: "调岗",
  tag: "标签",
}

type OfficialProfilePageProps = {
  params: Promise<{
    id: string
  }>
}

export function generateStaticParams() {
  return getAgentProfiles().map((profile) => ({ id: profile.officialId }))
}

function ProfileList({ title, items, icon: Icon }: { title: string; items: string[]; icon: typeof CheckCircle2 }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Icon aria-hidden="true" className="size-4" />
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap gap-2">
          {items.map((item) => (
            <Badge key={item} variant="secondary">
              {item}
            </Badge>
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

export default async function OfficialProfilePage({ params }: OfficialProfilePageProps) {
  const { id } = await params
  const official = getOfficialById(id)
  const profile = getAgentProfileByOfficialId(id)
  const officials = getOfficials()
  const profiles = getAgentProfiles()
  const tasks = getTasks()
  const reviews = getTaskReviews()
  const rules = getRules()
  const runtime = getAgentRuntimeByOfficialId(id)

  if (!official || !profile) {
    notFound()
  }

  const agentPrinciples = getPrinciplesForAgent(id)
  const preamble = getPreamble()

  return (
    <>
      <div>
        <Button asChild variant="ghost" size="sm">
          <Link href="/officials">
            <ArrowLeft data-icon="inline-start" aria-hidden="true" />
            返回官员管理
          </Link>
        </Button>
      </div>

      <PageHeader
        title={`${official.titleEn ?? official.name} · ${official.name} 档案`}
        description="Agent 能力画像用于判断适合任务、风险边界、推荐岗位和升迁调岗建议。"
      />

      <section className="grid gap-4 xl:grid-cols-[1fr_1fr_0.9fr]">
        <Card>
          <CardHeader>
            <CardTitle>基础档案</CardTitle>
            <CardDescription>{official.role} · {official.model}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">当前状态</div>
              <div className="mt-2"><StatusBadge value={official.status} /></div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">当前品级</div>
              <div className="mt-2 text-lg font-semibold">{official.rank}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">总任务数</div>
              <div className="mt-2 text-lg font-semibold">{official.totalTasks}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">成功率</div>
              <div className="mt-2 text-lg font-semibold">{official.successRate}%</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">贡献值</div>
              <div className="mt-2 text-lg font-semibold">{official.contribution}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">建议岗位</div>
              <div className="mt-2 text-sm font-medium leading-6">{profile.recommendedPosition}</div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BriefcaseBusiness aria-hidden="true" className="size-4" />
              主要职责
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {official.strengths.map((item) => (
              <Badge key={item} variant="outline">
                {item}
              </Badge>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TrendingUp aria-hidden="true" className="size-4" />
              晋升 / 调岗建议
            </CardTitle>
            <CardDescription>优先展示当前结论，作为吏部决策入口。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 text-sm leading-6">
            <div>
              <div className="font-medium">当前结论</div>
              <p className="mt-1 text-muted-foreground">{profile.promotionAdvice.summary}</p>
            </div>
            <div>
              <div className="font-medium">风险</div>
              <p className="mt-1 text-muted-foreground">{profile.promotionAdvice.risk}</p>
            </div>
            <div>
              <div className="font-medium">建议</div>
              <p className="mt-1 text-muted-foreground">{profile.promotionAdvice.suggestion}</p>
            </div>
            <div>
              <div className="font-medium">晋升条件</div>
              <p className="mt-1 text-muted-foreground">{profile.promotionAdvice.condition}</p>
            </div>
          </CardContent>
        </Card>
      </section>

      <Card>
        <CardHeader>
          <CardTitle>Runtime Profile</CardTitle>
          <CardDescription>当前只做 Agent Runtime 配置登记，不调用真实模型、不自动执行任务。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 lg:grid-cols-[0.8fr_1.2fr]">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">运行工作台</div>
              <div className="mt-2 text-lg font-semibold">{runtime?.runtimeName ?? "未绑定"}</div>
              <div className="mt-1 text-xs text-muted-foreground">{runtime ? `${providerLabels[runtime.provider]} / ${runtime.model}` : "等待配置"}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">推荐任务类型</div>
              <div className="mt-2 text-lg font-semibold">{runtime ? executionTypeLabels[runtime.executionType] : "待配置"}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">成本等级</div>
              <div className="mt-2">{runtime ? <Badge variant="outline">{costLevelLabels[runtime.costLevel]}</Badge> : <Badge variant="outline">待配置</Badge>}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">状态</div>
              <div className="mt-2"><Badge variant={runtime?.enabled ? "secondary" : "outline"}>{runtime?.enabled ? "Enabled" : "Disabled"}</Badge></div>
              <div className="mt-1 text-xs text-muted-foreground">{runtime?.interface ?? "manual"}</div>
            </div>
          </div>
          <div className="rounded-md border bg-background p-4">
            <div className="font-medium">{runtime?.role ?? "尚未配置运行时职责"}</div>
            <div className="mt-3 flex flex-wrap gap-2">
              {(runtime?.capabilities.length ? runtime.capabilities : ["等待配置 capabilities"]).map((capability) => (
                <Badge key={capability} variant="secondary">
                  {capability}
                </Badge>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ── Principle Alignment ── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="size-4" />
            Principle Alignment · 家训对齐
          </CardTitle>
          <CardDescription>
            {official.name} 所遵循的 Digital Court 组织原则
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          {preamble && (
            <div className="rounded-md bg-muted/60 p-3">
              <div className="flex items-center gap-2">
                <Badge variant="default" className="shrink-0">{preamble.id}</Badge>
                <span className="text-sm font-medium">{preamble.title}</span>
              </div>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{preamble.summary}</p>
            </div>
          )}
          {agentPrinciples.filter((p) => p.priority > 0).map((p) => (
            <div key={p.id} className="flex items-start gap-3 rounded-md border bg-background p-3">
              <Badge variant="secondary" className="mt-0.5 shrink-0">{p.id}</Badge>
              <div>
                <div className="text-sm font-medium">{p.title}</div>
                <p className="mt-1 text-xs text-muted-foreground">{p.summary}</p>
              </div>
            </div>
          ))}
          {agentPrinciples.length === 1 && (
            <p className="text-sm text-muted-foreground">暂无专门家训对齐记录。</p>
          )}
        </CardContent>
      </Card>

      <OfficialGrowthPanel officialId={id} officials={officials} profiles={profiles} tasks={tasks} reviews={reviews} rules={rules} />

      <section className="grid gap-4 xl:grid-cols-[1fr_1fr]">
        <Card>
          <CardHeader>
            <CardTitle>最近评价</CardTitle>
            <CardDescription>{profile.recentEvaluation.summary}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 text-sm leading-6">
            <div className="rounded-md border bg-background p-4">
              <div className="font-medium">优势</div>
              <p className="mt-1 text-muted-foreground">{profile.recentEvaluation.strength}</p>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="font-medium">风险</div>
              <p className="mt-1 text-muted-foreground">{profile.recentEvaluation.risk}</p>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="font-medium">下一步建议</div>
              <p className="mt-1 text-muted-foreground">{profile.recentEvaluation.nextSuggestion}</p>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Users aria-hidden="true" className="size-4" />
              常协作官员
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {profile.topPartners.map((partner) => (
              <div key={partner.officialId} className="rounded-md border bg-background p-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="font-medium">{partner.name}</div>
                  <Badge variant="secondary">{partner.collaborationScore}%</Badge>
                </div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{partner.reason}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </section>

      <section className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>能力评分</CardTitle>
            <CardDescription>每项 0-100 分，来自本地 mock 画像数据。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            {(Object.entries(profile.capabilities) as [keyof AgentCapabilityScores, number][]).map(([key, value]) => (
              <ProgressBar key={key} label={capabilityLabels[key]} value={value} />
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>任务适配度</CardTitle>
            <CardDescription>用于辅助任务派发，不代表真实 Agent 调用结果。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            {profile.taskFit.map((item) => (
              <ProgressBar key={item.type} label={item.type} value={item.score} />
            ))}
          </CardContent>
        </Card>
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <ProfileList title="适合任务" items={profile.bestFor} icon={CheckCircle2} />
        <ProfileList title="不适合任务" items={profile.notFor} icon={CircleAlert} />
      </section>

      <section className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>最近成功案例</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {profile.successCases.map((item) => (
              <div key={item.taskId} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">{item.title}</div>
                  <Badge variant="outline">{item.taskId}</Badge>
                </div>
                <div className="mt-2 text-sm text-muted-foreground">{getProjectName(item.projectId)}</div>
                <p className="mt-3 text-sm leading-6">{item.contributionNote}</p>
                <div className="mt-3 text-sm font-medium">贡献值 +{item.contribution}</div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>最近失败 / 被驳回案例</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {profile.failureCases.map((item) => (
              <div key={item.taskId} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">{item.title}</div>
                  <Badge variant="outline">{item.taskId}</Badge>
                </div>
                <div className="mt-2 text-sm text-muted-foreground">{getProjectName(item.projectId)}</div>
                <p className="mt-3 text-sm leading-6">{item.reason}</p>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{item.improvement}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </section>

      <section className="grid gap-4">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Sparkles aria-hidden="true" className="size-4" />
              官员成长时间线
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            {profile.timeline.map((item) => (
              <div key={`${item.date}-${item.event}`} className="grid gap-1 border-l-2 border-border pl-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{item.date}</span>
                  <Badge variant="secondary">{timelineTypeLabels[item.type]}</Badge>
                </div>
                <p className="text-sm leading-6 text-muted-foreground">{item.event}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </section>
    </>
  )
}
