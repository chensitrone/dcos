import Link from "next/link"
import { cookies, headers } from "next/headers"
import { PageHeader } from "@/components/page-header"
import {
  DCOS_OPERATOR_COOKIE_NAME,
  hasDcosOperatorCookie,
  isDirectLoopbackReadHeader,
} from "@/lib/dcos-operator-auth"
import { agentDockAdapter } from "@/lib/human-intent-local-mvp/agentdock-adapter"
import { getProjects } from "@/lib/data"
import { HumanIntentLocalMvp } from "./human-intent-local-mvp"
import { StepReviewPanel } from "./step-review-panel"

export const dynamic = "force-dynamic"

export default async function HumanIntentPage() {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()])
  const canReadPage =
    hasDcosOperatorCookie(cookieStore.get(DCOS_OPERATOR_COOKIE_NAME)?.value) ||
    isDirectLoopbackReadHeader(headerStore)

  const projects = canReadPage ? getProjects() : []
  const preflight = canReadPage ? await agentDockAdapter.checkEnvironment() : undefined

  return (
    <>
      <PageHeader
        title="人类意图办理"
        titleEn="Human Intent Local MVP"
        description="单机最小闭环：自然语言输入 → 结构化意图 → AgentDock 代理执行 → 冻结证据 → 独立代码审查 → 人类最终“通过/打回”。"
      />
      {canReadPage ? (
        <>
          <HumanIntentLocalMvp projects={projects} preflight={preflight} />
          <StepReviewPanel />
        </>
      ) : (
        <p className="px-6 py-8 text-sm text-muted-foreground">
          远程访问请先<Link href="/remote-access" className="underline">完成操作员登录</Link>，再查看或发起人类意图办理。
        </p>
      )}
    </>
  )
}
