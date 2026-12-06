import { NextRequest, NextResponse } from "next/server"

import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import { isDashiTaskStatus } from "@/lib/dashi-bridge"
import {
  DashiObservationError,
  getDashiObservationService,
  type DashiArchivedFilter,
  type DashiObservationFilters,
  type DashiObservationService,
} from "@/lib/external-bridge/dashi-observation"

const ALLOWED_QUERY = new Set(["projectId", "status", "archived"])
const ARCHIVED_VALUES = new Set<DashiArchivedFilter>(["true", "false", "all"])
const DASHI_JIRA_PROJECT_ID = "jira-my-tasks"

function parseFilters(request: NextRequest): DashiObservationFilters | null {
  const params = request.nextUrl.searchParams
  for (const key of params.keys()) {
    if (!ALLOWED_QUERY.has(key) || params.getAll(key).length !== 1) return null
  }

  const projectId = params.get("projectId")
  if (projectId === null) return null
  const normalizedProjectId = projectId.trim()
  if (
    !normalizedProjectId
    || normalizedProjectId.length > 128
    || /[\u0000-\u001f\u007f]/.test(normalizedProjectId)
    || normalizedProjectId === DASHI_JIRA_PROJECT_ID
  ) return null

  const status = params.get("status")
  if (status !== null && !isDashiTaskStatus(status)) return null

  const archived = params.get("archived")
  if (archived !== null && !ARCHIVED_VALUES.has(archived as DashiArchivedFilter)) return null

  return {
    projectId: normalizedProjectId,
    ...(status !== null ? { status } : {}),
    ...(archived !== null ? { archived: archived as DashiArchivedFilter } : {}),
  }
}

export function createDashiObservationHandler(service?: DashiObservationService) {
  return async function handleDashiObservation(request: NextRequest) {
    const access = checkDcosOperatorAccess(request)
    if (!access.ok) {
      return NextResponse.json(
        { error: access.error, code: "dashi-observation-operator-denied" },
        { status: access.status },
      )
    }

    const filters = parseFilters(request)
    if (!filters) {
      return NextResponse.json(
        { error: "Dashi observation query is invalid.", code: "dashi-observation-invalid-query" },
        { status: 400 },
      )
    }

    try {
      const observationService = service ?? getDashiObservationService()
      return NextResponse.json({ observation: await observationService.observeTasks(filters) })
    } catch (error) {
      if (error instanceof DashiObservationError) {
        const status = error.code === "DASHI_BASE_URL_INVALID"
          ? 503
          : error.code === "DASHI_PROJECT_FILTER_UNSAFE" ? 400 : 502
        return NextResponse.json(
          { error: "Dashi read-only observation is unavailable.", code: error.code },
          { status },
        )
      }
      return NextResponse.json(
        { error: "Dashi read-only observation failed.", code: "dashi-observation-failed" },
        { status: 500 },
      )
    }
  }
}

export const GET = createDashiObservationHandler()
