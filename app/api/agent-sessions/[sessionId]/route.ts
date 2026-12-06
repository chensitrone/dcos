import { NextRequest, NextResponse } from "next/server"
import { join } from "node:path"
import { AgentSessionStore } from "@/lib/agent-session/store"
import { checkDcosReadAccess } from "@/lib/dcos-api-auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(request: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const authError = checkDcosReadAccess(request)
  if (authError) return authError

  const { sessionId: rawSessionId } = await params
  const sessionId = decodeURIComponent(rawSessionId)
  const store = new AgentSessionStore(join(process.env.DCOS_PROJECT_ROOT ?? ".", ".dcos", "runtime"))
  const session = await store.loadSession(sessionId)
  if (!session) {
    return NextResponse.json({ error: "session 不存在" }, { status: 404 })
  }
  return NextResponse.json(session)
}
