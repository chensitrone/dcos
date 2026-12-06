import { NextRequest, NextResponse } from "next/server"
import { join } from "node:path"
import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import { RoomSessionBindingStore } from "@/lib/room-session-binding/store"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(request: NextRequest, { params }: { params: Promise<{ roomId: string }> }) {
  const authError = checkDcosReadAccess(request)
  if (authError) return authError

  const { roomId: rawRoomId } = await params
  const roomId = decodeURIComponent(rawRoomId)
  const store = new RoomSessionBindingStore(join(process.env.DCOS_PROJECT_ROOT ?? ".", ".dcos", "runtime"))
  const bindings = await store.listBindingsByRoom(roomId)
  return NextResponse.json({ sessions: bindings.map((binding) => ({
    bindingId: binding.bindingId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    assignmentId: binding.assignmentId,
    agentId: binding.agentId,
    selectedRuntimeId: binding.selectedRuntimeId,
    attachedAt: binding.attachedAt,
    actor: binding.actor,
    evidenceRef: binding.evidenceRef,
  })) })
}
