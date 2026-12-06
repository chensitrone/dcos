import { NextRequest, NextResponse } from "next/server"
import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import {
  localMvpOrchestrator,
  LocalMvpOrchestrator,
  presentLocalMvpRun,
} from "@/lib/human-intent-local-mvp"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export interface RunRouteDeps {
  orchestrator?: LocalMvpOrchestrator
  checkAuth?: (req: NextRequest) => NextResponse | null
}

export async function handleRunGet(
  request: NextRequest,
  params: Promise<{ runId: string }>,
  deps?: RunRouteDeps,
) {
  const checkAuth = deps?.checkAuth ?? checkDcosReadAccess
  const authResponse = checkAuth(request)
  if (authResponse) return authResponse

  const { runId: rawRunId } = await params
  const runId = decodeURIComponent(rawRunId)

  const orchestrator = deps?.orchestrator ?? localMvpOrchestrator
  const run = await orchestrator.getRun(runId)
  if (!run) {
    return NextResponse.json(
      { ok: false, error: `工单 ${runId} 未找到`, code: "RUN_NOT_FOUND" },
      { status: 404 },
    )
  }

  // Local access boundary: ensure presentation diff only reflects workspace scope
  const presentation = presentLocalMvpRun(run)

  return NextResponse.json({
    ok: true,
    run,
    presentation,
  })
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
) {
  return handleRunGet(request, params)
}
