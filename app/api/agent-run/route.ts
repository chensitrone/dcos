import { NextRequest, NextResponse } from "next/server"
import { join } from "node:path"
import { getTaskById } from "@/lib/data"
import { runAgentFromRequest } from "@/lib/agent-run-executor"
import { createAgentRunResultId, explainClaudeReviewScope, isClaudeRuntime, isHighRiskTask, nowRunLabel } from "@/lib/agent-runner"
import type { AgentRunApiBody, AgentRunRequest, AgentRunResult } from "@/lib/types"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"
import { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"
import { constitutionDeny } from "@/lib/constitution/guard"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function failedResult(request: AgentRunRequest, error: string): AgentRunResult {
  return {
    id: createAgentRunResultId(request.taskId, request.officialId),
    taskId: request.taskId,
    officialId: request.officialId,
    runtimeName: request.runtimeName,
    mode: request.mode,
    status: "failed",
    output: "Agent Runner 未执行。",
    error,
    createdAt: nowRunLabel(),
  }
}

function requiresConfirmationResult(request: AgentRunRequest): AgentRunResult {
  return {
    id: createAgentRunResultId(request.taskId, request.officialId),
    taskId: request.taskId,
    officialId: request.officialId,
    runtimeName: request.runtimeName,
    mode: request.mode,
    status: "requires-confirmation",
    output: "Claude Code 是高成本终审角色。API route 已拦截执行，请完成服务端确认字段后再调用。",
    createdAt: nowRunLabel(),
  }
}

function validateClaudeCodeRequest(request: AgentRunRequest, confirmedHighCost: boolean) {
  const task = getTaskById(request.taskId)

  if (!isClaudeRuntime(request.runtimeName) || request.mode !== "local-command") {
    return { task, result: null }
  }

  if (!confirmedHighCost) {
    return { task, result: requiresConfirmationResult(request) }
  }

  if (request.officialId !== "censorate") {
    return { task, result: failedResult(request, "Claude Code 只能由御史台调用。") }
  }

  if (!isHighRiskTask(task, request.prompt)) {
    return { task, result: failedResult(request, explainClaudeReviewScope(task, request.prompt)) }
  }

  return { task, result: null }
}

export async function POST(request: NextRequest) {
  // DCOS-AUTH-XFF-HARDENING-1：agent-run 真实执行 agent，必须显式凭据。
  const writeAuth = checkDcosWriteAccess(request)
  if (writeAuth) return writeAuth

  // DCOS-CONSTITUTION-BYPASS-CLOSURE-1:legacy agent-run has no complete
  // Constitution lineage. It is disabled by default. The explicit escape
  // hatch remains a recorded violation, never a claim of native eligibility.
  const legacyAllowed = process.env.DCOS_ALLOW_LEGACY_AGENT_RUN === "true"
  const constitutionEvidence = new ConstitutionViolationEvidenceStore(join(
    process.env.DCOS_PROJECT_ROOT ?? ".",
    "data",
    "constitution_violations",
  ))
  try {
    await constitutionDeny(
      "CI-17",
      legacyAllowed
        ? "LEGACY_AGENT_RUN_OVERRIDE: explicit compatibility bypass used;execution is not Constitution-bound"
        : "LEGACY_AGENT_RUN_DISABLED: legacy execution lacks ACTIVE Registry/Binding/Started lineage",
      {
        actor: "dcos-control-plane:legacy-agent-run",
        store: constitutionEvidence,
      },
    )
  } catch (error) {
    return NextResponse.json(
      { error: "Constitution violation evidence unavailable: " + String((error as Error).message), code: "CONSTITUTION_EVIDENCE_UNAVAILABLE" },
      { status: 503 },
    )
  }
  if (!legacyAllowed) {
    return NextResponse.json(
      { error: "Legacy agent-run is disabled until it is migrated to Constitution lineage.", code: "LEGACY_AGENT_RUN_DISABLED" },
      { status: 403 },
    )
  }

  const body: AgentRunApiBody | null = await request.json().catch(() => null)

  if (!body?.request?.taskId || !body.request.officialId || !body.request.runtimeName || !body.request.mode) {
    return NextResponse.json(
      { error: "Missing required fields: request.taskId, request.officialId, request.runtimeName, request.mode" },
      { status: 400 },
    )
  }

  const confirmedHighCost = body.confirmedHighCost === true
  const { task, result } = validateClaudeCodeRequest(body.request, confirmedHighCost)
  if (result) return NextResponse.json(result)

  const runResult = await runAgentFromRequest(body.request, confirmedHighCost, task)
  return NextResponse.json(runResult)
}
