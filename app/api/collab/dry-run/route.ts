import { NextRequest, NextResponse } from "next/server"

import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"
import { CodexReviewRunnerError, runCodexReview } from "@/scripts/run-codex-review"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const MAX_DRY_RUN_TIMEOUT_MS = 120_000
const DEFAULT_DRY_RUN_TIMEOUT_MS = 90_000

export async function POST(request: NextRequest) {
  const authError = checkDcosWriteAccess(request)
  if (authError) return authError

  let body: { taskId?: unknown; base?: unknown; timeoutMs?: unknown }
  try {
    body = (await request.json()) as { taskId?: unknown; base?: unknown; timeoutMs?: unknown }
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 })
  }

  const taskId = typeof body.taskId === "string" ? body.taskId.trim() : ""
  if (!taskId) {
    return NextResponse.json({ ok: false, error: "缺少必填字段 taskId。" }, { status: 400 })
  }

  const base = typeof body.base === "string" && body.base.trim() ? body.base.trim() : "master"
  if (!/^[A-Za-z0-9._/~^-]{1,80}$/.test(base) || base.startsWith("-")) {
    return NextResponse.json(
      { ok: false, code: "INVALID_BASE_REF", error: `非法 baseRef 格式：${base}` },
      { status: 400 },
    )
  }
  const rawTimeout = typeof body.timeoutMs === "number" ? body.timeoutMs : DEFAULT_DRY_RUN_TIMEOUT_MS
  const timeoutMs = Math.min(Math.max(5_000, Math.floor(rawTimeout)), MAX_DRY_RUN_TIMEOUT_MS)

  const startedAt = Date.now()
  try {
    // Hard invariant: ALWAYS dryRun=true — never mutates court_board.json from the rehearsal panel.
    const result = await runCodexReview({
      taskId,
      base,
      dryRun: true,
      timeoutMs,
      reviewerId: "codex-yushitai",
    })
    return NextResponse.json({
      ok: true,
      elapsedMs: Date.now() - startedAt,
      result,
    })
  } catch (error) {
    const code = error instanceof CodexReviewRunnerError ? error.code : "DRY_RUN_FAILED"
    const message = error instanceof Error ? error.message : String(error)
    const status = code === "TASK_NOT_FOUND" ? 404 : code === "CODEX_TIMEOUT" ? 504 : 500
    return NextResponse.json(
      {
        ok: false,
        code,
        error: message,
        elapsedMs: Date.now() - startedAt,
      },
      { status },
    )
  }
}
