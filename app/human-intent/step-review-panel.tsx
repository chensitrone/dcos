"use client"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { STEP_REVIEW_GOAL_PRESETS } from "@/lib/review/rejection-taxonomy"
import type { StepPreview, StepResult } from "@/lib/step-review"

type RecordItem = { preview: StepPreview; result: StepResult }
const STORAGE = "digital-court:step-text-reviews:v1"
export function StepReviewPanel() {
  const [commit, setCommit] = useState("HEAD")
  const [goal, setGoal] = useState("检查本次提交是否引入功能错误，指出具体文件与原因。")
  const [preview, setPreview] = useState<StepPreview | null>(null)
  const [records, setRecords] = useState<RecordItem[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE) || "[]")
      // Restore browser-only history after hydration; the server cannot read this storage.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (Array.isArray(saved)) setRecords(saved.filter(r => typeof r?.preview?.commit === "string" && typeof r?.result?.text === "string").slice(0, 10))
    } catch { /* A missing or damaged local history does not block a new review. */ }
  }, [])
  async function submit(action: "preview" | "review") {
    if (busy || (action === "review" && !preview)) return
    setBusy(true); setError("")
    try {
      const response = await fetch("/api/step-review", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, commit: action === "review" ? preview!.commit : commit, goal, ...(action === "review" ? { digest: preview!.digest } : {}) }),
      })
      const data = await response.json()
      if (response.status === 401 || response.status === 403) throw new Error("请先通过下方入口完成 DCOS 操作员授权，再返回预览。")
      if (!response.ok) throw new Error(data.error || "请求失败；请确认已在本机完成操作员登录")
      setPreview(data.preview)
      if (data.result) {
        const next = [{ preview: data.preview, result: data.result }, ...records.filter(r => r.preview.digest !== data.preview.digest)].slice(0, 10)
        setRecords(next)
        try { localStorage.setItem(STORAGE, JSON.stringify(next)) } catch { setError("意见已返回，但浏览器无法保存；请复制结果留存。") }
      }
    } catch (e) { setError(e instanceof Error ? e.message : "请求失败") }
    finally { setBusy(false) }
  }
  return <section className="mt-8 rounded-lg border bg-card p-6 space-y-4" aria-label="Step 手动审阅">
    <div><h2 className="text-lg font-semibold">Step 手动审阅</h2><p className="text-sm text-muted-foreground">使用现有 Step 套餐。只发送下方确认的目标与提交差异，无工具权限，不修改代码；模型意见不等于工单审核通过。</p></div>
    <label className="block text-sm">提交哈希（一个普通提交）<input value={commit} disabled={busy} onChange={e => { setCommit(e.target.value); setPreview(null) }} className="mt-1 block w-full rounded border bg-background p-2" /></label>
    <div className="space-y-1.5">
      <span className="block text-xs font-medium text-muted-foreground">二段式独立审查目标模板（可选）</span>
      <div role="group" aria-label="二段式审查目标模板" className="flex flex-wrap gap-2">
        {STEP_REVIEW_GOAL_PRESETS.map((preset) => (
          <Button
            key={preset.id}
            type="button"
            size="sm"
            variant={goal === preset.goal ? "secondary" : "outline"}
            disabled={busy}
            onClick={() => { setGoal(preset.goal); setPreview(null) }}
          >
            {preset.label}
          </Button>
        ))}
      </div>
    </div>
    <label className="block text-sm">审阅目标<textarea value={goal} maxLength={2000} disabled={busy} onChange={e => { setGoal(e.target.value); setPreview(null) }} className="mt-1 block w-full rounded border bg-background p-2" /></label>
    <button disabled={busy} onClick={() => submit("preview")} className="rounded border px-4 py-2 text-sm disabled:opacity-50">{busy ? "处理中…" : "预览将发送的内容（不调用模型）"}</button>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {error.includes("操作员授权") && <a href="/remote-access" className="text-sm underline">前往现有操作员授权页面</a>}
    {preview && <div className="space-y-3">
      <p className="text-sm break-all">提交：{preview.commit}</p>
      <p className="text-sm">{preview.files.join("、")}</p>
      <pre className="max-h-80 overflow-auto rounded bg-muted p-3 text-xs whitespace-pre-wrap">{preview.diff}</pre>
      <p className="text-xs text-muted-foreground">确认前请检查是否含私密内容。发送会使用 Step 套餐额度，单次输出上限 4096 tokens；失败不自动重试或换渠道。</p>
      <button disabled={busy} onClick={() => submit("review")} className="rounded bg-primary text-primary-foreground px-4 py-2 text-sm disabled:opacity-50">确认发送给 Step 审阅</button>
    </div>}
    {records.map(record => <article key={record.preview.digest} className="rounded border p-4 space-y-2">
      <p className="text-sm font-medium">模型审阅意见 · {record.preview.commit.slice(0, 12)}</p>
      <p className="text-xs text-muted-foreground">{record.result.model} · 输入 {record.result.inputTokens} / 输出 {record.result.outputTokens} tokens · {record.result.reviewedAt}</p>
      <p className="text-sm">目标：{record.preview.goal}</p>
      <pre className="whitespace-pre-wrap break-words text-sm">{record.result.text}</pre>
      <details><summary className="text-xs cursor-pointer">查看本次发送的差异</summary><pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs">{record.preview.diff}</pre></details>
    </article>)}
    <p className="text-xs text-muted-foreground">最近 10 条仅保存在此浏览器，含发送内容与用量；清除浏览器数据后消失。不是组织审计主账。</p>
  </section>
}
