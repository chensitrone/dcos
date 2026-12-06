import { NextRequest, NextResponse } from "next/server"
import { join } from "node:path"
import { AgentSessionStore } from "@/lib/agent-session/store"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function POST(request: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId: rawSessionId } = await params
  const sessionId = decodeURIComponent(rawSessionId)
  const authError = checkDcosWriteAccess(request)
  if (authError) return authError
  const store = new AgentSessionStore(join(process.env.DCOS_PROJECT_ROOT ?? ".", ".dcos", "runtime"))
  let body: { response?: unknown; actor?: unknown }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  const response = typeof body.response === "string" ? body.response : ""
  const actor = typeof body.actor === "string" ? body.actor : ""
  if (!response || !actor) {
    return NextResponse.json({ error: "需要 response 和 actor" }, { status: 400 })
  }
  try {
    await store.applyHumanResponse(sessionId, { response, actor })
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 409 })
  }
  const session = await store.loadSession(sessionId)
  return NextResponse.json({ sessionId, state: session?.state ?? null })
}
