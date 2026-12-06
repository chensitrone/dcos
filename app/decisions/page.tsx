import { GovernanceNavigation } from "@/components/governance-navigation"
import { DataTable } from "@/components/data-table"
import { PageHeader } from "@/components/page-header"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { OperationalDecisionLedger } from "@/app/decisions/operational-decision-ledger"
import { getDecisionLog, getOfficialName, getProjectName } from "@/lib/data"

type DecisionsPageProps = {
  searchParams: Promise<{ ticketId?: string | string[] }>
}

export default async function DecisionsPage({ searchParams }: DecisionsPageProps) {
  const decisions = getDecisionLog()
  const params = await searchParams
  const focusTicketId = typeof params.ticketId === "string" ? params.ticketId.trim() : ""

  return (
    <>
      <PageHeader title="决策录" titleEn="Operational Governance + Legacy Memory" description="Operational Decision Ledger 与历史 Organizational Memory 明确分层；历史 JSON 不因展示而获得治理 authority。" />
      <GovernanceNavigation current="decision_ledger" ticketId={focusTicketId || undefined} />
      <OperationalDecisionLedger focusTicketId={focusTicketId || undefined} />
      <Card>
        <CardHeader>
          <CardTitle>Legacy Organizational Memory</CardTitle>
          <CardDescription>
            来源固定为 data/decision_log.json，仅作为历史展示与 memory export；authority = legacy_memory_only，未迁移到 Operational Decision Ledger。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable
            rows={decisions}
            getRowKey={(decision) => decision.id}
            columns={[
              { header: "时间", className: "min-w-40", cell: (decision) => decision.time },
              { header: "决策内容", className: "min-w-72", cell: (decision) => <span className="font-medium">{decision.decision}</span> },
              { header: "决策原因", className: "min-w-80", cell: (decision) => decision.reason },
              { header: "影响项目", className: "min-w-48", cell: (decision) => decision.affectedProjects.map(getProjectName).join("、") },
              { header: "影响 Agent", className: "min-w-56", cell: (decision) => decision.affectedAgents.map(getOfficialName).join("、") },
              { header: "参与 Agent", className: "min-w-56", cell: (decision) => decision.participantAgentIds.map(getOfficialName).join("、") },
              { header: "执行状态", className: "min-w-28", cell: (decision) => <Badge variant="secondary">{decision.executionStatus}</Badge> },
              { header: "后续影响", className: "min-w-80", cell: (decision) => decision.impact },
            ]}
          />
        </CardContent>
      </Card>
    </>
  )
}
