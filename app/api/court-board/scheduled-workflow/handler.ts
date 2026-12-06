import { NextRequest, NextResponse } from "next/server"

import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import { getScheduledWorkflowControlPlane } from "@/lib/scheduled-workflow/runtime"
import type { ScheduledWorkflowControlPlane } from "@/lib/scheduled-workflow/service"
import { ScheduledWorkflowStoreError } from "@/lib/scheduled-workflow/store"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

function errorResponse(error: unknown): NextResponse {
  if (error instanceof ScheduledWorkflowStoreError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: 500 })
  }
  return NextResponse.json({ error: "Scheduled workflow control plane unavailable.", code: "scheduled-workflow-unavailable" }, { status: 500 })
}

export function createScheduledWorkflowGetHandler(controlPlane: Pick<ScheduledWorkflowControlPlane, "getProjection"> = getScheduledWorkflowControlPlane()) {
  return async function GET(request: NextRequest) {
    const access = checkDcosReadAccess(request)
    if (access) return access
    try {
      return NextResponse.json({ controlPlane: await controlPlane.getProjection() })
    } catch (error) {
      return errorResponse(error)
    }
  }
}

export const GET = createScheduledWorkflowGetHandler()
