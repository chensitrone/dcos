import { NextRequest, NextResponse } from "next/server"

import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import { createReconcileService } from "@/lib/execution-reconciliation/apply"
import { ReconciliationStore } from "@/lib/execution-reconciliation/store"
import { OrchestrationStore } from "@/lib/orchestration/store"
import { DispatchStore } from "@/lib/execution-dispatch/store"
import { ModelBindingStore } from "@/lib/model-router/binding"
import { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"

/**
 * @file DCOS-EXECUTION-RECONCILIATION-1 受控对账端点。
 * POST /api/execution-reconciliation
 *
 * 合规要求:
 * - 强操作员鉴权(checkDcosOperatorAccess:token header 或同源 cookie;XFF/Sec-Fetch-Site/Host 不获权)
 * - 请求体白名单:executionId / verdict / evidence / failureClass / idempotencyKey / actorRef
 *   拒绝 done / taskStatus / fallbackTo / provider / model / runtimeId / taskId / dispatchId(identity 由 DCOS 解析)
 * - reconciliation 不拥有完成权;confirmed_succeeded 只到 review_pending;confirmed_failed → blocked
 * - 不自动 retry / fallback / model route / provider route
 */

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export function createExecutionReconciliationHandler(service = createReconcileService({
  reconciliation: new ReconciliationStore(process.cwd() + "/data/reconciliation"),
  orchestration: new OrchestrationStore(process.cwd() + "/data/orchestration"),
  dispatch: new DispatchStore(process.cwd() + "/data/dispatch"),
  bindings: new ModelBindingStore(process.cwd() + "/data/bindings"),
  constitutionEvidence: new ConstitutionViolationEvidenceStore(process.cwd() + "/data/constitution_violations"),
})) {
  return async function handleExecutionReconciliation(request: NextRequest) {
    const access = checkDcosOperatorAccess(request)
    if (!access.ok) {
      return NextResponse.json({ error: access.error, code: "execution-reconciliation-operator-denied" }, { status: access.status })
    }
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: "Invalid JSON body", code: "execution-reconciliation-body-invalid" }, { status: 400 })
    }
    const parsed = service.parseRequest(body)
    if ("error" in parsed) {
      return NextResponse.json({ error: parsed.error, code: "execution-reconciliation-body-invalid" }, { status: 400 })
    }
    const result = await service.reconcile(parsed.input)
    switch (result.kind) {
      case "resolved":
        return NextResponse.json({
          ok: true,
          reconciliationId: result.record.reconciliationId,
          verdict: result.record.verdict,
          taskEffect: result.taskEffect,
          evidenceDigest: result.record.evidenceDigest,
        })
      case "already_resolved":
        return NextResponse.json({ ok: true, reused: true, reconciliationId: result.record.reconciliationId, verdict: result.record.verdict })
      case "insufficient_evidence":
        return NextResponse.json({ ok: true, verdict: "unresolved", detail: result.detail }, { status: 200 })
      case "reconciliation_not_applicable":
        return NextResponse.json({ error: result.detail, code: "execution-reconciliation-not-applicable" }, { status: 409 })
      case "reconciliation_conflict":
        return NextResponse.json({ error: result.detail, code: "execution-reconciliation-conflict" }, { status: 409 })
      case "evidence_scope_conflict":
        return NextResponse.json({ error: result.detail, code: "execution-reconciliation-evidence-scope" }, { status: 422 })
      case "binding_conflict":
        return NextResponse.json({ error: result.detail, code: "execution-reconciliation-binding-conflict" }, { status: 409 })
      case "store_unavailable":
      case "task_effect_error":
        return NextResponse.json({ error: result.detail, code: "execution-reconciliation-unavailable" }, { status: 503 })
    }
  }
}

export const POST = createExecutionReconciliationHandler()
