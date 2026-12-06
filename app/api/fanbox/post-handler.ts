import { NextRequest, NextResponse } from "next/server"
import { readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { requireConfiguredApiKey } from "@/lib/dcos-api-auth"
import type { ExternalActionAdmissionService } from "@/lib/external-bridge/action-admission-types"
import { getExternalActionAdmissionService } from "@/lib/external-bridge/action-admission-runtime"

const TASKS_PATH = join(process.cwd(), "data", "tasks.json")

const POLICY_REF_HEADER = "x-dcos-p4-policy-ref"
const TICKET_ID_HEADER = "x-dcos-p4-ticket-id"
const REQUEST_ID_HEADER = "x-dcos-idempotency-key"

type FanBoxReportBody = {
  taskId: string
  executionLog: string[]
  changedFiles?: { path: string; action: string; timestamp: string }[]
}

export function createFanBoxPostHandler(options: {
  admission?: ExternalActionAdmissionService
  tasksPath?: string
} = {}) {
  const admission = options.admission ?? getExternalActionAdmissionService()
  const tasksPath = options.tasksPath ?? TASKS_PATH

  return async function handleFanBoxPost(request: NextRequest) {
    const authError = requireConfiguredApiKey(request)
    if (authError) return authError

    const body: FanBoxReportBody | null = await request.json().catch(() => null)
    if (!body || !body.taskId || !Array.isArray(body.executionLog)) {
      return NextResponse.json(
        { error: "Missing required fields: taskId, executionLog" },
        { status: 400 },
      )
    }

    if (process.env.DCOS_ALLOW_JSON_WRITE !== "true") {
      return NextResponse.json({
        success: true,
        dryRun: true,
        taskId: body.taskId,
        executionLogCount: body.executionLog.length,
        changedFilesCount: body.changedFiles?.length || 0,
        note: "Report accepted, but data/tasks.json was not modified. Local JSON write mode also requires scoped P4 external-action admission.",
      })
    }

    const admissionDecision = await admission.admit({
      requestId: request.headers.get(REQUEST_ID_HEADER)?.trim() || `fanbox:${body.taskId}`,
      ticketId: request.headers.get(TICKET_ID_HEADER)?.trim() || "",
      actorId: "fanbox-feedback-api",
      bridgeId: "fanbox-feedback-api",
      effect: "local_json_mutation",
      resourceRef: `data/tasks.json#${body.taskId}`,
      approvedPolicyRef: request.headers.get(POLICY_REF_HEADER)?.trim() || "",
    })
    if (!admissionDecision.allowed) {
      return NextResponse.json({
        error: "P4 external-action admission denied.",
        code: "external-action-admission-denied",
        reason: admissionDecision.code,
      }, { status: 403 })
    }

    try {
      const raw = readFileSync(tasksPath, "utf-8")
      const tasks = JSON.parse(raw)
      const task = tasks.find((item: { id?: string }) => item.id === body.taskId)

      if (!task) {
        return NextResponse.json({ error: `Task ${body.taskId} not found` }, { status: 404 })
      }

      task.executionLog = [...(task.executionLog || []), ...body.executionLog]
      if (body.changedFiles && body.changedFiles.length > 0) {
        task.changedFiles = body.changedFiles
      }

      writeFileSync(tasksPath, JSON.stringify(tasks, null, 2), "utf-8")

      return NextResponse.json({
        success: true,
        taskId: body.taskId,
        executionLogCount: task.executionLog.length,
        changedFilesCount: task.changedFiles?.length || 0,
        externalActionAdmissionRef: admissionDecision.admissionRef,
      })
    } catch (error) {
      return NextResponse.json(
        { error: "Internal error", detail: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      )
    }
  }
}
