import { NextRequest, NextResponse } from "next/server"
import { join } from "node:path"
import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import { AgentSessionStore } from "@/lib/agent-session/store"
import { RoomSessionBindingStore } from "@/lib/room-session-binding/store"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(request: NextRequest, { params }: { params: Promise<{ roomId: string }> }) {
  const authError = checkDcosReadAccess(request)
  if (authError) return authError

  const { roomId: rawRoomId } = await params
  const roomId = decodeURIComponent(rawRoomId)
  const root = join(process.env.DCOS_PROJECT_ROOT ?? ".", ".dcos", "runtime")
  const bindingStore = new RoomSessionBindingStore(root)
  const sessionStore = new AgentSessionStore(root)

  const bindings = await bindingStore.listBindingsByRoom(roomId)
  const timeline: Array<{
    timestamp: string
    sourceType: "room_session_binding" | "agent_session_audit"
    sourceId: string
    type: string
    roomId: string
    sessionId: string
    actor: string
    payloadSummary?: string
    evidenceRef?: string
  }> = []

  for (const binding of bindings) {
    const bindingEvents = await bindingStore.loadAudit(binding.bindingId)
    for (const event of bindingEvents) {
      timeline.push({
        timestamp: event.timestamp,
        sourceType: "room_session_binding",
        sourceId: event.bindingId,
        type: event.type,
        roomId: event.roomId,
        sessionId: event.sessionId,
        actor: event.actor,
        payloadSummary: event.payloadSummary,
        evidenceRef: event.evidenceRef,
      })
    }
  }

  const seenSessionIds = new Set(bindings.map((b) => b.sessionId))
  for (const sessionId of seenSessionIds) {
    const sessionEvents = await sessionStore.loadAudit(sessionId)
    for (const event of sessionEvents) {
      if (event.type === "transition" || event.type === "session_needs_you" || event.type === "user_response" || event.type === "session_resumed" || event.type === "session_created") {
        timeline.push({
          timestamp: event.timestamp,
          sourceType: "agent_session_audit",
          sourceId: sessionId,
          type: event.type,
          roomId,
          sessionId,
          actor: event.actor,
          payloadSummary: event.payloadSummary,
          evidenceRef: event.evidenceRef,
        })
      }
    }
  }

  timeline.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  return NextResponse.json({ timeline })
}
