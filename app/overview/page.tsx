import { AlertTriangle, BookOpen, Brain, CheckCircle2, Clock, FolderKanban, ShieldCheck, ShieldCheck as ShieldOk, Users } from "lucide-react"
import { DataTable } from "@/components/data-table"
import { MetricCard } from "@/components/metric-card"
import { PageHeader } from "@/components/page-header"
import { StatusBadge } from "@/components/status-badge"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { GrowthCommandCenter } from "@/app/growth-command-center"
import { getAgentConnectorStatuses } from "@/lib/agent-connectors"
import { agentRoutingRules, calculateOrganizationAgentReadiness, costLevelLabels, executionTypeLabels, providerLabels } from "@/lib/agent-registry"
import {
  getAgentProfiles,
  getAgentProfileByOfficialId,
  getAgentRuntime,
  getDecisionLog,
  getOfficialName,
  getOfficials,
  getProjectName,
  getProjects,
  getProjectStates,
  getRules,
  getTaskReviews,
  getTasks,
} from "@/lib/data"
import { calculateSystemHealth } from "@/lib/health"
import { calculateProjectReadiness } from "@/lib/beanlink-readiness"
import { exportVault, type MemoryStats } from "@/lib/memory-export"
import { getPreamble, getTopPrinciples } from "@/lib/principles"
import type { RiskLevel } from "@/lib/types"

const riskWarnings: {
  title: string
  level: RiskLevel
  projectId: string
  agentId: string
  suggestion: string
}[] = [
  {
    title: "工部高风险模块曾被打回",
    level: "高",
    projectId: "coffee-platform",
    agentId: "works",
    suggestion: "认证相关任务先交翰林院出方案，再由御史台审核。",
  },
  {
    title: "御史台待审核任务积压",
    level: "中",
    projectId: "coffee-platform",
    agentId: "censorate",
    suggestion: "区分强审查和轻量审查，避免普通任务排队。",
  },
  {
    title: "孙悟空执行力强但风险意识偏低",
    level: "高",
    projectId: "coffee-platform",
    agentId: "wukong",
    suggestion: "高强度执行前必须由唐僧锁定禁止事项。",
  },
  {
    title: "test-project 需要持续制度沉淀",
    level: "中",
    projectId: "test-project",
    agentId: "archive",
    suggestion: "复盘结论及时转化为 rules.json 制度记录。",
  },
]

export default function DashboardPage() {
  const projects = getProjects()
  const officials = getOfficials()
  const tasks = getTasks()
  const projectStates = getProjectStates()
  const decisions = getDecisionLog()
  const reviews = getTaskReviews()
  const profiles = getAgentProfiles()
  const rules = getRules()
  const agentRuntime = getAgentRuntime()
  const connectorStatuses = getAgentConnectorStatuses(agentRuntime)
  const agentReadiness = calculateOrganizationAgentReadiness(officials, agentRuntime)
  const inProgressTasks = tasks.filter((task) => task.status === "执行中")
  const reviewTasks = tasks.filter((task) => task.status === "待审核")
  const completedTasks = tasks.filter((task) => task.status === "已完成")
  const riskyTasks = tasks.filter((task) => task.riskLevel === "高" || task.priority === "紧急")
  const statusStats = ["执行中", "待审核", "空闲", "离线"].map((status) => ({
    status,
    count: officials.filter((official) => official.status === status).length,
  }))
  const topOfficials = officials.toSorted((a, b) => b.contribution - a.contribution).slice(0, 5)

  // ── Stability Kit ──

  const systemHealth = calculateSystemHealth({
    projectCount: projects.length,
    taskCount: tasks.length,
    officialCount: officials.length,
    ruleCount: rules.length,
    reviewCount: reviews.length,
    growthCanCalculate: tasks.length > 0 && officials.length > 0,
    growthErrorDetail: undefined,
    agentRuntime: agentRuntime.map((r) => ({
      officialId: r.officialId,
      provider: r.provider,
      executionType: r.executionType,
      model: r.model,
      enabled: r.enabled,
    })),
    hasChronicle: reviews.length > 0,
    chronicleCount: reviews.length,
    growthStateCount: 0,
    growthErrorCount: 0,
  })

  // ── Organization Principles ──
  const preamble = getPreamble()
  const topPrinciples = getTopPrinciples(3)

  // ── Memory Readiness ──
  const memoryStats: MemoryStats = exportVault().stats

  const beanlinkProject = projects.find((p) => p.id === "beanlink")
  const beanlinkTasks = tasks.filter((t) => t.projectId === "beanlink")
  const beanlinkReviews = reviews.filter((r) => r.projectId === "beanlink")
  const beanlinkReadiness = calculateProjectReadiness({
    projectId: "beanlink",
    taskCount: beanlinkTasks.length,
    ruleCount: rules.length,
    reviewCount: beanlinkReviews.length,
    linkedAgents: beanlinkProject?.linkedAgents ?? [],
    agentRuntime: agentRuntime.map((r) => ({ officialId: r.officialId, enabled: r.enabled })),
    hasPromptGenerator: false,
  })

  return (
    <>
      <PageHeader
        title="朝廷控制塔"
        titleEn="Agent Organization Dashboard"
        description="用项目、任务、官员、复盘和决策数据形成一个本地 AI Organization OS 控制塔。"
      />

      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6">
        <MetricCard title="项目数量" value={projects.length} description="纳入管理的项目" icon={FolderKanban} />
        <MetricCard title="Agent 数量" value={officials.length} description="内置官员与执行角色" icon={Users} />
        <MetricCard title="进行中任务" value={inProgressTasks.length} description="正在执行" icon={Clock} />
        <MetricCard title="待审核任务" value={reviewTasks.length} description="等待审查" icon={ShieldCheck} />
        <MetricCard title="已完成任务" value={completedTasks.length} description="已沉淀结果" icon={CheckCircle2} />
        <MetricCard title="风险任务" value={riskyTasks.length} description="高风险或紧急" icon={AlertTriangle} />
      </section>

      {/* ── Stability Kit Section ── */}
      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          title="System Health"
          value={systemHealth.health.score}
          description={systemHealth.health.status}
          icon={ShieldOk}
        />
        <MetricCard
          title="Data Integrity"
          value={systemHealth.details.dataIntegrity.score}
          description={systemHealth.details.dataIntegrity.status}
          icon={ShieldCheck}
        />
        <MetricCard
          title="Runtime Integrity"
          value={systemHealth.details.runtimeIntegrity.score}
          description={systemHealth.details.runtimeIntegrity.status}
          icon={Users}
        />
        <MetricCard
          title="BeanLink Readiness"
          value={beanlinkReadiness.score}
          description={beanlinkReadiness.level === "ready" ? "✅ 就绪" : beanlinkReadiness.level === "almost" ? "⚠️ 接近" : "❌ 未就绪"}
          icon={AlertTriangle}
        />
        <MetricCard
          title="Memory Readiness"
          value={memoryStats.vaultFileCount}
          description={`${memoryStats.linkCount} 双链 · 索引 ${memoryStats.indexCompleteness}%`}
          icon={Brain}
        />
      </section>

      {/* ── Runtime Warnings ── */}
      {systemHealth.health.issues.length > 0 && (
        <Card className="border-yellow-400/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertTriangle className="size-5 text-yellow-500" />
              Runtime Warnings
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2">
            {systemHealth.health.issues.map((issue, i) => (
              <div key={i} className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
                {issue}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* ── BeanLink Readiness Detail ── */}
      {beanlinkProject && (
        <Card>
          <CardHeader>
            <CardTitle>BeanLink Readiness</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="flex items-end justify-between gap-3">
              <div>
                <div className="text-sm text-muted-foreground">项目运行准备度</div>
                <div className="mt-2 text-4xl font-semibold">{beanlinkReadiness.score}</div>
                <Badge className="mt-2" variant={beanlinkReadiness.level === "ready" ? "secondary" : "outline"}>
                  {beanlinkReadiness.level === "ready" ? "Ready" : beanlinkReadiness.level === "almost" ? "Almost Ready" : "Not Ready"}
                </Badge>
              </div>
            </div>
            {beanlinkReadiness.blockers.length > 0 && (
              <div>
                <div className="text-sm font-semibold text-red-600 mb-2">阻塞项</div>
                <div className="grid gap-2">
                  {beanlinkReadiness.blockers.map((blocker, i) => (
                    <div key={i} className="rounded-md bg-red-50 dark:bg-red-950/20 px-3 py-2 text-sm text-red-700 dark:text-red-400">
                      {blocker}
                    </div>
                  ))}
                </div>
              </div>
            )}
            {beanlinkReadiness.recommendations.length > 0 && (
              <div>
                <div className="text-sm font-semibold mb-2">建议</div>
                <div className="grid gap-2">
                  {beanlinkReadiness.recommendations.map((rec, i) => (
                    <div key={i} className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
                      {rec}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── Memory Readiness Detail ── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Brain className="size-5" />
            Memory Readiness — Obsidian Vault Export
          </CardTitle>
          <CardDescription>Digital Court 组织记忆层。当前为本地派生预览，所有实体用 [[双链]] 互连，可作为 Obsidian Vault 导出源。</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">Vault 文件</div>
              <div className="mt-2 text-2xl font-semibold">{memoryStats.vaultFileCount}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">双链数量</div>
              <div className="mt-2 text-2xl font-semibold">{memoryStats.linkCount}</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">索引完整度</div>
              <div className="mt-2 text-2xl font-semibold">{memoryStats.indexCompleteness}%</div>
            </div>
            <div className="rounded-md border bg-background p-4">
              <div className="text-xs text-muted-foreground">覆盖项目</div>
              <div className="mt-2 text-2xl font-semibold">{memoryStats.projectCount}</div>
            </div>
          </div>
          <div className="mt-4 grid grid-cols-5 gap-2 text-xs text-muted-foreground">
            <span>{memoryStats.taskCount} 任务</span>
            <span>{memoryStats.reviewCount} 复盘</span>
            <span>{memoryStats.ruleCount} 制度</span>
            <span>{memoryStats.officialCount} Agent</span>
            <span>{memoryStats.indexFileCount} 索引</span>
          </div>
        </CardContent>
      </Card>

      {/* ── Organization Principles 家训 ── */}
      {preamble && (
        <Card className="border-amber-400/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BookOpen className="size-5 text-amber-500" />
              Organization Principles
            </CardTitle>
            <CardDescription>Digital Court 家训总纲</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="rounded-md bg-muted/60 p-4">
              <div className="text-lg font-semibold">{preamble.title}</div>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{preamble.summary}</p>
              {preamble.subtitle && (
                <p className="mt-2 text-sm italic text-muted-foreground">{preamble.subtitle}</p>
              )}
            </div>
            <div className="grid gap-2">
              {topPrinciples.map((p) => (
                <div key={p.id} className="flex items-start gap-3 rounded-md border bg-background p-3">
                  <Badge variant="secondary" className="mt-0.5 shrink-0">{p.id}</Badge>
                  <div>
                    <div className="text-sm font-medium">{p.title}</div>
                    <p className="mt-1 text-xs text-muted-foreground">{p.summary}</p>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <GrowthCommandCenter officials={officials} profiles={profiles} tasks={tasks} reviews={reviews} rules={rules} connectorStatuses={connectorStatuses} />

      <section className="grid gap-4 xl:grid-cols-[0.8fr_1.2fr]">
        <Card>
          <CardHeader>
            <CardTitle>Organization Agent Readiness</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="flex items-end justify-between gap-3">
              <div>
                <div className="text-sm text-muted-foreground">真实 Agent 接入准备度</div>
                <div className="mt-2 text-4xl font-semibold">{agentReadiness.score}</div>
              </div>
              <Badge variant="secondary">
                {agentReadiness.readyCount}/{agentReadiness.totalCount} ready
              </Badge>
            </div>
            <div className="text-sm leading-6 text-muted-foreground">
              已启用 {agentReadiness.enabledCount} 个运行时绑定。当前仍只做配置登记，不调用模型、不自动执行。
            </div>
            <div className="grid gap-2">
              {(agentReadiness.gaps.length > 0 ? agentReadiness.gaps : ["核心运行时配置已具备第一阶段接入条件"]).map((gap) => (
                <div key={gap} className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
                  {gap}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        <DataTable
          title="Agent Runtime Status"
          rows={agentRuntime}
          getRowKey={(runtime) => runtime.officialId}
          columns={[
            { header: "官员", className: "min-w-28", cell: (runtime) => <span className="font-medium">{getOfficialName(runtime.officialId)}</span> },
            { header: "工作台", className: "min-w-28", cell: (runtime) => runtime.runtimeName },
            { header: "模型", className: "min-w-36", cell: (runtime) => runtime.model },
            { header: "职责", className: "min-w-56", cell: (runtime) => runtime.role },
            { header: "推荐任务类型", className: "min-w-32", cell: (runtime) => executionTypeLabels[runtime.executionType] },
            { header: "成本等级", className: "min-w-24", cell: (runtime) => <Badge variant="outline">{costLevelLabels[runtime.costLevel]}</Badge> },
            { header: "状态", className: "min-w-24", cell: (runtime) => <Badge variant={runtime.enabled ? "secondary" : "outline"}>{runtime.enabled ? "Enabled" : "Disabled"}</Badge> },
          ]}
        />
        <Card className="xl:col-span-2">
          <CardHeader>
            <CardTitle>Agent Routing Rules</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-3">
            {agentRoutingRules.map((rule) => (
              <div key={rule.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{rule.id}</Badge>
                  <Badge variant="secondary">{providerLabels[rule.provider]}</Badge>
                </div>
                <div className="mt-3 font-medium">{rule.title}</div>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{rule.description}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </section>

      <section className="grid gap-4 xl:grid-cols-[0.8fr_1.1fr_1.1fr]">
        <Card>
          <CardHeader>
            <CardTitle>Agent 状态分布</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {statusStats.map((item) => (
              <div key={item.status} className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
                <span className="text-sm text-muted-foreground">{item.status}</span>
                <span className="text-lg font-semibold">{item.count}</span>
              </div>
            ))}
          </CardContent>
        </Card>

        <DataTable
          title="本周贡献排行"
          rows={topOfficials}
          getRowKey={(official) => official.id}
          columns={[
            { header: "排名", className: "min-w-20", cell: (official) => topOfficials.findIndex((item) => item.id === official.id) + 1 },
            { header: "Agent", className: "min-w-32", cell: (official) => <span className="font-medium">{official.name}</span> },
            { header: "贡献值", className: "min-w-24", cell: (official) => official.contribution },
            { header: "本周完成", className: "min-w-28", cell: (official) => Math.max(1, Math.round(official.totalTasks / 12)) },
            { header: "品级", className: "min-w-28", cell: (official) => <Badge variant="outline">{official.rank}</Badge> },
          ]}
        />

        <Card>
          <CardHeader>
            <CardTitle>风险预警</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {riskWarnings.map((warning) => (
              <div key={warning.title} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">{warning.title}</div>
                  <StatusBadge value={warning.level} />
                </div>
                <div className="mt-2 text-sm text-muted-foreground">
                  {getProjectName(warning.projectId)} · {getOfficialName(warning.agentId)}
                </div>
                <p className="mt-3 text-sm leading-6">{warning.suggestion}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      </section>

      <section className="grid gap-4 xl:grid-cols-[1.2fr_0.8fr_1fr]">
        <DataTable
          title="近期奏折"
          rows={tasks.slice(0, 5)}
          getRowKey={(task) => task.id}
          columns={[
            { header: "编号", className: "min-w-32", cell: (task) => <span className="font-medium">{task.id}</span> },
            { header: "任务", className: "min-w-56", cell: (task) => task.title },
            { header: "负责人", className: "min-w-28", cell: (task) => getOfficialName(task.ownerId) },
            { header: "状态", className: "min-w-28", cell: (task) => <StatusBadge value={task.status} /> },
          ]}
        />

        <Card>
          <CardHeader>
            <CardTitle>项目国策摘要</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {projectStates.map((state) => (
              <div key={state.projectId} className="rounded-md border bg-background p-4">
                <div className="flex items-center justify-between gap-3">
                  <h2 className="text-sm font-semibold">{getProjectName(state.projectId)}</h2>
                  <Badge variant="outline">{state.currentPhase}</Badge>
                </div>
                <p className="mt-3 text-sm text-muted-foreground">{state.shortTermGoals.join(" / ")}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>最近决策</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {decisions.slice(0, 3).map((decision) => (
              <div key={decision.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">{decision.time}</span>
                  <Badge variant="secondary">{decision.executionStatus}</Badge>
                </div>
                <p className="mt-2 text-sm font-medium leading-6">{decision.decision}</p>
                <p className="mt-2 text-xs text-muted-foreground">
                  影响项目：{decision.affectedProjects.map(getProjectName).join("、")}
                </p>
              </div>
            ))}
          </CardContent>
        </Card>
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>组织记忆信号</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {reviews.slice(0, 3).map((review) => (
              <div key={review.id} className="rounded-md border bg-background p-4">
                <div className="flex flex-wrap gap-2">
                  <Badge variant="outline">{review.id}</Badge>
                  <Badge variant="secondary">{review.result}</Badge>
                </div>
                <p className="mt-3 text-sm leading-6">{review.lessons[0]}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Agent 画像提醒</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            {["secretariat", "works", "wukong"].map((id) => {
              const profile = getAgentProfileByOfficialId(id)
              return (
                <div key={id} className="rounded-md border bg-background p-4">
                  <div className="font-medium">{getOfficialName(id)}</div>
                  <p className="mt-2 text-sm leading-6 text-muted-foreground">{profile?.recentEvaluation.summary}</p>
                </div>
              )
            })}
          </CardContent>
        </Card>
      </section>
    </>
  )
}
