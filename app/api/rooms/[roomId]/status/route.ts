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

  const latestAttachedAt = bindings.reduce((latest, binding) => (!latest || binding.attachedAt > latest ? binding.attachedAt : latest), "")

  return NextResponse.json({
    roomId,
    status: "open",
    bindingCount: bindings.length,
    latestAttachedAt: latestAttachedAt || null,
    derivedFrom: bindings.map((binding) => ({
      sourceType: "room_session_binding",
      sourceId: binding.bindingId,
      evidenceRef: binding.evidenceRef,
    })),
  })
}
