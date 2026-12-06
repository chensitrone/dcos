/**
 * POST /api/executions/[executionId]/cancel
 *
 * DCOS-EXECUTION-CANCELLATION-IMPLEMENTATION-1:execution 级 cancel 请求入口。
 * 只允许取消未进入终态的 execution；幂等按 cancellationId 处理。
 */
import { NextRequest, NextResponse } from "next/server"
import { join } from "node:path"
import { DispatchStore } from "@/lib/execution-dispatch/store"
import { requestCancel, cancellationIdFor } from "@/lib/execution-dispatch/lifecycle"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ executionId: string }> },
) {
  const authError = checkDcosWriteAccess(request)
  if (authError) return authError

  const { executionId } = await params
  const body = await request.json().catch(() => ({}))
  const reason = typeof body.reason === "string" ? body.reason.slice(0, 200) : undefined
  const policyVersion = typeof body.policyVersion === "string" ? body.policyVersion : undefined

  const dispatchStore = new DispatchStore(join(process.cwd(), "data", "execution_dispatch"))
  const dispatch = await dispatchStore.loadByExecutionId(executionId)
  if (!dispatch) {
    return NextResponse.json(
      { error: "execution 未找到", executionId, kind: "execution_not_found" },
      { status: 404 },
    )
  }

  const operatorId = request.headers.get("x-dcos-operator-id") ?? "operator"
  const result = await requestCancel(
    dispatchStore,
    {
      executionId: dispatch.executionId,
      taskId: dispatch.taskId,
      attemptNumber: dispatch.attemptNumber,
      runtimeId: dispatch.runtimeId,
      modelPlanId: dispatch.modelPlanId,
      modelId: dispatch.modelId,
    },
    dispatch.dispatchId,
    operatorId,
    reason,
  )

  const cancellationId = cancellationIdFor({
    executionId: dispatch.executionId,
    attemptNumber: dispatch.attemptNumber,
    policyVersion,
  })

  const updated = result.ok
    ? await dispatchStore.loadByExecutionId(executionId)
    : null

  return NextResponse.json({
    executionId,
    dispatchId: dispatch.dispatchId,
    ok: result.ok,
    state: result.ok ? updated?.state : undefined,
    reason: result.ok ? undefined : result.reason,
    detail: result.ok ? undefined : result.detail,
    cancellationId,
    requestedBy: operatorId,
    requestedAt: updated?.cancelRequestedAt ?? new Date().toISOString(),
  })
}
