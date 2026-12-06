import { NextRequest, NextResponse } from "next/server"
import { checkDcosReadAccess, checkDcosWriteAccess } from "@/lib/dcos-api-auth"
import {
  localMvpOrchestrator,
  LocalMvpOrchestrator,
  LocalMvpOrchestratorError,
  LocalMvpStoreError,
  AgentDockBoundaryError,
  presentLocalMvpRun,
} from "@/lib/human-intent-local-mvp"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export interface RouteDeps {
  orchestrator?: LocalMvpOrchestrator
  checkAuth?: (req: NextRequest) => NextResponse | null
  resolveActor?: (req: NextRequest) => string
}

function defaultResolveActor(request: NextRequest): string {
  const operator = request.headers.get("x-dcos-operator")?.trim()
  if (operator) {
    return operator
  }
  return "local_human_operator"
}

export async function handleGet(request: NextRequest, deps?: RouteDeps) {
  const checkAuth = deps?.checkAuth ?? checkDcosReadAccess
  const authResponse = checkAuth(request)
  if (authResponse) return authResponse

  const orchestrator = deps?.orchestrator ?? localMvpOrchestrator
  const runs = await orchestrator.listRuns()
  const presentations = runs.map(presentLocalMvpRun)
  return NextResponse.json({
    ok: true,
    runs,
    presentations,
  })
}

export async function handlePost(request: NextRequest, deps?: RouteDeps) {
  const checkAuth = deps?.checkAuth ?? checkDcosWriteAccess
  const authResponse = checkAuth(request)
  if (authResponse) {
    return authResponse
  }

  const orchestrator = deps?.orchestrator ?? localMvpOrchestrator
  const resolveActor = deps?.resolveActor ?? defaultResolveActor
  const actor = resolveActor(request)

  try {
    const body = (await request.json()) as Record<string, unknown>
    const action = (body.action as string) || (body.runId ? "start_run" : "create_draft")

    if (action === "create_managed_domain" || action === "inspect_managed_domain") {
      if (Object.keys(body).length !== 2 || Object.keys(body).some((key) => key !== "action" && key !== "runId") ||
          typeof body.runId !== "string" || !body.runId) {
        return NextResponse.json({ ok: false, code: "MANAGED_INVALID_REQUEST", error: "仅接受 action 与预登记工单 runId。" }, { status: 400 })
      }
      try {
        const run = action === "create_managed_domain"
          ? await orchestrator.createManagedDomain({ runId: body.runId })
          : await orchestrator.inspectManagedDomain({ runId: body.runId })
        return NextResponse.json({ ok: true, state: run.managedCreation?.state, run })
      } catch (error) {
        const code = error instanceof LocalMvpOrchestratorError || error instanceof LocalMvpStoreError || error instanceof AgentDockBoundaryError
          ? error.code : "MANAGED_OPERATION_FAILED"
        const status = code.includes("NOT_CONFIGURED") || code === "AGENTDOCK_MANAGED_CONFIG_INVALID" ? 503
          : code === "ACP_MANAGED_NOT_REGISTERED" || code === "ACP_MANAGED_OBSERVATION_NOT_FOUND" ? 404
          : code.includes("STORE_") || code === "MANAGED_OPERATION_FAILED" ? 500
          : code === "AGENTDOCK_MANAGED_RESULT_UNCERTAIN" ? 504 : 409
        return NextResponse.json({ ok: false, code, error: "受管创建未完成或结果不确定；不得重发创建，只能查询观察。" }, { status })
      }
    }

    if (action === "create_draft") {
      const humanText = typeof body.humanText === "string" ? body.humanText : ""
      const projectId = typeof body.projectId === "string" ? body.projectId : ""

      if (!humanText.trim()) {
        return NextResponse.json(
          { ok: false, error: "办理意图内容 (humanText) 不能为空", code: "EMPTY_INTENT" },
          { status: 400 },
        )
      }
      if (!projectId.trim()) {
        return NextResponse.json(
          { ok: false, error: "工作区项目标识 (projectId) 不能为空", code: "EMPTY_PROJECT_ID" },
          { status: 400 },
        )
      }

      const run = await orchestrator.createDraft({ humanText, projectId, actor })
      return NextResponse.json({
        ok: true,
        run,
        presentation: presentLocalMvpRun(run),
      })
    }

    if (action === "start_run") {
      const runId = typeof body.runId === "string" ? body.runId : ""

      if (!runId.trim()) {
        return NextResponse.json(
          { ok: false, error: "工单标识 (runId) 不能为空", code: "EMPTY_RUN_ID" },
          { status: 400 },
        )
      }

      const run = await orchestrator.startRun({ runId, actor })
      return NextResponse.json({
        ok: true,
        run,
        presentation: presentLocalMvpRun(run),
      })
    }

    return NextResponse.json(
      { ok: false, error: `不支持的动作：${action}`, code: "UNSUPPORTED_ACTION" },
      { status: 400 },
    )
  } catch (err: unknown) {
    if (err instanceof LocalMvpOrchestratorError) {
      return NextResponse.json(
        { ok: false, error: err.message, code: err.code },
        { status: err.code === "RUN_NOT_FOUND" ? 404 : 400 },
      )
    }
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json(
      { ok: false, error: message, code: "INTERNAL_ERROR" },
      { status: 500 },
    )
  }
}

export async function GET(request: NextRequest) {
  return handleGet(request)
}

export async function POST(request: NextRequest) {
  return handlePost(request)
}
