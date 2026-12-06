import { PageHeader } from "@/components/page-header"
import { OfficialsGrowthTable } from "@/app/officials/officials-growth-table"
import { getAgentConnectorStatuses } from "@/lib/agent-connectors"
import { getAgentProfiles, getAgentRuntime, getOfficials, getRules, getTaskReviews, getTasks } from "@/lib/data"

export default function OfficialsPage() {
  const officials = getOfficials()
  const profiles = getAgentProfiles()
  const tasks = getTasks()
  const reviews = getTaskReviews()
  const rules = getRules()
  const runtimes = getAgentRuntime()
  const connectorStatuses = getAgentConnectorStatuses(runtimes)

  return (
    <>
      <PageHeader title="官员 / Agent 管理" titleEn="Agent Identity + Role-Based Access" description="管理内置 Agent 角色、能力边界、模型配置、状态和贡献表现。" />
      <OfficialsGrowthTable officials={officials} profiles={profiles} tasks={tasks} reviews={reviews} rules={rules} runtimes={runtimes} connectorStatuses={connectorStatuses} />
    </>
  )
}
