import { GovernanceNavigation } from "@/components/governance-navigation"
import { PageHeader } from "@/components/page-header"
import { ExecutionExplanationWorkspace } from "./execution-explanation-workspace"

type ExecutionsPageProps = {
  searchParams: Promise<{ executionId?: string | string[]; capability?: string | string[] }>
}

export default async function ExecutionsPage({ searchParams }: ExecutionsPageProps) {
  const params = await searchParams
  const executionId = typeof params.executionId === "string" ? params.executionId.trim() : ""
  const capability = typeof params.capability === "string" ? params.capability.trim() : ""

  return (
    <div className="grid gap-6">
      <PageHeader
        title="执行解释"
        titleEn="Canonical Execution Explanation"
        description="按 executionId 读取 Evidence Graph，并用 Governance Query 回答为什么允许、实际运行身份、验证状态、回退链与 reconciliation truth 支持。此页面只解释，不授予或执行任何权限。"
      />
      <GovernanceNavigation current="execution_explanation" executionId={executionId || undefined} capability={capability || undefined} />
      <ExecutionExplanationWorkspace initialExecutionId={executionId} initialCapability={capability} />
    </div>
  )
}
