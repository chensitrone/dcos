import { NextRequest, NextResponse } from "next/server"
import { join } from "node:path"
import { AgentSessionStore } from "@/lib/agent-session/store"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function POST(request: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const authError = checkDcosWriteAccess(request)
  if (authError) return authError
  const { sessionId: rawSessionId } = await params
  const sessionId = decodeURIComponent(rawSessionId)
  const store = new AgentSessionStore(join(process.env.DCOS_PROJECT_ROOT ?? ".", ".dcos", "runtime"))
  try {
    const updated = await store.transition(sessionId, "cancelled", "operator")
    return NextResponse.json({ sessionId, state: updated.state })
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 409 })
  }
}
