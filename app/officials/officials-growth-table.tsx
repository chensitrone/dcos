"use client"

import Link from "next/link"
import { useEffect, useMemo, useState } from "react"
import { DataTable } from "@/components/data-table"
import { ProgressBar } from "@/components/progress-bar"
import { StatusBadge } from "@/components/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { calculateAllAgentGrowthStates, calculateGrowthExplanation } from "@/lib/growth"
import { getLocalMeritRecords, getLocalReviews, getLocalRules, getLocalTasks } from "@/lib/local-store"
import type { AgentConnectorStatus, AgentProfile, AgentRuntime, LocalMeritRecord, LocalRuleRecord, LocalTaskReview, Official, RuleRecord, Task, TaskReview } from "@/lib/types"

type OfficialsGrowthTableProps = {
  officials: Official[]
  profiles: AgentProfile[]
  tasks: Task[]
  reviews: TaskReview[]
  rules: RuleRecord[]
  runtimes: AgentRuntime[]
  connectorStatuses: AgentConnectorStatus[]
}

const trendLabels = {
  up: "上升",
  down: "下降",
  flat: "持平",
} as const

export function OfficialsGrowthTable({ officials, profiles, tasks, reviews, rules, runtimes, connectorStatuses }: OfficialsGrowthTableProps) {
  const [localTasks, setLocalTasks] = useState<Task[]>([])
  const [localMeritRecords, setLocalMeritRecords] = useState<LocalMeritRecord[]>([])
  const [localReviews, setLocalReviews] = useState<LocalTaskReview[]>([])
  const [localRules, setLocalRules] = useState<LocalRuleRecord[]>([])

  useEffect(() => {
    setLocalTasks(getLocalTasks())
    setLocalMeritRecords(getLocalMeritRecords())
    setLocalReviews(getLocalReviews())
    setLocalRules(getLocalRules())
  }, [])

  const growthByOfficial = useMemo(() => {
    const states = calculateAllAgentGrowthStates({ officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules })
    return new Map(states.map((state) => [state.officialId, state]))
  }, [officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules])

  const profileByOfficial = useMemo(() => new Map(profiles.map((profile) => [profile.officialId, profile])), [profiles])
  const runtimeByOfficial = useMemo(() => new Map(runtimes.map((runtime) => [runtime.officialId, runtime])), [runtimes])
  const connectorByOfficial = useMemo(() => new Map(connectorStatuses.map((connector) => [connector.officialId, connector])), [connectorStatuses])
  const explanationByOfficial = useMemo(() => {
    const context = { officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules }
    return new Map(officials.map((official) => [official.id, calculateGrowthExplanation(official.id, context)]))
  }, [officials, profiles, tasks, reviews, rules, localTasks, localMeritRecords, localReviews, localRules])

  return (
    <DataTable
      rows={officials}
      getRowKey={(official) => official.id}
      columns={[
        {
          header: "名称",
          className: "min-w-40",
          cell: (official) => (
            <div>
              <div className="font-medium">{official.titleEn ?? official.name}</div>
              <div className="text-xs text-muted-foreground">{official.name} · {official.role}</div>
            </div>
          ),
        },
        {
          header: "Runtime / Model",
          className: "min-w-56",
          cell: (official) => {
            const runtime = runtimeByOfficial.get(official.id)
            const connector = connectorByOfficial.get(official.id)
            return (
              <div className="grid gap-1">
                <div className="flex flex-wrap gap-2">
                  <Badge variant="secondary">{runtime?.runtimeName ?? "Unbound"}</Badge>
                  <Badge variant="outline">{connector?.statusLabel ?? "not configured"}</Badge>
                </div>
                <div className="text-sm font-medium">{runtime?.model ?? official.model}</div>
                <div className="text-xs text-muted-foreground">{runtime?.interface ?? "manual"} · {runtime?.executionType ?? "coordination"}</div>
              </div>
            )
          },
        },
        {
          header: "建议岗位",
          className: "min-w-56",
          cell: (official) => profileByOfficial.get(official.id)?.recommendedPosition ?? "待补充画像",
        },
        {
          header: "成长值",
          className: "min-w-44",
          cell: (official) => {
            const growth = growthByOfficial.get(official.id)
            return growth ? <ProgressBar label={`${growth.growthScore}`} value={Math.min(100, growth.growthScore / 10)} /> : "-"
          },
        },
        {
          header: "自动品级",
          className: "min-w-36",
          cell: (official) => {
            const growth = growthByOfficial.get(official.id)
            return growth ? (
              <div className="grid gap-1">
                <Badge variant="outline">{growth.rank.currentRank}</Badge>
                <span className="text-xs text-muted-foreground">
                  {growth.rank.nextRank ? `距 ${growth.rank.nextRank} 还差 ${growth.rank.remainingToNext}` : "已达当前最高档"}
                </span>
              </div>
            ) : (
              "-"
            )
          },
        },
        {
          header: "成长趋势",
          className: "min-w-28",
          cell: (official) => {
            const growth = growthByOfficial.get(official.id)
            return growth ? (
              <Badge className={growth.growthTrend === "down" ? "text-red-600" : undefined} variant={growth.growthTrend === "down" ? "outline" : "secondary"}>
                {trendLabels[growth.growthTrend]}
              </Badge>
            ) : "-"
          },
        },
        {
          header: "成长来源",
          className: "min-w-72",
          cell: (official) => {
            const explanation = explanationByOfficial.get(official.id)
            const topItems = explanation?.items.filter((item) => item.source !== "base").sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 2) ?? []
            return (
              <div className="grid gap-1 text-sm">
                <div className="font-medium">
                  净增长 {explanation ? `${explanation.netGrowth >= 0 ? "+" : ""}${explanation.netGrowth}` : "-"}
                </div>
                {topItems.map((item) => (
                  <div key={`${item.label}-${item.delta}-${item.relatedIds.join("-")}`} className="text-xs text-muted-foreground">
                    {item.delta > 0 ? "+" : ""}{item.delta} {item.label}
                  </div>
                ))}
              </div>
            )
          },
        },
        {
          header: "性格标签",
          className: "min-w-72",
          cell: (official) => {
            const growth = growthByOfficial.get(official.id)
            return (
              <div className="flex flex-wrap gap-2">
                {(growth?.traits.slice(0, 3) ?? []).map((trait) => (
                  <Badge key={trait.name} variant="secondary">
                    {trait.name}
                  </Badge>
                ))}
              </div>
            )
          },
        },
        { header: "成功率", className: "min-w-24", cell: (official) => `${official.successRate}%` },
        { header: "贡献值", className: "min-w-24", cell: (official) => official.contribution },
        {
          header: "最近评价",
          className: "min-w-80",
          cell: (official) => profileByOfficial.get(official.id)?.recentEvaluation.summary ?? "待补充评价",
        },
        { header: "状态", className: "min-w-28", cell: (official) => <StatusBadge value={official.status} /> },
        {
          header: "操作",
          className: "min-w-32",
          cell: (official) => (
            <Button asChild variant="outline" size="sm">
              <Link href={`/officials/${official.id}`}>查看档案</Link>
            </Button>
          ),
        },
      ]}
    />
  )
}
