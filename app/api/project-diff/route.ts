import { NextRequest, NextResponse } from "next/server"
import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import { collectFinalReviewDiff } from "@/lib/git-diff"

const REQUIRED_INTENT_HEADER = "final-review-diff"

export async function GET(request: NextRequest) {
  const authError = checkDcosReadAccess(request)
  if (authError) return authError

  if (request.headers.get("x-digital-court-intent") !== REQUIRED_INTENT_HEADER) {
    return NextResponse.json(
      {
        error: "Missing x-digital-court-intent header for final review diff access.",
      },
      { status: 403 },
    )
  }

  const url = new URL(request.url)
  const projectId = url.searchParams.get("projectId") ?? ""
  const reportedModifiedFiles = url.searchParams.getAll("reportedModifiedFiles")

  if (!projectId.trim()) {
    return NextResponse.json(
      {
        error: "projectId is required.",
      },
      { status: 400 },
    )
  }

  const diff = await collectFinalReviewDiff({
    projectId,
    reportedModifiedFiles,
  })

  return NextResponse.json(diff)
}
