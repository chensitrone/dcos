import { NextRequest, NextResponse } from "next/server"

import { AgentHubError, listRegisteredAgents, registerAgent } from "@/lib/agent-hub"
import { checkDcosReadAccess, checkDcosWriteAccess } from "@/lib/dcos-api-auth"

const ALLOWED_POST_KEYS = new Set(["id", "name", "role", "forceHold", "harnessMode", "transport", "description"])

export function createCollabAgentsGetHandler(options?: { agentsPath?: string }) {
  return async function GET(request: NextRequest) {
    const readAuthError = checkDcosReadAccess(request)
    if (readAuthError) return readAuthError

    try {
      const agents = await listRegisteredAgents(options)
      return NextResponse.json({ ok: true, agents })
    } catch (error) {
      const message = error instanceof Error ? error.message : "读取智能体列表失败"
      return NextResponse.json({ ok: false, error: message }, { status: 500 })
    }
  }
}

export function createCollabAgentsPostHandler(options?: { agentsPath?: string }) {
  return async function POST(request: NextRequest) {
    const writeAuthError = checkDcosWriteAccess(request)
    if (writeAuthError) return writeAuthError

    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 })
    }

    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return NextResponse.json({ ok: false, error: "请求体必须是 JSON 对象。" }, { status: 400 })
    }

    const body = rawBody as Record<string, unknown>
    const unexpectedKeys = Object.keys(body).filter((key) => !ALLOWED_POST_KEYS.has(key))
    if (unexpectedKeys.length > 0) {
      return NextResponse.json(
        { ok: false, error: `请求体包含未允许字段：${unexpectedKeys.join(", ")}` },
        { status: 400 },
      )
    }

    try {
      const outcome = await registerAgent(
        {
          id: body.id,
          name: body.name,
          role: body.role,
          forceHold: body.forceHold,
          harnessMode: body.harnessMode,
          transport: body.transport,
          description: body.description,
        },
        options,
      )
      return NextResponse.json({ ok: true, ...outcome }, { status: 201 })
    } catch (error) {
      if (error instanceof AgentHubError) {
        return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: error.status })
      }
      const message = error instanceof Error ? error.message : "接入新智能体失败"
      return NextResponse.json({ ok: false, error: message }, { status: 500 })
    }
  }
}
