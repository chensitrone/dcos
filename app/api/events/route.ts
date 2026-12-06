import { NextRequest, NextResponse } from "next/server"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"

export async function POST(request: NextRequest) {
  // DCOS-AUTH-XFF-HARDENING-1：统一显式凭据，未配置密钥不再放行。
  const writeAuth = checkDcosWriteAccess(request)
  if (writeAuth) return writeAuth

  const body: {
    actor_id: string
    project_id?: string
    event_type: string
    payload?: Record<string, unknown>
    narrative_id?: string
  } | null = await request.json().catch(() => null)

  if (!body || !body.actor_id || !body.event_type) {
    return NextResponse.json(
      { error: "Missing required fields: actor_id, event_type" },
      { status: 400 }
    )
  }

  const event = {
    id: crypto.randomUUID ? crypto.randomUUID() : `evt-${Date.now()}`,
    actor_id: body.actor_id,
    project_id: body.project_id || null,
    event_type: body.event_type,
    payload: body.payload || {},
    narrative_id: body.narrative_id || null,
    created_at: new Date().toISOString(),
  }

  return NextResponse.json({
    success: true,
    event,
    note: "Local dev mode: event accepted but not persisted.",
  })
}

export async function GET(request: NextRequest) {
  const authError = checkDcosWriteAccess(request)
  if (authError) return authError

  return NextResponse.json({
    success: true,
    events: [],
    note: "Local dev mode: no event store is connected.",
  })
}
