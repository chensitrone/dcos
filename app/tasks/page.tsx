import Link from "next/link"
import { cookies, headers } from "next/headers"
import { GovernanceNavigation } from "@/components/governance-navigation"
import { PageHeader } from "@/components/page-header"
import { getAgentConnectorStatuses } from "@/lib/agent-connectors"
import { readCourtBoardItems } from "@/lib/court-board-store"
import {
  DCOS_OPERATOR_COOKIE_NAME,
  hasDcosOperatorCookie,
  isDirectLoopbackReadHeader,
} from "@/lib/dcos-operator-auth"
import { getAgentRuntime, getOfficials, getProjects, getRules, getTaskReviews, getTasks } from "@/lib/data"
import { ResultFeedbackPanel } from "./result-feedback-panel"
import { TaskWorkspace } from "./task-workspace"

// 依赖运行态议事厅数据，不能静态化。
export const dynamic = "force-dynamic"

type TasksPageProps = {
  searchParams: Promise<{ taskId?: string | string[] }>
}

export default async function TasksPage({ searchParams }: TasksPageProps) {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()])
  const canReadBoard =
    hasDcosOperatorCookie(cookieStore.get(DCOS_OPERATOR_COOKIE_NAME)?.value) ||
    isDirectLoopbackReadHeader(headerStore)
  const projects = getProjects()
  const tasks = getTasks()
  const officials = getOfficials()
  const runtimes = getAgentRuntime()
  const connectorStatuses = getAgentConnectorStatuses(runtimes)
  const rules = getRules()
  const reviews = getTaskReviews()
  const courtBoardItems = canReadBoard ? await readCourtBoardItems() : []
  const params = await searchParams
  const focusTaskId = typeof params.taskId === "string" ? params.taskId.trim() : ""
  const linkedBoardItems = focusTaskId
    ? courtBoardItems.filter((item) => item.linkedTaskId === focusTaskId).sort((left, right) => left.id.localeCompare(right.id))
    : []
  const linkedBoardItem = linkedBoardItems.length === 1 ? linkedBoardItems[0] : undefined

  return (
    <main className="min-w-0 overflow-x-hidden">
      <PageHeader title="奏折 / 任务中心" titleEn="Structured Agent Communication" description="集中查看任务队列、负责人、审核人、状态、执行记录和审核结果。" />
      <GovernanceNavigation current="task_authority" taskId={focusTaskId || undefined} ticketId={linkedBoardItem?.id} />
      {!canReadBoard && (
        <p className="px-6 py-4 text-sm text-muted-foreground">
          远程访问议事厅运行态数据需要<Link href="/remote-access" className="underline">操作员登录</Link>后查看。
        </p>
      )}
      <TaskWorkspace
        initialTasks={tasks}
        projects={projects}
        officials={officials}
        runtimes={runtimes}
        connectorStatuses={connectorStatuses}
        rules={rules}
        reviews={reviews}
        initialCourtBoardItems={courtBoardItems}
        focusTaskId={focusTaskId || undefined}
      />
      <ResultFeedbackPanel initialTasks={tasks} projects={projects} officials={officials} runtimes={runtimes} />
    </main>
  )
}
