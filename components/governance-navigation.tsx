import Link from "next/link"

import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { buildGovernanceSurfaceLinks, type GovernanceNavigationContext, type GovernanceSurfaceId } from "@/lib/governance-navigation"

const authorityLabels = {
  authoritative_state: "权威任务状态",
  read_only_projection: "只读派生投影",
  operational_record: "运营决策记录 · truth=false",
  evidence_explanation: "证据解释 · truth=false",
  compatibility_view: "本地/历史兼容视图",
} as const

type GovernanceNavigationProps = GovernanceNavigationContext & {
  current: GovernanceSurfaceId
  compact?: boolean
}

export function GovernanceNavigation({ current, compact = false, taskId, ticketId, executionId, capability }: GovernanceNavigationProps) {
  const links = buildGovernanceSurfaceLinks({ taskId, ticketId, executionId, capability })

  return (
    <Card className="min-w-0" id="governance-navigation">
      <CardHeader>
        <CardTitle>治理导航 / Authority Map</CardTitle>
        <CardDescription>
          同一任务或执行可能跨多个产品面出现，但每个产品面的 authority 不同。链接只携带已有标识，不推断缺失的 taskId / ticketId / executionId。
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <nav className="flex flex-wrap gap-2" aria-label="Governance surfaces">
          {links.map((link) => (
            <Link
              key={link.id}
              href={link.href}
              className={`rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted ${current === link.id ? "bg-secondary font-semibold text-foreground" : "text-muted-foreground"}`}
            >
              {link.label}
            </Link>
          ))}
        </nav>
        {!compact ? (
          <div className="grid gap-2 text-xs md:grid-cols-2 xl:grid-cols-5">
            {links.map((link) => (
              <div key={link.id} className="rounded-md border bg-background p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{link.label}</span>
                  <Badge variant={link.authority === "authoritative_state" ? "secondary" : "outline"}>{authorityLabels[link.authority]}</Badge>
                </div>
                <p className="mt-2 leading-5 text-muted-foreground">
                  {link.id === "court_board" ? "任务治理状态来自 server-backed Board + 状态机；写入仍需受控 API。" : null}
                  {link.id === "review_queue" ? "从 Board/handoff/attempt 派生，只观察审核瓶颈，不启动 reviewer、不改状态。" : null}
                  {link.id === "decision_ledger" ? "记录 evidence-bound operational decision provenance；finalTruthAuthority=false。" : null}
                  {link.id === "execution_explanation" ? "读取已有 Evidence Graph 做解释；不签发 authority，也不成为 final truth。" : null}
                  {link.id === "task_authority" ? "localStorage / data/tasks.json 状态非权威；只有独立 Court Board 列代表治理状态。" : null}
                </p>
              </div>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
