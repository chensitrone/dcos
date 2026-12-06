import { NextRequest, NextResponse } from "next/server"

import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import {
  GOVERNANCE_QUESTIONS,
  type GovernanceAnswer,
  type GovernanceQuery,
  type GovernanceQuestionType,
} from "@/lib/governance-query"
import { createProductionGovernanceQueryEngine } from "@/lib/governance-query/runtime"

type GovernanceQueryReader = {
  query(input: GovernanceQuery): Promise<GovernanceAnswer>
}

const MAX_EXECUTION_ID_LENGTH = 256
const MAX_CAPABILITY_LENGTH = 160

function isGovernanceQuestion(value: string): value is GovernanceQuestionType {
  return (GOVERNANCE_QUESTIONS as readonly string[]).includes(value)
}

export function createGovernanceQueryGetHandler(engine: GovernanceQueryReader = createProductionGovernanceQueryEngine()) {
  return async function GET(request: NextRequest) {
    const access = checkDcosOperatorAccess(request)
    if (!access.ok) {
      return NextResponse.json({ error: access.error, code: "governance-query-operator-denied" }, { status: access.status })
    }

    const executionId = (request.nextUrl.searchParams.get("executionId") ?? "").trim()
    const questionValue = (request.nextUrl.searchParams.get("question") ?? "").trim()
    const capability = (request.nextUrl.searchParams.get("capability") ?? "").trim()

    if (!executionId || executionId.length > MAX_EXECUTION_ID_LENGTH) {
      return NextResponse.json(
        { error: "executionId is required and must be at most 256 characters.", code: "governance-query-invalid-execution-id" },
        { status: 400 },
      )
    }
    if (!isGovernanceQuestion(questionValue)) {
      return NextResponse.json(
        { error: "Unknown governance question.", code: "governance-query-invalid-question", allowedQuestions: GOVERNANCE_QUESTIONS },
        { status: 400 },
      )
    }
    if (capability.length > MAX_CAPABILITY_LENGTH) {
      return NextResponse.json(
        { error: "capability must be at most 160 characters.", code: "governance-query-invalid-capability" },
        { status: 400 },
      )
    }
    if (capability && questionValue !== "within_authority") {
      return NextResponse.json(
        { error: "capability is only valid for within_authority.", code: "governance-query-capability-not-applicable" },
        { status: 400 },
      )
    }

    const query: GovernanceQuery = {
      executionId,
      question: questionValue,
      ...(capability ? { capability } : {}),
    }
    const answer = await engine.query(query)

    return NextResponse.json({
      answer,
      authority: {
        mode: "read_only_explanation",
        source: "evidence_graph",
        canCreateExecution: false,
        canChangeBoardStatus: false,
        canRunReviewer: false,
        canInvokeProvider: false,
        canMutateScheduler: false,
        canFinalize: false,
        finalTruthAuthority: false,
      },
    })
  }
}

export const GET = createGovernanceQueryGetHandler()
