import { NextRequest, NextResponse } from "next/server"
import { join } from "node:path"
import { AgentSessionStore, AGENT_SESSION_STATES, type AgentSessionState } from "@/lib/agent-session"
import { checkDcosReadAccess } from "@/lib/dcos-api-auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(request: NextRequest) {
  const authError = checkDcosReadAccess(request)
  if (authError) return authError

  const store = new AgentSessionStore(join(process.env.DCOS_PROJECT_ROOT ?? ".", ".dcos", "runtime"))
  const url = new URL(request.url)
  const state = url.searchParams.get("state") || undefined
  const taskId = url.searchParams.get("taskId") || undefined
  const assignmentId = url.searchParams.get("assignmentId") || undefined
  const filters: { state?: AgentSessionState; taskId?: string; assignmentId?: string } = {}
  if (state && AGENT_SESSION_STATES.includes(state as AgentSessionState)) {
    filters.state = state as AgentSessionState
  }
  if (taskId) filters.taskId = taskId
  if (assignmentId) filters.assignmentId = assignmentId
  const sessions = await store.listSessions(filters)
  return NextResponse.json({ sessions })
}
