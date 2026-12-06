import { NextRequest, NextResponse } from "next/server"

import { collectReadOnlyTaskDiff } from "@/lib/collab-board"
import { checkDcosReadAccess } from "@/lib/dcos-api-auth"

export function createCollabDiffGetHandler(collectDiff = collectReadOnlyTaskDiff) {
  return async function GET(request: NextRequest) {
    const readAuthError = checkDcosReadAccess(request)
    if (readAuthError) return readAuthError

    const baseRef = request.nextUrl.searchParams.get("base") ?? "master"
    try {
      const diff = await collectDiff({ baseRef })
      return NextResponse.json({ ok: true, diff })
    } catch (error) {
      const message = error instanceof Error ? error.message : "读取只读 git diff 失败"
      return NextResponse.json({ ok: false, error: message }, { status: 400 })
    }
  }
}
