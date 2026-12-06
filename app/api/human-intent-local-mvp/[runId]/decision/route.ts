import { NextRequest, NextResponse } from "next/server"
import { checkDcosHumanSignoffAccess } from "@/lib/dcos-operator-auth"
import {
  localMvpOrchestrator,
  LocalMvpOrchestrator,
  LocalMvpOrchestratorError,
  LocalMvpStoreError,
  presentLocalMvpRun,
  type LocalMvpDecisionKind,
} from "@/lib/human-intent-local-mvp"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export interface DecisionRouteDeps {
  orchestrator?: LocalMvpOrchestrator
  checkAuth?: (req: NextRequest) => NextResponse | null
  resolveActor?: (req: NextRequest) => string
}

function defaultCheckHumanDecisionAuth(request: NextRequest): NextResponse | null {
  const humanAccess = checkDcosHumanSignoffAccess(request)
  if (!humanAccess.ok) {
    return NextResponse.json(
      { ok: false, code: humanAccess.code, error: humanAccess.error },
      { status: humanAccess.status },
    )
  }
  return null
}

function defaultResolveActor(): string {
  // 严禁信任客户端可伪造的 x-dcos-operator 头；终审主体由服务端专用人类终审凭据确立。
  return "verified_human_signoff"
}

export async function handleDecisionPost(
  request: NextRequest,
  params: Promise<{ runId: string }>,
  deps?: DecisionRouteDeps,
) {
  const checkAuth = deps?.checkAuth ?? defaultCheckHumanDecisionAuth
  const authResponse = checkAuth(request)
  if (authResponse) {
    return authResponse
  }

  const { runId: rawRunId } = await params
  const runId = decodeURIComponent(rawRunId)

  const orchestrator = deps?.orchestrator ?? localMvpOrchestrator
  const resolveActor = deps?.resolveActor ?? defaultResolveActor
  const actor = resolveActor(request)

  try {
    const body = (await request.json()) as Record<string, unknown>
    const decision = body.decision as LocalMvpDecisionKind
    const boundProposalDigest = typeof body.boundProposalDigest === "string" ? body.boundProposalDigest : ""
    const boundExecutorEvidenceDigest = typeof body.boundExecutorEvidenceDigest === "string" ? body.boundExecutorEvidenceDigest : ""
    const boundReviewerEvidenceDigest = typeof body.boundReviewerEvidenceDigest === "string" ? body.boundReviewerEvidenceDigest : ""
    const operatorNote = typeof body.operatorNote === "string" ? body.operatorNote : undefined

    if (decision !== "approve" && decision !== "reject") {
      return NextResponse.json(
        { ok: false, error: "决议 (decision) 必须是 'approve' 或 'reject'", code: "INVALID_DECISION" },
        { status: 400 },
      )
    }

    if (!boundProposalDigest || !boundExecutorEvidenceDigest || !boundReviewerEvidenceDigest) {
      return NextResponse.json(
        {
          ok: false,
          error: "必须绑定当前展示的 exact proposalDigest、executorEvidenceDigest 与 reviewerEvidenceDigest",
          code: "DIGEST_BINDING_REQUIRED",
        },
        { status: 400 },
      )
    }

    const run = await orchestrator.submitHumanDecision({
      runId,
      decision,
      boundProposalDigest,
      boundExecutorEvidenceDigest,
      boundReviewerEvidenceDigest,
      actor,
      operatorNote,
    })

    return NextResponse.json({
      ok: true,
      run,
      presentation: presentLocalMvpRun(run),
    })
  } catch (err: unknown) {
    if (err instanceof LocalMvpOrchestratorError || err instanceof LocalMvpStoreError) {
      const isConflict =
        err.code === "STALE_PROPOSAL_DIGEST" ||
        err.code === "STALE_EXECUTOR_EVIDENCE_DIGEST" ||
        err.code === "STALE_REVIEWER_EVIDENCE_DIGEST" ||
        err.code === "DECISION_REPLAY_FORBIDDEN" ||
        err.code === "DECISION_REPLAY_CONFLICT" ||
        err.code === "REVIEW_AUTHORITY_REJECTED"

      const status =
        err.code === "RUN_NOT_FOUND"
          ? 404
          : isConflict
          ? 409
          : 400

      return NextResponse.json(
        { ok: false, error: err.message, code: err.code },
        { status },
      )
    }
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json(
      { ok: false, error: message, code: "INTERNAL_ERROR" },
      { status: 500 },
    )
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
) {
  return handleDecisionPost(request, params)
}
