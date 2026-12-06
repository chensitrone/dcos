import { NextRequest, NextResponse } from "next/server"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"
import { buildStepPreview, runStepReview, StepReviewError, validateReviewInput } from "@/lib/step-review"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  const auth = checkDcosWriteAccess(request)
  if (auth) return auth
  try {
    const reader = request.body?.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    if (reader) {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 10000) { await reader.cancel(); throw new StepReviewError("请求过长", 413) }
        chunks.push(value)
      }
    }
    const text = Buffer.concat(chunks).toString("utf8")
    let body: unknown
    try { body = JSON.parse(text) } catch { throw new StepReviewError("请求必须是合法 JSON") }
    const input = validateReviewInput(body)
    const preview = await buildStepPreview(input.commit, input.goal)
    if (input.action === "preview") return NextResponse.json({ preview }, { headers: { "Cache-Control": "no-store" } })
    if (input.digest !== preview.digest) throw new StepReviewError("提交或内容已改变，请重新预览", 409)
    const result = await runStepReview(preview)
    return NextResponse.json({ preview, result }, { headers: { "Cache-Control": "no-store" } })
  } catch (e) {
    return NextResponse.json({ error: e instanceof StepReviewError ? e.message : "审阅失败" }, { status: e instanceof StepReviewError ? e.status : 500 })
  }
}
