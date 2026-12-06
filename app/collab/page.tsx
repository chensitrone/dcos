import { cookies, headers } from "next/headers"

import { PageHeader } from "@/components/page-header"
import { buildCollabBoardSnapshot } from "@/lib/collab-board"
import {
  DCOS_OPERATOR_COOKIE_NAME,
  hasDcosOperatorCookie,
  isDirectLoopbackReadHeader,
} from "@/lib/dcos-operator-auth"
import { CollabBoardClient, CollabRemoteLoginPrompt } from "./collab-board-client"

export const dynamic = "force-dynamic"

export const metadata = {
  title: "多 Agent 协同看板",
}

export default async function CollabBoardPage() {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()])
  const hasOperatorCookie = hasDcosOperatorCookie(cookieStore.get(DCOS_OPERATOR_COOKIE_NAME)?.value)
  const canReadBoard = hasOperatorCookie || isDirectLoopbackReadHeader(headerStore)
  const snapshot = canReadBoard ? await buildCollabBoardSnapshot() : null

  return (
    <>
      <PageHeader
        title="DCOS 多 Agent 协同看板"
        titleEn="Multi-Agent Governance & Human Sign-Off Board"
        description="基于本地 court_board.json 与 memory/inbox/ 的只读治理视图：串联主控派发、受控执行、独立审校与人类终审拍板。页面加载零写入，结案权严格归属人工确认。"
      />
      {snapshot ? (
        <CollabBoardClient initialSnapshot={snapshot} hasOperatorCookie={hasOperatorCookie} />
      ) : (
        <CollabRemoteLoginPrompt />
      )}
    </>
  )
}
