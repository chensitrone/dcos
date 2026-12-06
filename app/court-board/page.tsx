import Link from "next/link"
import { cookies, headers } from "next/headers"
import { GovernanceNavigation } from "@/components/governance-navigation"
import { PageHeader } from "@/components/page-header"
import { readCourtBoardItems } from "@/lib/court-board-store"
import {
  DCOS_OPERATOR_COOKIE_NAME,
  hasDcosOperatorCookie,
  isDirectLoopbackReadHeader,
} from "@/lib/dcos-operator-auth"
import { CourtBoardWorkspace } from "./court-board-workspace"

// 议事厅是运行态数据，必须每次请求实时读盘，不能被静态化成构建期快照。
export const dynamic = "force-dynamic"

type CourtBoardPageProps = {
  searchParams: Promise<{ taskId?: string | string[] }>
}

export default async function CourtBoardPage({ searchParams }: CourtBoardPageProps) {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()])
  const hasOperatorCookie = hasDcosOperatorCookie(cookieStore.get(DCOS_OPERATOR_COOKIE_NAME)?.value)
  const canReadBoard = hasOperatorCookie || isDirectLoopbackReadHeader(headerStore)
  const items = canReadBoard ? await readCourtBoardItems() : []
  const params = await searchParams
  const focusTaskId = typeof params.taskId === "string" ? params.taskId.trim() : ""
  const exactFocusedItem = focusTaskId ? items.find((item) => item.id === focusTaskId) : undefined
  const linkedFocusedItems = focusTaskId
    ? items.filter((item) => item.linkedTaskId === focusTaskId).sort((left, right) => left.id.localeCompare(right.id))
    : []
  const focusedItem = exactFocusedItem ?? (linkedFocusedItems.length === 1 ? linkedFocusedItems[0] : undefined)

  return (
    <>
      <PageHeader
        title="议事厅"
        titleEn="Court Board"
        description="跨 Agent 的 server-backed 共享黑板。结构化工单通过受控 API 完成派活、交活、审查与待朱批；运行态写入受鉴权与状态机约束，不自动唤醒真实 Agent。"
      />
      <GovernanceNavigation
        current="court_board"
        ticketId={focusedItem?.id}
        taskId={focusedItem?.linkedTaskId}
      />
      {canReadBoard ? (
        <CourtBoardWorkspace
          initialItems={items}
          initialGeneratedAt={new Date().toISOString()}
          focusTaskId={focusTaskId || undefined}
          hasOperatorCookie={hasOperatorCookie}
        />
      ) : (
        <p className="px-6 py-8 text-sm text-muted-foreground">
          远程访问请先<Link href="/remote-access" className="underline">完成操作员登录</Link>，再查看议事厅。
        </p>
      )}
    </>
  )
}
