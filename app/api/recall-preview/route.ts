import { NextRequest, NextResponse } from "next/server"

import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import { formatAutoInjectPrompt, loadRecallContext } from "@/lib/recall-context"

export async function GET(request: NextRequest) {
  const authError = checkDcosReadAccess(request)
  if (authError) return authError

  const { searchParams } = new URL(request.url)
  const agentId = searchParams.get("agentId")

  if (!agentId) {
    return NextResponse.json({ ok: false, error: "agentId required" }, { status: 400 })
  }

  const taskId = searchParams.get("taskId") ?? undefined
  const projectId = searchParams.get("projectId") ?? undefined
  const context = await loadRecallContext({ agentId, taskId, projectId })
  const prompt = formatAutoInjectPrompt(context)
  const warnings = [...context.warnings]

  if (!taskId) {
    warnings.push("taskId missing; recall preview uses broader task matching.")
  }

  if (!projectId) {
    warnings.push("projectId missing; recall preview uses broader project matching.")
  }

  return NextResponse.json({ ok: true, context, prompt, warnings })
}
