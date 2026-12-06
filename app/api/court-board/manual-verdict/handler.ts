import { NextRequest, NextResponse } from "next/server"

import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import {
  createDefaultManualVerdictDeps,
  createManualVerdictService,
  ManualVerdictError,
  type ManualVerdictInput,
  type ManualVerdictService,
} from "@/lib/review/manual-verdict"

/**
 * @file 人工御史结论受控入库端点（DCOS-MANUAL-VERDICT-1）。
 *
 * POST /api/court-board/manual-verdict
 *
 * 合规要求（中书令批准规格）：
 * - 强操作员鉴权（DCOS_WRITE_TOKEN，header 或同源 cookie）。
 * - 会话级写开关 DCOS_ALLOW_JSON_WRITE=true（RULE-WRITE-001）。
 * - 请求体白名单：taskId / headCommit / verdict / role / body；不接受
 *   nextStatus、不接受调用方自报证据（证据由服务端 git 重算）。
 * - verdict 只收 通过|打回|升级；目标状态由服务端按 verdict 映射。
 * - 审核轮次键 taskId|headCommit；同 verdict 重放返回 reused，相反 verdict 冲突。
 * - 审核评论与状态转换由 store.appendReviewVerdictAndTransition 原子写入。
 * - 不改造通用 comment 端点（其仍只接受 汇报/建议/提醒）。
 */

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const BODY_KEYS = new Set(["taskId", "headCommit", "verdict", "role", "body"])

function parseInput(value: unknown): { input: ManualVerdictInput } | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "请求体必须是对象" }
  }
  const candidate = value as Record<string, unknown>
  const keys = Object.keys(candidate)
  const unknown = keys.filter((key) => !BODY_KEYS.has(key))
  if (unknown.length > 0) {
    return { error: `请求体含未知字段：${unknown.join("、")}；只允许 ${[...BODY_KEYS].join("/")}` }
  }
  for (const key of ["taskId", "headCommit", "verdict", "role", "body"] as const) {
    if (typeof candidate[key] !== "string" || !(candidate[key] as string).trim()) {
      return { error: `缺少必填字符串字段：${key}` }
    }
  }
  return {
    input: {
      taskId: candidate.taskId as string,
      headCommit: candidate.headCommit as string,
      verdict: candidate.verdict as ManualVerdictInput["verdict"],
      role: candidate.role as string,
      body: candidate.body as string,
    },
  }
}

export function createManualVerdictHandler(service: ManualVerdictService = createManualVerdictService(createDefaultManualVerdictDeps())) {
  return async function handleManualVerdict(request: NextRequest) {
    const access = checkDcosOperatorAccess(request)
    if (!access.ok) {
      return NextResponse.json({ error: access.error, code: "manual-verdict-operator-denied" }, { status: access.status })
    }
    if (process.env.DCOS_ALLOW_JSON_WRITE !== "true") {
      return NextResponse.json(
        { error: "受控入库写入未启用：需要会话级 DCOS_ALLOW_JSON_WRITE=true。", code: "manual-verdict-write-disabled" },
        { status: 503 },
      )
    }

    let parsed: { input: ManualVerdictInput } | { error: string }
    try {
      parsed = parseInput((await request.json()) as unknown)
    } catch {
      return NextResponse.json({ error: "Invalid JSON body", code: "manual-verdict-body-invalid" }, { status: 400 })
    }
    if ("error" in parsed) {
      return NextResponse.json({ error: parsed.error, code: "manual-verdict-body-invalid" }, { status: 400 })
    }

    try {
      const outcome = await service.ingest(parsed.input)
      return NextResponse.json({
        ok: true,
        success: true,
        reused: outcome.reused,
        taskId: parsed.input.taskId,
        ...(outcome.reused
          ? { item: outcome.item }
          : {
              item: outcome.item,
              comment: outcome.comment,
              evidence: {
                baseCommit: outcome.evidence.baseCommit,
                headCommit: outcome.evidence.headCommit,
                commits: outcome.evidence.commits,
                files: outcome.evidence.files,
                additions: outcome.evidence.additions,
                deletions: outcome.evidence.deletions,
                changedFiles: outcome.evidence.changedFiles,
                schemaVersion: outcome.evidence.schemaVersion,
                gitRange: outcome.evidence.gitRange,
                rawDiffSha256: outcome.evidence.rawDiffSha256,
                evidenceSha256: outcome.evidence.evidenceSha256,
              },
            }),
      })
    } catch (error) {
      if (error instanceof ManualVerdictError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: error.status })
      }
      return NextResponse.json({ error: "受控入库服务不可用。", code: "manual-verdict-store-unavailable" }, { status: 500 })
    }
  }
}

export const POST = createManualVerdictHandler()
